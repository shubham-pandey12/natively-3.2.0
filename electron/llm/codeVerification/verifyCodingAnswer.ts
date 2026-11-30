// electron/llm/codeVerification/verifyCodingAnswer.ts
//
// Orchestrates verified code execution for a coding answer:
//   extract → execute (local now, cloud later) → judge → (one-shot correct).
//
// It is dependency-injected: the model-correction call is passed in as a
// `CorrectionFn` so this module stays pure-ish (no LLMHelper import, no cycle)
// and fully unit-testable with a fake corrector + fake runner. The live wiring
// in IntelligenceEngine supplies the real correction + emits telemetry/events.

import type { TestCase, Verdict, VerificationOutcome, VerifyLanguage, RunResult, SqlSpec } from './types';
import {
  extractCodeBlock, extractVerificationSpec, parseProblemExamples,
  mergeTestCases, inferLanguageFromText, normalizeLanguage,
} from './extractTests';
import { isLocallyRunnable, smokeCase } from './drivers';
import { runCase as defaultRunCase, localLanguageAvailable as defaultLangAvailable, runSqlCase as defaultRunSql } from './localRunner';
import { renderValue } from './judge';
import type { CodingShape } from '../codingContract';

/** Injected model-correction: given a repair prompt, return the corrected full answer. */
export type CorrectionFn = (repairPrompt: string) => Promise<string>;

/** Optional per-arg/return structure hints (Python/JS list/tree problems). */
export interface StructHints { argTypes?: ('value' | 'list' | 'tree')[]; retType?: 'value' | 'list' | 'tree'; }

/** Injected runner (defaults to the real local sandbox; fakes used in tests). */
export type RunCaseFn = (lang: VerifyLanguage, code: string, entry: string, tc: TestCase, hints?: StructHints) => Promise<RunResult>;
/** Injected SQL runner (query + schema/seeds/expected → RunResult). */
export type RunSqlFn = (query: string, spec: SqlSpec) => Promise<RunResult>;

export interface VerifyCodingOptions {
  /** The full answer markdown (may still contain the <verification_spec>). */
  answer: string;
  /** The user's question / problem statement (for problem-example parsing + correction). */
  question?: string;
  /** Screen OCR text, if any (another source of problem examples). */
  screenText?: string;
  /** Called to regenerate corrected code on failure. Omit to skip correction. */
  correct?: CorrectionFn;
  /** Test-only override of the executor. */
  runCase?: RunCaseFn;
  /** Test-only override of the SQL executor. */
  runSql?: RunSqlFn;
  /** Test-only override of language availability. */
  languageAvailable?: (lang: VerifyLanguage) => Promise<boolean>;
  /** Telemetry sink (metadata only — never raw code/answer). */
  onEvent?: (name: string, props?: Record<string, unknown>) => void;
  /** The turn's coding shape (codingShape.ts). A correction keeps the answer's
   *  own shape; only a 'full' turn is told to keep the six sections. */
  codingShape?: CodingShape | null;
}

/** How a correction must keep its format: name the required sections explicitly
 *  so the model cannot silently drop them when fixing a bug. */
export const repairFormatInstruction = (codingShape?: CodingShape | null): string => {
  if (codingShape === 'full') {
    return 'Keep the same six-section format: ## Approach, ## Technique, ## Code, ## Dry Run, ## Complexity, ## Interviewer Follow-up Points';
  }
  if (codingShape === 'solve') {
    return 'Keep exactly these three sections in this order: ## Approach, ## Code, ## Complexity (add ## Dry Run between Code and Complexity only if it was in your previous answer)';
  }
  return 'Keep the SAME format and sections as your previous answer (add none, drop none)';
};

const emptyVerdict = (skipReason: NonNullable<Verdict['skipReason']>, language?: VerifyLanguage): Verdict => ({
  passed: false, skipped: true, skipReason, language, results: [], total: 0, passedCount: 0,
});

// The code could not be parsed or compiled: true whatever the harness called.
const BROKEN_CODE_RE = /\b(?:SyntaxError|IndentationError|TabError)\b|\berror:|compil(?:e|ation) (?:error|failed)/i;

/**
 * A failure blames the code only when the harness knows it called the code the
 * way the problem means. Otherwise the run says nothing about the code:
 *  - a guessed entry (no spec) may be the wrong function or a nested helper;
 *  - the smoke case calls the entry with NO arguments, so any real solution
 *    crashes on its first parameter access;
 *  - a problem example read off the screen may pass arguments in the wrong
 *    order or shape (a design problem's ["Cashier","getBill"] list), which
 *    crashes the call.
 * Code that does not parse or compile is broken in every one of those cases.
 */
const blamesCode = (r: RunResult, entryFromSpec: boolean): boolean => {
  if (r.status === 'pass' || r.unverifiable) return true;
  if (r.status === 'error' && BROKEN_CODE_RE.test(r.error || '')) return true;
  if (!entryFromSpec || r.case.source === 'smoke') return false;
  return !(r.case.source === 'problem' && r.status === 'error');
};

/** Run all cases, short-circuiting the verdict shape. */
const executeAll = async (
  language: VerifyLanguage, code: string, entry: string, cases: TestCase[], run: RunCaseFn, hints?: StructHints,
  entryFromSpec = true,
): Promise<Verdict> => {
  const results: RunResult[] = [];
  for (const tc of cases) {
    const ran = await run(language, code, entry, tc, hints);
    const r = blamesCode(ran, entryFromSpec) ? ran : { ...ran, unverifiable: true };
    results.push(r);
    if (r !== ran) continue;
    // The rest would hit the same wall (every case compiles the same code with
    // the same toolchain); don't hold a runner slot for N more timeouts.
    if (r.unverifiable) break;
  }
  // A real failure (the code ran or compiled and was wrong) drives the
  // correction. A run that says nothing about the code (RunResult.unverifiable)
  // never does: with no real failure, the answer is unverified, not wrong.
  const firstFailure = results.find(r => r.status !== 'pass' && !r.unverifiable);
  const passedCount = results.filter(r => r.status === 'pass').length;
  if (!firstFailure && results.some(r => r.unverifiable)) {
    return { ...emptyVerdict('unverifiable', language), backend: 'local', results, total: results.length, passedCount };
  }
  return {
    passed: results.length > 0 && !firstFailure,
    skipped: false,
    language,
    backend: 'local',
    results,
    firstFailure,
    total: results.length,
    passedCount,
  };
};

/** Build the one-shot repair prompt from the first failing run. */
const buildRepairPrompt = (question: string | undefined, code: string, language: VerifyLanguage, failure: RunResult, codingShape?: CodingShape | null): string => {
  const f = failure;
  const what = f.status === 'error'
    ? `it failed to run: ${f.error}`
    : `for input ${renderValue(f.case.input)} it returned ${renderValue(f.actual)} but the correct output is ${renderValue(f.case.expected)}`;
  return `Your previous ${language} solution is INCORRECT — ${what}.

${question ? `Problem:\n${question}\n\n` : ''}Your code:
\`\`\`${language}
${code}
\`\`\`

Fix ONLY the bug so the function returns the correct output for that input (and all others). ${repairFormatInstruction(codingShape)} and re-emit the hidden <verification_spec> with the same cases. Do not change the function name. Output the full corrected answer.`;
};

/** One-shot repair prompt for a SQL answer whose result set was wrong. */
const buildSqlRepairPrompt = (question: string | undefined, query: string, expected: unknown, actual: unknown, codingShape?: CodingShape | null): string =>
  `Your SQL query returned a different result set than expected.

${question ? `Problem:\n${question}\n\n` : ''}Your query:
\`\`\`sql
${query}
\`\`\`

Expected rows: ${renderValue(expected, 400)}
Your query returned: ${renderValue(actual, 400)}

Fix the query to produce EXACTLY the expected rows. ${repairFormatInstruction(codingShape)} and re-emit the hidden <verification_spec> with the same schema/seeds/expected (language "sql"). Output the full corrected answer.`;

/**
 * Verify a coding answer end-to-end. Returns a VerificationOutcome describing
 * the verdict and any correction. NEVER throws — verification failure must not
 * break the answer flow. The caller decides UI: badge on pass, new message on
 * a successful correction, warning flag otherwise.
 */
export const verifyCodingAnswer = async (opts: VerifyCodingOptions): Promise<VerificationOutcome> => {
  const run = opts.runCase ?? defaultRunCase;
  const runSql = opts.runSql ?? defaultRunSql;
  const langAvailable = opts.languageAvailable ?? defaultLangAvailable;
  const emit = opts.onEvent ?? (() => { /* noop */ });

  try {
    emit('code_verify_started');

    const { spec } = extractVerificationSpec(opts.answer);
    const codeBlock = extractCodeBlock(opts.answer);
    if (!codeBlock.code) {
      emit('code_verify_skipped', { reason: 'no_code' });
      return { verdict: emptyVerdict('no_code') };
    }

    // Resolve language. CRITICAL: if the model EXPLICITLY declared a language
    // (in the spec or the fenced code tag) but it's not one we model
    // (`normalizeLanguage` → null), that's an UNSUPPORTED language — skip
    // immediately. We must NOT fall through to inferLanguageFromText, which would
    // guess a wrong language (e.g. PHP→javascript, Ruby→python) and run foreign
    // code in the wrong interpreter. Inference is only for when NO language was
    // declared at all.
    // Use the spec's RAW declared language (NOT spec.language, which defaults to
    // 'python' for unknowns) and the fenced tag. Either being present-but-
    // unrecognized means "unsupported" → skip without inferring.
    const declaredRaw = (spec?.declaredLanguageRaw ?? '').trim() || (codeBlock.declaredTag ?? '').trim();
    const declaredLang = declaredRaw ? normalizeLanguage(declaredRaw) : null;
    if (declaredRaw && !declaredLang) {
      emit('code_verify_skipped', { reason: 'unsupported_language', declared: declaredRaw.slice(0, 24) });
      return { verdict: emptyVerdict('unsupported_language') };
    }
    const language: VerifyLanguage | null =
      declaredLang ||
      inferLanguageFromText(`${opts.question || ''}\n${opts.answer}`);
    if (!language) {
      emit('code_verify_skipped', { reason: 'unknown_language' });
      return { verdict: emptyVerdict('unsupported_language') };
    }

    // ── SQL: a structurally different path (no entry/args; query vs result set).
    // Routed before the entry(args) machinery. Skips cleanly when sqlite3 is
    // absent or the spec lacks schema/expected — never a false verdict.
    if (language === 'sql') {
      if (!spec?.sql || !Array.isArray(spec.sql.schema) || spec.sql.schema.length === 0
          || !Array.isArray(spec.sql.expected)) {
        emit('code_verify_skipped', { reason: 'no_sql_spec' });
        return { verdict: emptyVerdict('no_spec', 'sql') };
      }
      if (!(await langAvailable('sql'))) {
        emit('code_verify_skipped', { reason: 'runtime_unavailable', language: 'sql' });
        return { verdict: emptyVerdict('runtime_unavailable', 'sql') };
      }
      emit('tests_extracted', { count: 1, language: 'sql', rows: spec.sql.expected.length });
      const t0sql = nowMs();
      const sqlResult = await runSql(codeBlock.code, spec.sql);
      emit('code_executed', { language: 'sql', backend: 'local', ms: nowMs() - t0sql, status: sqlResult.status });
      const sqlVerdict: Verdict = {
        passed: sqlResult.status === 'pass',
        skipped: false, language: 'sql', backend: 'local',
        results: [sqlResult], firstFailure: sqlResult.status === 'pass' ? undefined : sqlResult,
        total: 1, passedCount: sqlResult.status === 'pass' ? 1 : 0,
      };
      if (sqlVerdict.passed) { emit('code_verify_passed', { language: 'sql', total: 1 }); return { verdict: sqlVerdict }; }
      // A SQL 'error' (dialect/parse) is a SKIP-equivalent — never offer a
      // correction for an unverifiable query; only a real 'fail' (ran, wrong
      // rows) is worth correcting.
      emit('code_verify_failed', { language: 'sql', firstFailureStatus: sqlResult.status });
      if (sqlResult.status !== 'fail' || !opts.correct) return { verdict: sqlVerdict };
      emit('code_correction_used', { language: 'sql' });
      const sqlRepair = buildSqlRepairPrompt(opts.question, codeBlock.code, spec.sql.expected, sqlResult.actual, opts.codingShape);
      let correctedSqlAnswer = '';
      try { correctedSqlAnswer = await opts.correct(sqlRepair); }
      catch (e: any) { emit('code_correction_error', { message: String(e?.message || e).slice(0, 120) }); return { verdict: sqlVerdict }; }
      if (!correctedSqlAnswer.trim()) return { verdict: sqlVerdict };
      const reCode = extractCodeBlock(correctedSqlAnswer);
      const reSpec = extractVerificationSpec(correctedSqlAnswer).spec;
      let reOk = false;
      if (reCode.code && reSpec?.sql) {
        const reRes = await runSql(reCode.code, reSpec.sql);
        reOk = reRes.status === 'pass';
        emit('code_correction_reverified', { passed: reOk });
      }
      if (!reOk) return { verdict: sqlVerdict };
      return {
        verdict: sqlVerdict,
        corrected: {
          answer: correctedSqlAnswer,
          reVerifiedPassed: true,
          note: 'Corrected: the previous query returned a different result set.',
        },
      };
    }

    // Local slice: python/js/cpp/java execute locally (compiled langs gated on
    // toolchain). Cloud languages are a clean skip until cloud is enabled.
    if (!isLocallyRunnable(language)) {
      emit('code_verify_skipped', { reason: 'cloud_language_pending', language });
      return { verdict: emptyVerdict('unsupported_language', language) };
    }
    if (!(await langAvailable(language))) {
      emit('code_verify_skipped', { reason: 'runtime_unavailable', language });
      return { verdict: emptyVerdict('runtime_unavailable', language) };
    }

    // Entry: spec wins; otherwise best-effort guess from the code.
    const entryFromSpec = Boolean(spec?.entry);
    const entry = spec?.entry || guessEntry(codeBlock.code, language);
    if (!entry) {
      emit('code_verify_skipped', { reason: 'no_entry', language });
      return { verdict: emptyVerdict('no_spec', language) };
    }

    // Build the case list: problem examples (ground truth) + model cases, deduped.
    const problemCases = [
      ...parseProblemExamples(opts.question),
      ...parseProblemExamples(opts.screenText),
    ];
    const modelCases = spec?.cases ?? [];
    let cases = mergeTestCases(problemCases, modelCases);
    // No real cases anywhere → smoke test (run-without-crash) still catches
    // syntax/compile errors like the ", 1" bug.
    if (cases.length === 0) cases = [smokeCase()];

    emit('tests_extracted', { count: cases.length, problem: problemCases.length, model: modelCases.length, language });

    // Structure hints (Python/JS linked-list/tree problems). From the spec only;
    // C++ derives these from the signature and ignores them. Absent → all 'value'.
    const hints: StructHints = { argTypes: spec?.argTypes, retType: spec?.retType };

    const t0 = nowMs();
    let verdict = await executeAll(language, codeBlock.code, entry, cases, run, hints, entryFromSpec);
    emit('code_executed', { language, backend: 'local', ms: nowMs() - t0, total: verdict.total, passed: verdict.passedCount });
    if (verdict.skipped) {
      emit('code_verify_skipped', { reason: 'unverifiable', language });
      return { verdict };
    }

    if (verdict.passed) {
      emit('code_verify_passed', { language, total: verdict.total });
      return { verdict };
    }
    emit('code_verify_failed', { language, firstFailureStatus: verdict.firstFailure?.status });

    // ── One-shot correction (bounded, no loops) ──────────────────────────────
    if (!opts.correct || !verdict.firstFailure) {
      return { verdict };
    }
    emit('code_correction_used', { language });
    const repairPrompt = buildRepairPrompt(opts.question, codeBlock.code, language, verdict.firstFailure, opts.codingShape);
    let correctedAnswer = '';
    try {
      correctedAnswer = await opts.correct(repairPrompt);
    } catch (e: any) {
      emit('code_correction_error', { message: String(e?.message || e).slice(0, 120) });
      return { verdict };
    }
    if (!correctedAnswer || !correctedAnswer.trim()) return { verdict };

    // Re-verify the corrected code against the SAME cases.
    const correctedCode = extractCodeBlock(correctedAnswer);
    const correctedSpec = extractVerificationSpec(correctedAnswer);
    const correctedEntry = correctedSpec.spec?.entry || entry;
    let reVerifiedPassed = false;
    if (correctedCode.code) {
      // Prefer the corrected spec's hints if it re-declared them, else reuse.
      const reHints: StructHints = { argTypes: correctedSpec.spec?.argTypes ?? hints.argTypes, retType: correctedSpec.spec?.retType ?? hints.retType };
      const reVerdict = await executeAll(language, correctedCode.code, correctedEntry, cases, run, reHints,
        Boolean(correctedSpec.spec?.entry) || entryFromSpec);
      reVerifiedPassed = reVerdict.passed;
      emit('code_correction_reverified', { passed: reVerifiedPassed, total: reVerdict.total });
    }

    // A revision that does not pass the same cases is not shown: it replaces
    // the answer the user is reading, and an unproven rewrite of a possibly
    // correct answer is worse than the original with a warning.
    if (!reVerifiedPassed) return { verdict };

    const f = verdict.firstFailure;
    const note = `Corrected: the previous code ${f.status === 'error' ? 'failed to run' : `returned ${renderValue(f.actual)} for input ${renderValue(f.case.input)}`}.`;

    return { verdict, corrected: { answer: correctedAnswer, reVerifiedPassed, note } };
  } catch (e: any) {
    emit('code_verify_error', { message: String(e?.message || e).slice(0, 120) });
    return { verdict: emptyVerdict('no_spec') };
  }
};

// JavaScript reserved keywords that cannot be used as identifiers in typeof/call
// expressions inside the driver template. Any name the method-shorthand regex
// matches that is in this set must be skipped — `for (...)  {` is the canonical
// false-positive that caused "attempt to inspect `for` as an identifier".
const JS_RESERVED = new Set([
  'for', 'if', 'else', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'return', 'try', 'catch', 'finally', 'throw', 'new', 'delete', 'typeof',
  'instanceof', 'in', 'of', 'void', 'yield', 'await', 'async', 'static',
  'class', 'extends', 'super', 'import', 'export', 'default', 'with',
  'let', 'const', 'var', 'function', 'null', 'true', 'false',
]);

// Best-effort entry guess when the model omitted the spec: first def/function/
// public method name in the code. Returns '' when nothing is confidently found.
const guessEntry = (code: string, language: VerifyLanguage): string => {
  if (language === 'python') {
    const defs = [...code.matchAll(/^\s*def\s+([A-Za-z_]\w*)\s*\(/gm)].map(m => m[1]).filter(n => n !== '__init__');
    // Prefer a non-dunder method/function; the LAST top-levelish def is often the solver.
    return defs.find(n => !n.startsWith('_')) || defs[0] || '';
  }
  if (language === 'javascript' || language === 'typescript') {
    // `var name = function(` (LeetCode's JS stub) must win over a named helper
    // nested inside it, which the driver cannot reach.
    const assigned = code.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/);
    if (assigned) return assigned[1];
    const fn = code.match(/function\s+([A-Za-z_$][\w$]*)\s*\(/);
    if (fn) return fn[1];
    const arrow = code.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/);
    if (arrow) return arrow[1];
    // Method shorthand: `  getBill(product, amount) {`. The opening brace
    // anchors this, but `for (...)  {`, `if (...) {`, etc. match the same
    // shape — guard against reserved keywords explicitly.
    const methods = [...code.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)]
      .map(m => m[1])
      .filter(n => !JS_RESERVED.has(n));
    return methods[0] ?? '';
  }
  return '';
};

// performance.now via globalThis (Node test env has it); falls back to 0 deltas
// when unavailable so this never throws.
const nowMs = (): number => {
  try { const p: any = (globalThis as any).performance; if (p?.now) return p.now(); } catch { /* noop */ }
  return Date.now();
};

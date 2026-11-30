// electron/llm/__tests__/LiveBrainWriterPrompt2026_11_28.test.mjs
//
// Deepgram Flux + AI provider answers sounded written and ran long. Since
// 2026-11-29 (user decision, amends D20) Live Brain writer turns use their own
// prompt with the same content as the Gemini Live candidate prompt, and it
// REPLACES the composed What-to-Answer system prompt instead of wrapping it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
    buildLiveBrainWriterSystemPrompt,
    stripAppDefaultLength,
    LIVE_BRAIN_WRITER_SYSTEM_PROMPT,
    LIVE_BRAIN_WRITER_BACKGROUND,
    LIVE_BRAIN_WRITER_CLOSING,
} = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/liveBrainWriterPrompt.js')).href);
const { SPOKEN_INTERVIEW_BACKGROUND, SPOKEN_INTERVIEW_STYLE } = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/answerStyle.js')).href);
const { LIVE_ANSWER_SHAPES } = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/liveAnswerShapes.js')).href);
const {
    isExplicitDesignOrDiagramRequest,
    resolveDiagramTurn,
    SYSTEM_DESIGN_ACTION_INSTRUCTION,
} = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/diagramPromptSignals.js')).href);
const { planAnswer, formatAnswerPlanForPrompt } = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/AnswerPlanner.js')).href);

test('writer prompt is standalone: rules, background, diagram, skill, then the closing reminder last', () => {
    const prompt = buildLiveBrainWriterSystemPrompt({ includeBackground: true, diagramContract: 'DIAGRAM RULES', activeSkillBlock: '## ACTIVE SKILL\nSKILL TEXT' });
    assert.ok(prompt.startsWith(LIVE_BRAIN_WRITER_SYSTEM_PROMPT));
    assert.ok(prompt.endsWith(LIVE_BRAIN_WRITER_CLOSING));
    const order = [LIVE_BRAIN_WRITER_BACKGROUND, 'DIAGRAM RULES', 'SKILL TEXT', LIVE_BRAIN_WRITER_CLOSING].map(s => prompt.indexOf(s));
    assert.ok(order.every(i => i > 0));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.equal(buildLiveBrainWriterSystemPrompt({ includeBackground: false }), `${LIVE_BRAIN_WRITER_SYSTEM_PROMPT}\n\n${LIVE_BRAIN_WRITER_CLOSING}`);
});

test('writer prompt keeps the turn sentinels the engine parses', () => {
    assert.ok(LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes('output exactly [[NO_ACTION]]'));
    assert.ok(LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes('start the reply with Ask:'));
    assert.match(LIVE_BRAIN_WRITER_SYSTEM_PROMPT, /\[relieved\]/);
});

test('writer prompt covers every heavy question type and the text-model rules', () => {
    for (const section of ['Coding or DSA problem', 'SQL:', 'Machine coding', 'System design, only for an explicit "design X" request', 'Debugging or a production scenario', 'Experience:', 'Be correct, but do not try to cover everything.', '# Your material']) {
        assert.ok(LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes(section), section);
    }
});

test('drift guard: the writer keeps the same voice, background and shape rules as the Gemini Live prompt', () => {
    const speak = SPOKEN_INTERVIEW_STYLE.split('\n').find(line => line.startsWith('How you speak:'));
    assert.ok(speak && LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes(speak), 'How you speak paragraph drifted from SPOKEN_INTERVIEW_STYLE');
    assert.ok(LIVE_BRAIN_WRITER_BACKGROUND.startsWith(SPOKEN_INTERVIEW_BACKGROUND), 'background rule drifted from SPOKEN_INTERVIEW_BACKGROUND');
    for (const sentence of [
        'Work out what the interviewer is really testing.',
        'Open with your approach or direct answer in one line.',
        'Never give a conclusion without its reason or main trade-off.',
        'Talk about your own past work, projects or companies only when the interviewer asks about your experience',
        'For every other question, answer the topic itself, with a general example if it helps, and do not bring in your projects.',
        'Never say labels such as "Situation:" or "Task:".',
        'Use different projects across stories, not the same one every time.',
    ]) {
        assert.ok(LIVE_ANSWER_SHAPES.includes(sentence), `shared shapes lost: ${sentence}`);
        assert.ok(LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes(sentence), `writer lost: ${sentence}`);
    }
});

test('writer prompt carries none of the contradicting base-prompt rules and lets the question decide the length', () => {
    const prompt = buildLiveBrainWriterSystemPrompt({ includeBackground: true });
    for (const banned of [/Do not force fillers/, /40 to 80 words/, /grounded in the evidence/, /never fabricate/i, /\d–\d sentences/, /You are Natively/]) {
        assert.doesNotMatch(prompt, banned);
    }
    assert.ok(prompt.includes('about 40 seconds of talking (about 100 words)'));
    assert.doesNotMatch(prompt, /about \d+ to \d+ words/);
    assert.match(prompt, /Short by default: most answers are 2 to 4 sentences/);
    assert.match(prompt, /"first thing" or "one thing" means give one thing/);
    assert.match(prompt, /English is not your first language, so you speak simple, plain Indian English/);
    assert.match(prompt, /Opening: start with one natural line/);
    assert.match(prompt, /Closing: end with one short natural line/);
    assert.match(prompt, /do not try to cover everything/);
    assert.match(prompt, /Facts that are in your resume and profile stay the same/);
    assert.match(prompt, /Always give the interviewer exactly what they asked for/);
});

test('writer prompt carries the spoken anti-AI patterns from the humanize skill, not the skill itself', () => {
    for (const rule of [
        'Do not end with a balancing "but" or "though" line',
        'Do not use the same shape every time.',
        'Mix very short sentences with longer ones',
        'Do not explain every step.',
        'Use the real number of points.',
        'No neat wrap-up or feel-good line.',
    ]) {
        assert.ok(LIVE_BRAIN_WRITER_SYSTEM_PROMPT.includes(rule), rule);
    }
    // The skill's standing rule forbids invented details, which contradicts the background rule.
    assert.doesNotMatch(LIVE_BRAIN_WRITER_SYSTEM_PROMPT, /Never invent details/i);
    assert.doesNotMatch(LIVE_BRAIN_WRITER_SYSTEM_PROMPT, /Humanize AI Text/);
});

test('stripAppDefaultLength removes only the app default length block', () => {
    const user = [
        '<evidence source_type="RESUME">resume</evidence>',
        '<presentation_instruction note="Form for this question. Affects layout ONLY.">\nnumbered\n</presentation_instruction>',
        '<presentation_instruction note="App default for length. Affects length and delivery ONLY.">\nLENGTH: 40 to 60 words\n</presentation_instruction>',
        '<user_instructions>answer in one line</user_instructions>',
    ].join('\n\n');
    const out = stripAppDefaultLength(user);
    assert.doesNotMatch(out, /App default for length|LENGTH: 40 to 60/);
    for (const kept of ['resume', 'Form for this question', 'answer in one line']) assert.ok(out.includes(kept), kept);
    const userSet = '<presentation_instruction note="App default for length. It applies only where the user instructions below are silent on length.">\nX\n</presentation_instruction>\n\nQ';
    assert.equal(stripAppDefaultLength(userSet), 'Q');
});

test('WhatToAnswerLLM replaces the composed prompt on writer turns and leaves other turns alone', () => {
    const wta = fs.readFileSync(path.resolve(__dirname, '../WhatToAnswerLLM.ts'), 'utf8');
    assert.match(wta, /_wtaSystemPrompt = buildLiveBrainWriterSystemPrompt\(\{/);
    assert.doesNotMatch(wta, /buildLiveBrainWriterSystemPrompt\(\s*_wtaSystemPrompt/);
    assert.match(wta, /requestSnapshot\?\.spokenInterview && !requestSnapshot\.liveBrainWriter/);
    assert.match(wta, /requestSnapshot\?\.liveBrainWriter \? stripAppDefaultLength\(_wtaUserComposed\) : _wtaUserComposed/);
    assert.match(wta, /if \(answerPlan && \(!requestSnapshot\?\.liveBrainWriter \|\| codingSignals\.codingTask\)\)/);
    // Coding/DSA turns (incl. screenshots) keep the composed prompt and its coding contract.
    assert.match(wta, /if \(requestSnapshot\?\.liveBrainWriter && !codingSignals\.codingTask\) \{\s*_wtaSystemPrompt = buildLiveBrainWriterSystemPrompt/);
    const engine = fs.readFileSync(path.resolve(__dirname, '../../IntelligenceEngine.ts'), 'utf8');
    assert.match(engine, /options\?\.liveBrain \|\| options\?\.privateDraft \? \{ liveBrainWriter: true as const \}/);
    assert.match(engine, /liveBrainWriter:\s*Boolean\(options\?\.liveBrain \|\| options\?\.privateDraft\)/);
});

test('isExplicitDesignOrDiagramRequest distinguishes explicit design/draw asks from production scenarios', () => {
    for (const q of [
        'Design a URL shortener',
        'Can you draw the architecture?',
        'How would you design a rate limiter for an API?',
        'Sketch the components',
        'Design Twitter',
        "Let's design WhatsApp.",
        'How would you build a chat system for a million users?',
        'Okay. Can you design Instagram stories?',
    ]) {
        assert.equal(isExplicitDesignOrDiagramRequest(q), true, `expected true for: ${q}`);
    }

    for (const q of [
        'Imagine your Redis server goes down during peak traffic. What happens?',
        'Suppose your rate limiter in Redis fails open. How do you handle that?',
        'If the cache becomes empty after deploy, what happens to the database?',
        'Page load is five seconds. What do you check first?',
        'If you see slow SQL queries after traffic returns, what is your first debugging step?',
        'What design patterns did you use in that project?',
        'Describe a tough choice between speed and quality.',
        'Why did you make that design decision?',
    ]) {
        assert.equal(isExplicitDesignOrDiagramRequest(q), false, `expected false for: ${q}`);
    }
});

test('Live Brain writer turns gate out diagrams on scenario questions without regressing non-Live-Brain turns', () => {
    const scenario = 'Imagine your Redis server goes down completely during peak traffic. What happens to your API requests, and how do you keep Postgres safe?';
    const liveScenario = resolveDiagramTurn({
        question: scenario,
        answerType: 'system_design_answer',
        activeDesign: null,
        featureEnabled: true,
        liveBrainWriter: true,
    });
    assert.equal(liveScenario.request.enabled, false);
    assert.equal(liveScenario.signals, null);
    assert.equal(liveScenario.turnBlock, '');

    const nonLiveScenario = resolveDiagramTurn({
        question: scenario,
        answerType: 'system_design_answer',
        activeDesign: null,
        featureEnabled: true,
    });
    assert.equal(nonLiveScenario.request.enabled, true);
    assert.ok(nonLiveScenario.signals);

    const liveExplicit = resolveDiagramTurn({
        question: 'Design a URL shortener',
        answerType: 'system_design_answer',
        activeDesign: null,
        featureEnabled: true,
        liveBrainWriter: true,
    });
    assert.equal(liveExplicit.request.enabled, true);
    assert.ok(liveExplicit.signals);

    const liveActionCard = resolveDiagramTurn({
        question: scenario,
        answerType: 'system_design_answer',
        activeDesign: null,
        actionInstruction: SYSTEM_DESIGN_ACTION_INSTRUCTION,
        forceDesign: true,
        featureEnabled: true,
        liveBrainWriter: true,
    });
    assert.equal(liveActionCard.request.enabled, true);
});

test('formatAnswerPlanForPrompt drops system-design template on gated Live Brain scenario turns', () => {
    const plan = { ...planAnswer('Imagine Redis goes down'), answerType: 'system_design_answer' };
    const gated = formatAnswerPlanForPrompt(plan, false, undefined, true);
    assert.doesNotMatch(gated, /Clarify Requirements:|Follow the diagram contract in the system prompt/);
    const normal = formatAnswerPlanForPrompt(plan, false);
    assert.match(normal, /Clarify Requirements:|Follow the diagram contract in the system prompt/);
});

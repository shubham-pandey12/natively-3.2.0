import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const dist = '../../../../dist-electron/';
const load = (name) => require(`${dist}premium/electron/liveBrain/${name}.js`);
const { createResponseParser, NO_ACTION_SENTINEL, ASK_SENTINEL } = load('responseParser');
const { DECIDE_TURN_TOOL, toGeminiDecideTurnTool, parseDecideTurnArgs } = load('decideTurnTool');
const { buildDeciderInstructions, buildAnswerInstructions, buildDeepgramInstructions, buildProviderInstructions, FILLER_TURN_RULE } = load('instructions');
const { DEEPGRAM_MAX_MANAGED_PROMPT_CHARS } = load('instructions');
const { createLiveBrain } = load('index');
const { FakeLiveBrain } = load('__tests__/FakeLiveBrain');
const {
    HUMAN_SPOKEN_ANSWER_CONTRACT,
    SPOKEN_ANSWER_CONTRACT,
    UNIVERSAL_WHAT_TO_ANSWER_PROMPT,
    MODE_TECHNICAL_INTERVIEW_PROMPT,
    SHARED_CODING_RULES,
} = require(`${dist}electron/llm/prompts.js`);
const { LIVE_ANSWER_SHAPES } = require(`${dist}electron/llm/liveAnswerShapes.js`);
const { buildLiveBrainWriterSystemPrompt } = require(`${dist}electron/llm/liveBrainWriterPrompt.js`);

const kind = (value) => ({ type: 'kind', kind: value });
const text = (value) => ({ type: 'text', text: value });

test('D20 realtime providers use the short candidate prompt and keep their turn protocol', () => {
    assert.ok(LIVE_ANSWER_SHAPES.length <= 1_400);
    assert.match(LIVE_ANSWER_SHAPES, /only when the interviewer asks about your experience/);
    assert.match(LIVE_ANSWER_SHAPES, /do not bring in your projects/);
    assert.doesNotMatch(LIVE_ANSWER_SHAPES, /example from your own work/);
    assert.doesNotMatch(LIVE_ANSWER_SHAPES, /\n#/);
    const providers = [
        ['gemini-live'], ['openai-realtime'], ['elevenlabs-realtime'], ['amazon-sonic'], ['openrouter-audio'],
        ['deepgram-voice-agent', 'managed'], ['deepgram-voice-agent', 'byo'],
    ];
    const role = "You are the candidate in a live job interview. You hear the interviewer. Text lines beginning 'Candidate said:' are things you already said. Say exactly what you would say out loud next, as yourself, in first person.";
    const closing = 'Remember: you are talking, not writing. Simple Indian English, natural and real. Sound like yourself.';
    for (const [id, thinkMode] of providers) {
        const profileContext = 'Built an order queue';
        const inputs = { modeTemplate: 'technical-interview', modePrompt: 'Old mode suffix', profileContext };
        const prompt = buildProviderInstructions(inputs, 'full', id, thinkMode);
        assert.ok(prompt.startsWith(role), id);
        assert.ok(prompt.endsWith(closing), id);
        // No hardcoded example answers: the model follows instructions only.
        assert.doesNotMatch(prompt, /Examples of tone|→/);
        assert.match(prompt, /Indian English, like an Indian software engineer/);
        assert.ok(prompt.includes(LIVE_ANSWER_SHAPES), id);
        assert.match(prompt, /Never announce your thinking/);
        assert.match(prompt, /only when the interviewer asks about your experience/);
        assert.match(prompt, /For a story about your experience, start with one natural line that sets the scene/);
        assert.match(prompt, /Length, so answers are not all the same size/);
        assert.match(prompt, /always say the exact fix you made/);
        assert.match(prompt, /If the interviewer asks the same question again, answer it fresh from the beginning/);
        assert.match(prompt, /If the interviewer asks several questions in one turn, answer all of them in order/);
        assert.doesNotMatch(prompt, /Usually 2–3 short sentences|Stop when the point is made/);
        assert.match(prompt, /Build a believable answer from your real skills, tech stack and experience/);
        assert.match(prompt, /Keep every detail consistent with what you said earlier/);
        assert.doesNotMatch(prompt, /don't make one up|Say honestly what you haven't done/);
        assert.doesNotMatch(prompt, /Brief thinking out loud is fine/);
        assert.match(prompt, /Ask for clarification only when missing information materially changes the answer/);
        assert.match(prompt, /If the interviewer moves on without clarifying, answer with a stated assumption/);
        assert.match(prompt, /The newest interviewer instruction overrides earlier requirements/);
        assert.doesNotMatch(prompt, /Only claim experience supported by the candidate's résumé or profile/);
        assert.ok(prompt.includes(FILLER_TURN_RULE), id);
        assert.match(prompt, /If an earlier instruction conflicts with this live turn protocol, follow the live turn protocol\./, id);
        for (const oldPrompt of [UNIVERSAL_WHAT_TO_ANSWER_PROMPT, MODE_TECHNICAL_INTERVIEW_PROMPT, HUMAN_SPOKEN_ANSWER_CONTRACT, inputs.modePrompt]) {
            assert.ok(!prompt.includes(oldPrompt.trim()), id);
        }
        assert.equal(prompt, buildProviderInstructions(inputs, 'trimmed', id, thinkMode), id);
        assert.ok(prompt.indexOf('Candidate profile context:') + closing.length <= 8_000, id);
        const textProtocol = id === 'openai-realtime' || id === 'openrouter-audio';
        assert.equal(prompt.includes(`For a clarification, start with ${ASK_SENTINEL}`), textProtocol, id);
        assert.equal(prompt.includes('For a clarification, start with "Ask:"'), !textProtocol, id);
        assert.equal(prompt.includes('MANDATORY TURN OUTPUT: Never greet, acknowledge, or offer help.'), id === 'elevenlabs-realtime', id);
    }
    assert.equal(buildProviderInstructions({}, 'full', 'deepgram-flux'), '');
    const pipelineFull = buildProviderInstructions({ profileContext: 'Built an order queue' }, 'full', 'pipeline');
    assert.notEqual(pipelineFull, buildProviderInstructions({ profileContext: 'Built an order queue' }, 'trimmed', 'pipeline'));
    assert.match(pipelineFull, /Build a believable answer from your real skills, tech stack and experience/);
    assert.doesNotMatch(pipelineFull, /Only claim experience supported by the candidate's résumé or profile/);
});

test('managed Deepgram keeps shared answer shapes in its bounded core', () => {
    const warning = (message) => message;
    const originalWarn = console.warn;
    console.warn = warning;
    try {
        const prompt = buildProviderInstructions({
            profileContext: 'Candidate profile. ' + 'P'.repeat(30_000),
            modeContext: '<active_mode_custom_instructions>\n' + 'M'.repeat(30_000) + '\n</active_mode_custom_instructions>',
        }, 'full', 'deepgram-voice-agent', 'managed');
        assert.ok(prompt.length <= DEEPGRAM_MAX_MANAGED_PROMPT_CHARS);
        assert.ok(prompt.includes(LIVE_ANSWER_SHAPES));
        assert.ok(prompt.includes(FILLER_TURN_RULE));
        assert.match(prompt, /For a clarification, start with "Ask:"/);
    } finally {
        console.warn = originalWarn;
    }
});

test('writer has its own copy of the answer shapes, question-led length, and keeps its closing reminder last', () => {
    // 2026-11-29 (amends D20): a separate copy, so the shared block is not embedded verbatim.
    const prompt = buildLiveBrainWriterSystemPrompt({ includeBackground: true });
    assert.ok(!prompt.includes(LIVE_ANSWER_SHAPES));
    assert.match(prompt, /natural spoken story/);
    assert.doesNotMatch(prompt, /not with STAR labels/i);
    assert.match(prompt, /Machine coding or low level design: the main classes/);
    assert.match(prompt, /Coding or DSA problem: two or three spoken sentences/);
    assert.match(prompt, /SQL: one line on the approach, the query in a fenced sql block/);
    assert.match(prompt, /Let the question decide the length\.[\s\S]*?Short by default: most answers are 2 to 4 sentences/);
    assert.ok(prompt.endsWith('Filler means [[NO_ACTION]]; a needed clarification starts with Ask:.'));
    assert.ok(buildLiveBrainWriterSystemPrompt({ includeBackground: false }).endsWith('Filler means [[NO_ACTION]]; a needed clarification starts with Ask:.'));
});

test('a writer prompt change leaves every realtime provider prompt untouched', () => {
    // The realtime prompts are built only from instructions.ts; the writer file is never imported there.
    const fs = require('node:fs');
    const path = require('node:path');
    const { fileURLToPath } = require('node:url');
    const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../instructions.ts'), 'utf8');
    assert.doesNotMatch(source, /liveBrainWriterPrompt/);
    const writer = buildLiveBrainWriterSystemPrompt({ includeBackground: true });
    for (const id of ['gemini-live', 'openai-realtime', 'elevenlabs-realtime', 'deepgram-voice-agent', 'amazon-sonic', 'openrouter-audio']) {
        const prompt = buildProviderInstructions({}, 'full', id);
        assert.ok(prompt.includes(LIVE_ANSWER_SHAPES), id);
        assert.ok(!prompt.includes('about 40 seconds of talking'), id);
        assert.notEqual(prompt, writer);
    }
});

test('standing skills follow the other realtime context and empty skills are omitted', () => {
    const ctx = {
        modeName: 'Mock interview', profileContext: 'Built an order queue',
        notebookText: 'Needs retries', modeContext: 'Use examples from operations.',
        standingSkills: 'Use everyday Spanish.',
    };
    const prompt = buildProviderInstructions(ctx, 'full', 'gemini-live');
    const ordered = [ctx.modeName, ctx.profileContext, ctx.notebookText, ctx.modeContext, 'Standing skills:', ctx.standingSkills, 'Remember:'];
    assert.deepEqual(ordered.map(block => prompt.indexOf(block)), ordered.map(block => prompt.indexOf(block)).sort((a, b) => a - b));
    assert.ok(ordered.every(block => prompt.includes(block)));
    assert.ok(!buildProviderInstructions({ ...ctx, standingSkills: '   ' }, 'full', 'gemini-live').includes('Standing skills:'));
});

test('wait commits as soon as its split sentinel completes and emits no text', () => {
    const parser = createResponseParser();
    assert.deepEqual(parser.push('  **[[NO_'), []);
    assert.deepEqual(parser.push('ACTION]]'), [kind('wait')]);
    assert.deepEqual(parser.push('** should not be shown'), []);
    assert.deepEqual(parser.finish(), []);
});

test('ask consumes split Markdown and quote wrappers around the sentinel', () => {
    const parser = createResponseParser();
    assert.deepEqual(parser.push(' > **`“[[A'), []);
    assert.deepEqual(parser.push('SK]]”`*'), [kind('ask')]);
    assert.deepEqual(parser.push('*   '), []);
    assert.deepEqual(parser.push('Which '), [text('Which ')]);
    assert.deepEqual(parser.push('database?'), [text('database?')]);
    assert.deepEqual(parser.finish(), []);
    assert.deepEqual(parser.push('after finish'), []);
});

test('the classified answer preserves tentative prefixes and mid-text sentinels verbatim', () => {
    const parser = createResponseParser();
    assert.deepEqual(parser.push('  **'), []);
    assert.deepEqual(parser.push('Start here'), [kind('answer'), text('  **Start here')]);
    assert.deepEqual(parser.push(' [[ASK]] or '), [text(' [[ASK]] or ')]);
    assert.deepEqual(parser.push(NO_ACTION_SENTINEL), [text(NO_ACTION_SENTINEL)]);
    assert.deepEqual(parser.finish(), []);
});

test('empty chunks do not commit a kind, and an incomplete sentinel is plain text at EOF', () => {
    const empty = createResponseParser();
    assert.deepEqual(empty.push(''), []);
    assert.deepEqual(empty.push(' \n \t'), []);
    assert.deepEqual(empty.finish(), []);
    assert.deepEqual(empty.finish(), []);

    const parser = createResponseParser();
    assert.deepEqual(parser.push('  [[NO_ACT'), []);
    assert.deepEqual(parser.finish(), [kind('answer'), text('  [[NO_ACT')]);
});

test('every chunk boundary preserves the decision and clarification text', () => {
    const input = `\n\t"${ASK_SENTINEL}"  **Which** database?`;
    for (let split = 0; split <= input.length; split++) {
        const parser = createResponseParser();
        const events = [...parser.push(input.slice(0, split)), ...parser.push(input.slice(split)), ...parser.finish()];
        assert.deepEqual(events.filter(event => event.type === 'kind'), [kind('ask')]);
        assert.equal(events.filter(event => event.type === 'text').map(event => event.text).join(''), '**Which** database?');
    }
});

test('spoken sentinels survive split chunks, punctuation and case', () => {
    for (const wait of ['No action', 'NO action.', '“no ACTION!”', '_No action_']) {
        const parser = createResponseParser();
        const events = [...Array.from(wait).flatMap(char => parser.push(char)), ...parser.finish()];
        assert.deepEqual(events, [kind('wait')]);
    }
    const parser = createResponseParser();
    assert.deepEqual(parser.push('“A'), []);
    assert.deepEqual(parser.push('sK ：” Wh'), [kind('ask'), text('Wh')]);
    assert.deepEqual(parser.push('ich one?'), [text('ich one?')]);
    assert.deepEqual(parser.finish(), []);
    assert.deepEqual(createResponseParser().push('No actionable error.'), [kind('answer'), text('No actionable error.')]);
    const bounded = createResponseParser();
    assert.deepEqual(bounded.push('*'.repeat(81)), [kind('answer'), text('*'.repeat(81))]);
});

test('spoken wait requires the whole response and preserves answers starting with No action', () => {
    for (const chunks of [['No action.'], ['No ac', 'tion.'], ['“No action…', '”  ']]) {
        const parser = createResponseParser();
        assert.deepEqual(chunks.flatMap(chunk => parser.push(chunk)), []);
        assert.deepEqual(parser.finish(), [kind('wait')]);
    }
    const parser = createResponseParser();
    assert.deepEqual(parser.push('No action'), []);
    assert.deepEqual(parser.push(' is required on the primary.'),
        [kind('answer'), text('No action is required on the primary.')]);
});

test('spoken Ask survives split indentation, Markdown markers, and multilingual text', () => {
    for (const chunks of [
        [' '.repeat(20) + 'Ask: Why?'],
        [' '.repeat(20), 'As', 'k: Why?'],
        ['### Ask: Why?'],
        ['##', '# ', 'Ask: Why?'],
        ['- Ask: Why?'],
        ['*', ' Ask: Why?'],
        ['1', '. ', 'Ask: Why?'],
        [' '.repeat(64), 'Ask: Why?'],
    ]) {
        const parser = createResponseParser();
        assert.deepEqual([...chunks.flatMap(chunk => parser.push(chunk)), ...parser.finish()],
            [kind('ask'), text('Why?')]);
    }
    const parser = createResponseParser();
    assert.deepEqual(parser.push('Ask: ¿Qué base de datos?'), [kind('ask'), text('¿Qué base de datos?')]);
});

test('the decide_turn declaration wraps the provider-neutral JSON schema for Gemini', () => {
    assert.equal(DECIDE_TURN_TOOL.name, 'decide_turn');
    assert.deepEqual(DECIDE_TURN_TOOL.parameters.properties.action.enum, ['answer', 'ask', 'wait']);
    assert.deepEqual(DECIDE_TURN_TOOL.parameters.properties.kind.enum, ['new', 'follow_up', 'correction']);
    assert.deepEqual(DECIDE_TURN_TOOL.parameters.required, ['action']);
    assert.deepEqual(toGeminiDecideTurnTool(), {
        functionDeclarations: [{
            name: 'decide_turn',
            description: DECIDE_TURN_TOOL.description,
            parametersJsonSchema: DECIDE_TURN_TOOL.parameters,
        }],
    });
});

test('decide_turn normalizes the three actions and reads serialized JSON', () => {
    assert.deepEqual(parseDecideTurnArgs({ action: ' answer ', question: ' Why Redis? ', kind: ' follow_up ', clarification: 'unused' }),
        { action: 'answer', question: 'Why Redis?', kind: 'follow_up' });
    assert.deepEqual(parseDecideTurnArgs('{"action":"ask","clarification":" Which database? ","kind":"unknown"}'),
        { action: 'ask', clarification: 'Which database?' });
    assert.deepEqual(parseDecideTurnArgs({ action: 'ask', clarification: 'Which database?', question: ' Design a catalog. ' }),
        { action: 'ask', clarification: 'Which database?', question: 'Design a catalog.' });
    assert.deepEqual(parseDecideTurnArgs({ action: 'wait', question: 'unused' }), { action: 'wait' });
});

test('decide_turn rejects incomplete or malformed arguments and caps long text', () => {
    for (const value of [
        {}, { action: 'answer' }, { action: 'answer', question: '  ' }, { action: 'ask' },
        { action: 'ask', clarification: 123 }, { action: 'speak' }, null, 'bad JSON', 'null', '[]', 42,
    ]) assert.equal(parseDecideTurnArgs(value), null);
    assert.equal(parseDecideTurnArgs({ action: 'answer', question: 'q'.repeat(2500) }).question.length, 2000);
    assert.equal(parseDecideTurnArgs({ action: 'ask', clarification: 'c'.repeat(400) }).clarification.length, 300);
    assert.equal(parseDecideTurnArgs({ action: 'ask', clarification: 'Which database?', question: 'q'.repeat(2500) }).question.length, 2000);
    assert.equal(parseDecideTurnArgs({ action: 'ask', clarification: 'c'.repeat(299) + '😀' }).clarification.length, 299);
});

test('the decider builder is pure and contains turn rules without spoken-answer style', () => {
    const context = Object.freeze({ profileSummary: 'Works on distributed caches', modeName: 'Technical Interview', notebookText: 'Caching is forbidden' });
    const output = buildDeciderInstructions(context);
    assert.equal(output, buildDeciderInstructions({ ...context }));
    for (const value of [
        'Candidate said:', 'decide_turn', 'Never speak an answer', 'materially changes the answer',
        'Never repeat a clarification', 'newest interviewer instruction', ...Object.values(context),
    ]) assert.ok(output.includes(value), value);
    assert.equal(output.includes('<human_spoken_answer_contract>'), false);
    assert.equal(output.includes('Start with the answer, not a windup.'), false);
    assert.equal(buildDeciderInstructions({}).includes('Interview notebook:'), false);
});

test('decider question drops constraints superseded by an interviewer correction', () => {
    assert.match(buildDeciderInstructions({}), /In question, the interviewer's latest correction replaces earlier conflicting constraints\. Drop the replaced constraint and never carry both\./);
});

test('answer variants retain the imported voice while trimmed omits scenario rules', () => {
    const context = Object.freeze({ profileContext: 'Has built a queue', modeName: 'My Google interview', modeTemplate: 'technical-interview', notebookText: 'Budget is fixed' });
    const full = buildAnswerInstructions(context, 'full');
    const trimmed = buildAnswerInstructions(context, 'trimmed');
    for (const [variant, output] of [['full', full], ['trimmed', trimmed]]) {
        assert.equal(output, buildAnswerInstructions({ ...context }, variant));
        assert.ok(output.includes(HUMAN_SPOKEN_ANSWER_CONTRACT.trim()));
        assert.ok(output.includes(SPOKEN_ANSWER_CONTRACT.trim()));
        assert.ok(output.includes('Start with the answer, not a windup.'));
        assert.equal(output.split('<human_spoken_answer_contract>').length, 2);
        for (const value of [ASK_SENTINEL, 'stated assumption', 'newest interviewer instruction', context.profileContext, context.modeName, context.notebookText]) {
            assert.ok(output.includes(value), value);
        }
    }
    assert.ok(full.includes(UNIVERSAL_WHAT_TO_ANSWER_PROMPT.trim()));
    assert.ok(full.includes(MODE_TECHNICAL_INTERVIEW_PROMPT.trim()));
    assert.ok(SHARED_CODING_RULES.trim().length > 0);
    assert.ok(!trimmed.includes(SHARED_CODING_RULES.trim()));
    assert.ok(!trimmed.includes('DETECT INTENT AND RESPOND:'));
    assert.ok(!trimmed.includes('<decision_hierarchy>'));
    assert.ok(buildAnswerInstructions({}, 'full').includes(HUMAN_SPOKEN_ANSWER_CONTRACT.trim()));
    assert.ok(trimmed.length < full.length);
    // The mode NAME is a user label: it must not select the Technical Interview prompt.
    assert.ok(!buildAnswerInstructions({ modeName: 'Technical Interview' }, 'full').includes(MODE_TECHNICAL_INTERVIEW_PROMPT.trim()));
});

test('the exhaustive factory constructs each known provider and rejects unknown ids', () => {
    for (const id of ['gemini-live', 'gemini']) assert.equal(createLiveBrain(id, { apiKey: 'fake' }).id, 'gemini-live');
    assert.equal(createLiveBrain('pipeline', {}).id, 'pipeline');
    for (const id of ['openai-realtime', 'elevenlabs-realtime', 'deepgram-voice-agent', 'deepgram-flux', 'amazon-sonic']) {
        assert.equal(createLiveBrain(id, { apiKey: 'fake' }).id, id);
    }
    assert.ok(buildDeepgramInstructions({ modeTemplate: 'technical-interview' }).length <= 25_000);
    assert.throws(() => createLiveBrain('future-brain', {}), { message: 'Unsupported live brain: future-brain' });
});

test('the fake records calls, emits scripted events and stops idempotently', async () => {
    const brain = new FakeLiveBrain();
    const events = [];
    const unsubscribe = brain.onEvent(event => events.push(event));
    const context = {
        sessionId: 'test',
        instructions: 'Test instructions',
        notebook: { topics: [], currentTopic: null, requirements: [], constraints: [], clarifications: [], decisions: [], answered: [], summary: '', updatedAt: 0 },
        recentTurns: [],
        signal: new AbortController().signal,
    };
    await brain.start(context);
    const samples = new Int16Array([1, -1]);
    brain.pushInterviewerAudio(samples, 16000);
    samples[0] = 0;
    brain.addCandidateText('A candidate turn', 10);
    brain.cancelResponse('interrupted');
    assert.deepEqual(brain.starts, [context]);
    assert.deepEqual(brain.audio, [{ pcm: new Int16Array([1, -1]), sampleRate: 16000 }]);
    assert.deepEqual(brain.candidateTurns, [{ text: 'A candidate turn', at: 10 }]);
    assert.deepEqual(brain.cancellations, ['interrupted']);

    const script = [
        { type: 'decision', decisionId: 'd1', action: 'ask', clarification: 'Which database?', at: 11 },
        { type: 'response_started', responseId: 'r1', at: 12 },
        { type: 'response_delta', responseId: 'r1', text: 'Answer' },
        { type: 'response_done', responseId: 'r1', status: 'completed' },
        { type: 'error', code: 'quota', fatal: true },
    ];
    for (const event of script) brain.emit(event);
    await brain.stop();
    await brain.stop();
    brain.emit(script[0]);
    assert.equal(brain.stopCalls, 1);
    assert.deepEqual(events, script);
    unsubscribe();
    await brain.start(context);
    brain.emit(script[0]);
    assert.deepEqual(events, script);
    await brain.stop();
    assert.equal(brain.stopCalls, 2);
});

test('D21 spoken interview prompt blocks are shared once across realtime, Flux and What to Answer', () => {
    const { SPOKEN_INTERVIEW_STYLE, SPOKEN_INTERVIEW_BACKGROUND, withSpokenInterviewRules } = require(`${dist}electron/llm/answerStyle.js`);
    const { LIVE_BRAIN_WRITER_INSTRUCTION } = require(`${dist}electron/IntelligenceEngine.js`);
    const { composeWtaSystemPrompt } = require(`${dist}electron/llm/wtaSystemPrompt.js`);
    const ctx = { modeTemplate: 'technical-interview', profileContext: 'Worked on order queues.' };
    const manualPrompt = withSpokenInterviewRules(composeWtaSystemPrompt(null, LIVE_BRAIN_WRITER_INSTRUCTION));
    const prompts = [
        ...['gemini-live', 'openai-realtime', 'elevenlabs-realtime', 'amazon-sonic', 'deepgram-voice-agent']
            .map(id => buildProviderInstructions(ctx, 'full', id)),
        buildProviderInstructions(ctx, 'full', 'deepgram-voice-agent', 'byo'),
        buildProviderInstructions(ctx, 'full', 'pipeline'),
        manualPrompt,
        withSpokenInterviewRules(composeWtaSystemPrompt(null, MODE_TECHNICAL_INTERVIEW_PROMPT)),
        withSpokenInterviewRules(composeWtaSystemPrompt(withSpokenInterviewRules('V3 system'), 'Legacy')),
    ];
    for (const prompt of prompts) {
        assert.equal(prompt.split(SPOKEN_INTERVIEW_STYLE).length, 2);
        assert.equal(prompt.split(SPOKEN_INTERVIEW_BACKGROUND).length, 2);
        assert.doesNotMatch(prompt, /Only claim experience supported by the candidate's résumé/);
    }
    assert.ok(!manualPrompt.includes(LIVE_ANSWER_SHAPES));
    assert.ok(manualPrompt.includes(SPOKEN_INTERVIEW_STYLE));
    assert.ok(manualPrompt.includes(SPOKEN_INTERVIEW_BACKGROUND));
    assert.equal(createHash('sha256').update(manualPrompt).digest('hex'), '8c19b0c9cbf3b2f27b866e9614a78fdfd9ce2ed0630e42d5c196fb8055363774');
});

test('live turn rules block meta talk, needless asks and fragment repeats on every route', () => {
    const writer = buildLiveBrainWriterSystemPrompt({ includeBackground: false });
    const realtime = ['gemini-live', 'openai-realtime', 'elevenlabs-realtime', 'deepgram-voice-agent', 'amazon-sonic', 'openrouter-audio']
        .map(id => buildProviderInstructions({}, 'full', id));
    for (const prompt of [writer, ...realtime]) {
        assert.match(prompt, /which topic to cover next/i);
        assert.match(prompt, /only repeats part of the question you just answered/);
        assert.match(prompt, /\[laugh\]/);
        assert.match(prompt, /keep exactly the same details and numbers/);
    }
});

test('voice, Indian English and story rules reach realtime, the writer and its closing', () => {
    const { LIVE_BRAIN_WRITER_BACKGROUND } = require(`${dist}electron/llm/liveBrainWriterPrompt.js`);
    const withBackground = buildLiveBrainWriterSystemPrompt({ includeBackground: true });
    const withoutBackground = buildLiveBrainWriterSystemPrompt({ includeBackground: false });
    assert.ok(withBackground.includes(LIVE_BRAIN_WRITER_BACKGROUND));
    assert.ok(!withoutBackground.includes(LIVE_BRAIN_WRITER_BACKGROUND));
    const realtime = buildProviderInstructions({}, 'full', 'gemini-live');
    for (const prompt of [withBackground, realtime]) {
        assert.match(prompt, /Small non-native phrasing is fine/);
        assert.match(prompt, /Do not say "I", "I'd" or "in my project" there/);
        assert.match(prompt, /one real past situation from your work/);
        assert.match(prompt, /answer all of them in order/);
        assert.match(prompt, /answer the whole combined question/);
    }
    assert.match(withBackground, /answer that directly: say the one question you would ask and the assumption/);
    assert.match(withBackground, /give the design again with that constraint/);
    assert.match(realtime, /Never say you don't have a number, a measured result or a story/);
});

test('managed Deepgram keeps the notebook and standing skills when a long profile does not fit', () => {
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        const prompt = buildProviderInstructions({
            profileContext: 'Candidate profile.\n' + 'Built a large CMS for travel brands.\n'.repeat(700),
            notebookText: 'Already said: 40,000 daily users; cache hit rate 92%.',
            standingSkills: 'Always mention testing.',
        }, 'full', 'deepgram-voice-agent', 'managed');
        assert.ok(prompt.length <= DEEPGRAM_MAX_MANAGED_PROMPT_CHARS);
        assert.match(prompt, /Interview notebook:[\s\S]*40,000 daily users/);
        assert.match(prompt, /<standing_skills>[\s\S]*Always mention testing\./);
        assert.match(prompt, /Candidate profile\./, 'the profile is trimmed, not dropped');
        // Other providers keep their order: profile before notebook.
        const gemini = buildProviderInstructions({ profileContext: 'PROFILE', notebookText: 'NOTEBOOK' }, 'full', 'gemini-live');
        assert.ok(gemini.indexOf('PROFILE') < gemini.indexOf('NOTEBOOK'));
    } finally {
        console.warn = originalWarn;
    }
});

test('realtime prompts carry one length rule, a consistent story opening, and voice-safe code handling', () => {
    // Length lives only in the shared style block; the shapes block no longer adds conflicting counts.
    assert.doesNotMatch(LIVE_ANSWER_SHAPES, /\d\s*[–-]\s*\d+\s+sentences/);
    assert.match(LIVE_ANSWER_SHAPES, /Open with your approach or direct answer in one line\. For a story about your experience, that first line sets the scene\./);
    const spoken = ['gemini-live', 'elevenlabs-realtime', 'deepgram-voice-agent', 'amazon-sonic'];
    const text = ['openai-realtime', 'openrouter-audio'];
    for (const id of spoken) {
        assert.match(buildProviderInstructions({}, 'full', id), /Never read code or symbols aloud/, id);
    }
    for (const id of text) {
        assert.doesNotMatch(buildProviderInstructions({}, 'full', id), /Never read code or symbols aloud/, id);
    }
    const eleven = buildProviderInstructions({}, 'full', 'elevenlabs-realtime');
    assert.match(eleven, /If offered a choice or told to decide, pick one and answer\./);
});

test('realtime prompts cap filler openers, require one committed choice, and size scenario answers', () => {
    for (const id of ['gemini-live', 'openai-realtime', 'amazon-sonic']) {
        const prompt = buildProviderInstructions({}, 'full', id);
        assert.match(prompt, /"basically" or "actually" at most once, never as the first word or to correct yourself/, id);
        assert.doesNotMatch(prompt, /like "basically", "actually"/, id);
        assert.match(prompt, /Commit to one choice/, id);
        assert.match(prompt, /"what would you do, check or test" scenario: 4–6 sentences/, id);
    }
});

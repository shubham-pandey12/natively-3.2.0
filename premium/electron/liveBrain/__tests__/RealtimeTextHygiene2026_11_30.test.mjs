// Live Gemini run (2026-11-29): "[relieved] Okay." was shown as an answer, and
// "Okay." was shown in reply to the interviewer's "No." and "Let's pause here."
// These tests pin the realtime text fixes for those cases.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { FakeClock } from '../../autoAnswer/__tests__/fakeClock.mjs';

const require = createRequire(import.meta.url);
const dist = '../../../../dist-electron/premium/electron/liveBrain/';
const { ResponseOrchestrator, isFillerOnly, isAcknowledgementOnly } = require(`${dist}ResponseOrchestrator.js`);
const { createResponseParser } = require(`${dist}responseParser.js`);
const { stripStageNotes } = require(`${dist}plainSpeech.js`);
const { FakeLiveBrain } = require(`${dist}__tests__/FakeLiveBrain.js`);

const parse = (...chunks) => {
    const parser = createResponseParser();
    const events = [...chunks.flatMap(chunk => parser.push(chunk)), ...parser.finish()];
    return {
        kind: events.find(event => event.type === 'kind')?.kind,
        text: events.filter(event => event.type === 'text').map(event => event.text).join(''),
    };
};

async function rig() {
    const brain = new FakeLiveBrain();
    const clock = new FakeClock();
    const calls = [];
    const orchestrator = new ResponseOrchestrator({
        clock,
        overlay: {
            showAsk: payload => calls.push(['ask', payload]),
            setOutdated: (...args) => calls.push(['outdated', ...args]),
            replaceAnswer: (...args) => calls.push(['replace', ...args]),
            setInterviewerSpeaking: (...args) => calls.push(['speaking', ...args]),
            showText: payload => calls.push(['text', payload]),
        },
    });
    const dispositions = [];
    brain.onEvent(event => {
        const disposition = orchestrator.handleEvent(event);
        if (event.type === 'response_done') dispositions.push(disposition);
    });
    await brain.start({
        sessionId: 'test', instructions: '', recentTurns: [], signal: new AbortController().signal,
        notebook: { topics: [], currentTopic: null, requirements: [], constraints: [], clarifications: [], decisions: [], answered: [], summary: '', updatedAt: 0 },
    });
    const respond = (id, ...chunks) => {
        brain.emit({ type: 'response_started', responseId: id, at: clock.now() });
        for (const text of chunks) brain.emit({ type: 'response_delta', responseId: id, text });
        brain.emit({ type: 'response_done', responseId: id, status: 'completed' });
    };
    return { calls, respond, dispositions };
}

test('stage notes: any short bracketed note is removed; code, links, citations and sentinels stay', () => {
    assert.equal(stripStageNotes('[relieved] Okay.'), 'Okay.');
    assert.equal(stripStageNotes('Sure. [excited tone] We used Kafka.'), 'Sure. We used Kafka.');
    assert.equal(stripStageNotes('Use arr[i] in the loop.'), 'Use arr[i] in the loop.');
    assert.equal(stripStageNotes('See [the docs](https://x.dev).'), 'See [the docs](https://x.dev).');
    assert.equal(stripStageNotes('Source [1] says so.'), 'Source [1] says so.');
    assert.equal(stripStageNotes('[[NO_ACTION]]'), '[[NO_ACTION]]');
    assert.equal(stripStageNotes('Run `ls [opts]` first.'), 'Run `ls [opts]` first.');
    assert.equal(stripStageNotes('So the answer [reli', true), 'So the answer ');
    assert.equal(stripStageNotes('So the answer [reli', false), 'So the answer [reli');
});

test('parser: a leading stage note does not hide No action or Ask', () => {
    assert.equal(parse('[sighs] No action.').kind, 'wait');
    assert.deepEqual(parse('[laugh] Ask: Which region?'), { kind: 'ask', text: 'Which region?' });
    assert.deepEqual(parse('[sig', 'hs] Ask: Which', ' region?'), { kind: 'ask', text: 'Which region?' });
    assert.equal(parse('[relieved] We used Redis.').kind, 'answer');
});

test('parser: a spoken Ask that lost its colon is still a clarification; real answers are not', () => {
    assert.deepEqual(parse('Ask, which database are you using?'), { kind: 'ask', text: 'which database are you using?' });
    assert.deepEqual(parse('Ask. Which database?'), { kind: 'ask', text: 'Which database?' });
    assert.deepEqual(parse('Ask — which database?'), { kind: 'ask', text: 'which database?' });
    assert.equal(parse('Asking good questions early helps.').kind, 'answer');
    assert.equal(parse('Ask questions before you design.').kind, 'answer');
});

test('filler: "No." and pause phrases are filler; "No, use Java." is not', () => {
    for (const text of ['No.', 'Nope.', "Let's pause here.", 'Let us stop there.', 'One moment.', 'Give me a second.', 'Okay. No.']) {
        assert.equal(isFillerOnly(text), true, text);
    }
    for (const text of ['No, use Java.', 'Hold on, what about caching?', 'No index on that column?']) {
        assert.equal(isFillerOnly(text), false, text);
    }
});

test('acknowledgement-only answers are recognised; yes, no and real answers are not', () => {
    for (const text of ['Okay.', 'Sure, got it.', 'Alright. Thanks!', 'Sounds good.']) assert.equal(isAcknowledgementOnly(text), true, text);
    for (const text of ['Yes.', 'No.', 'Okay, so the main idea is caching.', 'Sure, I used Kafka there.']) assert.equal(isAcknowledgementOnly(text), false, text);
});

test('realtime: an answer that is only "Okay." is never shown or recorded', async () => {
    const h = await rig();
    h.respond('r1', 'Okay.');
    assert.equal(h.calls.filter(call => call[0] === 'text').length, 0);
    assert.deepEqual(h.dispositions, [{ kind: 'suppressed' }]);
    h.respond('r2', '[relieved] ', 'Okay.');
    assert.equal(h.calls.filter(call => call[0] === 'text').length, 0);
});

test('realtime: "Okay, so…" is held only until real content arrives, then shown in full', async () => {
    const h = await rig();
    h.respond('r1', 'Okay.', ' So the main idea is a cache in front of Postgres.');
    const texts = h.calls.filter(call => call[0] === 'text').map(call => call[1].text);
    assert.ok(texts.length > 0);
    assert.equal(texts.at(-1), 'Okay. So the main idea is a cache in front of Postgres.');
    assert.ok(texts.every(text => text !== 'Okay.'));
});

test('realtime: a stage note never reaches the screen, even with the optional cleanup off', async () => {
    const h = await rig();
    h.respond('r1', '[relieved] Yes, I used ', 'Kafka for the order events.');
    const texts = h.calls.filter(call => call[0] === 'text').map(call => call[1].text);
    assert.ok(texts.length > 0);
    assert.ok(texts.every(text => !text.includes('[')), texts.join(' | '));
    assert.equal(texts.at(-1), 'Yes, I used Kafka for the order events.');
});

test('realtime: "[sighs] No action." shows nothing and "[laugh] Ask: …" shows a clarification', async () => {
    const h = await rig();
    h.respond('r1', '[sighs] No action.');
    assert.equal(h.calls.filter(call => call[0] === 'text').length, 0);
    h.respond('r2', '[laugh] Ask: Which region?');
    assert.equal(h.calls.filter(call => call[0] === 'text').length, 0);
    const asks = h.calls.filter(call => call[0] === 'ask');
    assert.equal(asks.at(-1)[1].clarification, 'Which region?');
});

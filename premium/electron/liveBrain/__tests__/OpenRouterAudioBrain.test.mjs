import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { OpenRouterAudioBrain, testOpenRouterAudio } = require('../../../../dist-electron/premium/electron/liveBrain/brains/OpenRouterAudioBrain.js');
const key = 'sk-or-v1-not-a-real-test-key';
const model = 'qwen/qwen3.8-omni-flash';

function completion(...parts) {
    const events = parts.map(content => ({ choices: [{ delta: { content }, finish_reason: null }] }));
    events.push({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
}

const keyOk = () => Response.json({ data: { limit_remaining: null } });

async function start(t, fetch, keyCheck = keyOk) {
    t.mock.method(globalThis, 'fetch', async (url, init) => String(url).endsWith('/api/v1/key') ? keyCheck(init) : fetch(url, init));
    const brain = new OpenRouterAudioBrain({ apiKey: key, model });
    t.after(() => brain.stop());
    const events = [];
    brain.onEvent(event => events.push(event));
    await brain.start({
        sessionId: 'mock', responseNamespace: 'lease', instructions: 'Use the interview context.',
        signal: new AbortController().signal,
    });
    const waitFor = type => new Promise(resolve => {
        const unsubscribe = brain.onEvent(event => {
            if (event.type !== type) return;
            unsubscribe();
            resolve(event);
        });
    });
    return { brain, events, waitFor };
}

test('OpenRouter sends interviewer PCM as WAV and separates the split transcript from streamed reply text', { timeout: 5_000 }, async t => {
    const requests = [];
    const { brain, events, waitFor } = await start(t, async (url, init) => {
        requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
        return requests.length === 1
            ? completion('Trans', 'cript: How would you', ' monitor it?\r\nI would', ' track errors.')
            : completion('Transcript: Okay.\nNo action.');
    });
    brain.pushInterviewerAudio(new Int16Array(3_200), 16_000);
    assert.equal(requests.length, 0);
    brain.addCandidateText('The service uses a queue.');
    brain.addHistoryContext('Earlier answer mentioned queue depth.');
    const response = waitFor('response_done');
    brain.pushInterviewerAudio(new Int16Array(4_800).fill(600), 16_000);
    assert.equal(requests.length, 0, 'waits for end of speech');
    const done = await response;
    assert.equal(done.status, 'completed');
    const request = requests[0];
    assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(request.headers.get('authorization'), `Bearer ${key}`);
    assert.equal(request.body.model, model);
    assert.equal(request.body.stream, true);
    const audio = request.body.messages.at(-1).content[0];
    assert.equal(audio.type, 'input_audio');
    assert.equal(audio.input_audio.format, 'wav');
    const wav = Buffer.from(audio.input_audio.data, 'base64');
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16_000);
    assert.equal(wav.readUInt32LE(40), 9_600);
    assert.equal(wav.readInt16LE(44), 600);
    assert.equal(events.find(event => event.type === 'interviewer_transcript').text, 'How would you monitor it?');
    assert.equal(events.filter(event => event.type === 'response_delta').map(event => event.text).join(''), 'I would track errors.');

    const next = waitFor('response_done');
    brain.pushInterviewerAudio(new Int16Array(4_800).fill(600), 16_000);
    await next;
    const history = requests[1].body.messages.slice(1, -1);
    assert.deepEqual(history.map(message => message.content), [
        'Candidate said: The service uses a queue.',
        'Earlier interview context: Earlier answer mentioned queue depth.',
        'Interviewer said: How would you monitor it?',
        'I would track errors.',
    ]);
});

test('OpenRouter aborts an in-flight turn on interruption and reports auth errors for the replacement', { timeout: 5_000 }, async t => {
    let requestSignal;
    let requestCount = 0;
    let firstRequest;
    const requested = new Promise(resolve => { firstRequest = resolve; });
    const { brain, events, waitFor } = await start(t, async (_url, init) => {
        if (++requestCount > 1) return new Response('{}', { status: 401 });
        requestSignal = init.signal;
        firstRequest();
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
    });
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    await requested;
    assert.equal(requestSignal.aborted, false);
    const failed = waitFor('error');
    brain.pushInterviewerAudio(new Int16Array(11_200).fill(600), 16_000); // 0.7 s: a real interruption
    assert.equal(requestSignal.aborted, true);
    assert.deepEqual(await failed, { type: 'error', code: 'auth', fatal: true });
    assert.equal(events.some(event => event.type === 'response_delta'), false);
});

test('OpenRouter Test Connection verifies a text reply to audio and reports insufficient credits', async t => {
    let status = 200;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.model, model);
        assert.equal(body.messages.at(-1).content[0].type, 'input_audio');
        return status === 200 ? completion('OK') : new Response('{}', { status });
    });
    assert.equal((await testOpenRouterAudio({ apiKey: key, model })).success, true);
    status = 402;
    assert.equal((await testOpenRouterAudio({ apiKey: key, model })).error, 'quota');
});

test('OpenRouter checks the key before ready and fails over on a bad key or empty balance', async t => {
    for (const [keyCheck, code] of [
        [() => new Response('{}', { status: 401 }), 'auth'],
        [() => Response.json({ data: { limit_remaining: 0 } }), 'quota'],
    ]) {
        const { events } = await start(t, async () => assert.fail('no turn request'), keyCheck);
        assert.equal(events.some(event => event.type === 'status'), false);
        assert.deepEqual(events.at(-1), { type: 'error', code, fatal: true });
    }
    const unreachable = await start(t, async () => assert.fail('no turn request'), async () => { throw new TypeError('offline'); });
    assert.deepEqual(unreachable.events, [{ type: 'status', status: 'ready' }], 'an unreachable check does not block the meeting');
});

test('OpenRouter retries one format slip before any answer text, then fails on the second', { timeout: 5_000 }, async t => {
    let calls = 0;
    const { brain, events, waitFor } = await start(t, async () => {
        calls++;
        return calls === 1 || calls >= 3 ? completion('Sure! Here is my answer.\nIt works.') : completion('Transcript: Why?\nBecause.');
    });
    const done = waitFor('response_done');
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    assert.equal((await done).status, 'completed');
    assert.equal(calls, 2);
    assert.equal(events.filter(event => event.type === 'response_delta').map(event => event.text).join(''), 'Because.');
    const failed = waitFor('error');
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    assert.deepEqual(await failed, { type: 'error', code: 'protocol', fatal: true });
    assert.equal(calls, 4, 'one retry per turn');
});

test('OpenRouter keeps an in-flight answer through a short backchannel', { timeout: 5_000 }, async t => {
    let requestSignal;
    let requested;
    const firstRequest = new Promise(resolve => { requested = resolve; });
    const { brain } = await start(t, async (_url, init) => {
        requestSignal = init.signal;
        requested();
        return new Promise(() => {});
    });
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    await firstRequest;
    brain.pushInterviewerAudio(new Int16Array(4_800).fill(600), 16_000); // 0.3 s "mm-hmm"
    assert.equal(requestSignal.aborted, false);
    brain.pushInterviewerAudio(new Int16Array(6_400).fill(600), 16_000); // keeps talking past 0.6 s
    assert.equal(requestSignal.aborted, true);
});

test('OpenRouter records the interviewer transcript once when a turn is retried', { timeout: 5_000 }, async t => {
    let calls = 0;
    const { brain, events, waitFor } = await start(t, async () => {
        calls++;
        if (calls === 1) {
            // Transcript arrives, then the stream ends without finishing.
            return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Transcript: How do you scale it?' + String.fromCharCode(10) }, finish_reason: null }] }) + String.fromCharCode(10, 10) + 'data: [DONE]' + String.fromCharCode(10, 10));
        }
        return completion('Transcript: How would you scale it?' + String.fromCharCode(10) + 'Shard it.');
    });
    const done = waitFor('response_done');
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    assert.equal((await done).status, 'completed');
    assert.equal(calls, 2);
    assert.deepEqual(events.filter(event => event.type === 'interviewer_transcript').map(event => event.text), ['How do you scale it?']);
});

// Realtime review group 2 (2026-11-30): a fixed 25 s cap cut off long answers
// and left the started answer without an end.
function sse(event) { return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`); }
const chunk = content => sse({ choices: [{ delta: { content }, finish_reason: null }] });

test('OpenRouter keeps streaming an answer past 25 s while chunks keep arriving', { timeout: 5_000 }, async t => {
    let controller;
    let requested;
    const firstRequest = new Promise(resolve => { requested = resolve; });
    const { brain, events, waitFor } = await start(t, async () => {
        requested();
        return new Response(new ReadableStream({ start(c) { controller = c; } }));
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    t.mock.timers.tick(900); // end of speech
    await firstRequest;
    const finished = waitFor('response_done');
    const settle = () => new Promise(resolve => setImmediate(resolve));
    controller.enqueue(chunk('Transcript: Walk me through it.\nFirst part.'));
    await settle(); await settle();
    for (let i = 0; i < 4; i++) { // 4 x 10 s = 40 s of streaming
        t.mock.timers.tick(10_000);
        controller.enqueue(chunk(` Part ${i}.`));
        await settle(); await settle();
    }
    controller.enqueue(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    controller.close();
    const done = await finished;
    assert.equal(done.status, 'completed');
    assert.equal(events.some(event => event.type === 'error'), false);
    assert.match(done.finalText, /Part 3\./);
});

test('OpenRouter ends an answer that already started when the stream fails', { timeout: 5_000 }, async t => {
    let controller;
    let requested;
    const firstRequest = new Promise(resolve => { requested = resolve; });
    const { brain, events, waitFor } = await start(t, async () => {
        requested();
        return new Response(new ReadableStream({ start(c) { controller = c; } }));
    });
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
    await firstRequest;
    const finished = waitFor('response_done');
    controller.enqueue(chunk('Transcript: Design a cache.\nI would start with'));
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.error(new Error('socket hang up'));
    const done = await finished;
    assert.equal(done.status, 'failed');
    assert.equal(done.finalText, 'I would start with');
    assert.ok(events.findIndex(event => event.type === 'response_done') < events.findIndex(event => event.type === 'error'));
});

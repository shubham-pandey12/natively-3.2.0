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

async function start(t, fetch) {
    t.mock.method(globalThis, 'fetch', fetch);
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
    brain.pushInterviewerAudio(new Int16Array(3_200).fill(600), 16_000);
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

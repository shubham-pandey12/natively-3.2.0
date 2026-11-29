import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { plainLiveSpeech } = require('../../../../dist-electron/premium/electron/liveBrain/plainSpeech.js');

test('strips announced thinking at the start of a sentence', () => {
    assert.equal(plainLiveSpeech('Thinking out loud, five seconds sounds slow.'), 'Five seconds sounds slow.');
    assert.equal(plainLiveSpeech('Briefly thinking, I would check the tenant first.'), 'I would check the tenant first.');
    assert.equal(plainLiveSpeech('So let me think, the cache is the issue.'), 'The cache is the issue.');
    assert.equal(plainLiveSpeech('I like thinking out loud with my team.'), 'I like thinking out loud with my team.');
});

test('swaps dramatic words for plain ones and keeps capitalisation', () => {
    assert.equal(plainLiveSpeech('Response times were skyrocketing, so I dove into the logs.'), 'Response times were going up a lot, so I looked into the logs.');
    assert.equal(plainLiveSpeech('It cut latency dramatically.'), 'It cut latency a lot.');
    assert.equal(plainLiveSpeech('Leveraging Redis, we ensured it was crucial.'), 'Using Redis, we made sure it was important.');
});

test('leaves code, control messages and empty text alone', () => {
    assert.equal(plainLiveSpeech('Call `ensure()` then I ensure it works.'), 'Call `ensure()` then I make sure it works.');
    assert.equal(plainLiveSpeech('Ask: Should I leverage caching?'), 'Ask: Should I leverage caching?');
    assert.equal(plainLiveSpeech('No action.'), 'No action.');
    assert.equal(plainLiveSpeech(''), '');
});

test('removes sound notes and talk about being interrupted', () => {
    assert.equal(plainLiveSpeech('[laugh] You interrupted me. Let me finish. Horizontal scaling adds machines.'), 'Horizontal scaling adds machines.');
    assert.equal(plainLiveSpeech('[laugh] Oh, sorry. I was waiting for you to tell me which topic. Too many indexes slow writes.'), 'Too many indexes slow writes.');
    assert.equal(plainLiveSpeech('It worked (laughs) in the end.'), 'It worked in the end.');
    assert.equal(plainLiveSpeech('I would let the team finish the migration first.'), 'I would let the team finish the migration first.');
});

test('turns typographic quotes and polished connectors into plain speech', () => {
    assert.equal(plainLiveSpeech('I\u2019d use UDP. Therefore, it\u2019s \u201Cfast\u201D.'), "I'd use UDP. So, it's \"fast\".");
    assert.equal(plainLiveSpeech('In order to scale, we added numerous nodes.'), 'To scale, we added many nodes.');
    assert.equal(plainLiveSpeech('Use `it\u2019s` in code.'), 'Use `it\u2019s` in code.');
});

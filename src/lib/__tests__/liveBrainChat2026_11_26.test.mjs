import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepsPartialOnDiscard, replaceLiveBrainAnswer, placeLiveBrainQuestion } from '../liveBrainChat.mjs';

test('a new question bubble is appended, then updated in place while it streams', () => {
  let rows = placeLiveBrainQuestion([], { questionId: 'q1', text: 'How would', done: false });
  assert.deepEqual(rows, [{ id: 'live-brain-q-q1', role: 'interviewer', text: 'How would', isStreaming: true }]);
  rows = placeLiveBrainQuestion(rows, { questionId: 'q1', text: 'How would you design a cache?', done: true });
  assert.deepEqual(rows, [{ id: 'live-brain-q-q1', role: 'interviewer', text: 'How would you design a cache?', isStreaming: false }]);
  assert.equal(placeLiveBrainQuestion(rows, { questionId: 'q1', text: 'How would you design a cache?', done: true }), rows);
});

test('a late question is moved directly above its answer', () => {
  const rows = [
    { id: 'older', role: 'system', text: 'Earlier answer' },
    { id: 'live-brain-text--3', role: 'system', text: 'I would shard by user.' },
  ];
  const next = placeLiveBrainQuestion(rows, { questionId: 'q2', text: 'How do you scale writes?', done: true, generationId: -3 });
  assert.deepEqual(next.map((row) => row.id), ['older', 'live-brain-q-q2', 'live-brain-text--3']);
});

test('a question already above its answer stays where it is', () => {
  const rows = [
    { id: 'live-brain-q-q1', role: 'interviewer', text: 'Q', isStreaming: false },
    { id: 'live-brain-text--1', role: 'system', text: 'A' },
  ];
  const next = placeLiveBrainQuestion(rows, { questionId: 'q1', text: 'Q', done: true, generationId: -1 });
  assert.deepEqual(next.map((row) => row.id), ['live-brain-q-q1', 'live-brain-text--1']);
});

test('a linked question is placed immediately above its answer across unrelated rows', () => {
  const rows = [
    { id: 'live-brain-q-sql', role: 'interviewer', text: 'SQL question' },
    { id: 'other', role: 'system', text: 'Unrelated turn' },
    { id: 'live-brain-text--7', role: 'system', text: 'SQL answer' },
  ];
  const next = placeLiveBrainQuestion(rows, { questionId: 'sql', text: 'SQL question', done: true, generationId: -7 });
  assert.deepEqual(next.map(row => row.id), ['other', 'live-brain-q-sql', 'live-brain-text--7']);
});

test('a late Flux question is placed above the existing answer writer row', () => {
  const rows = [
    { id: 'older', role: 'system', text: 'Earlier answer' },
    { id: 'answer-writer-row', role: 'system', text: 'Use shards.', whatToAnswerGeneration: 42 },
  ];
  const next = placeLiveBrainQuestion(rows, { questionId: 'q2', text: 'How do you scale writes?', done: true, generationId: 42 });
  assert.deepEqual(next.map((row) => row.id), ['older', 'live-brain-q-q2', 'answer-writer-row']);
});

test('a Flux partial revised to filler is removed without removing adjacent answers', () => {
    const answer = { id: 'live-brain-text-1', role: 'assistant', text: 'An answer.' };
    const rows = placeLiveBrainQuestion([answer], { questionId: 'q1', text: 'A partial', done: false });
    assert.deepEqual(placeLiveBrainQuestion(rows, { questionId: 'q1', text: '', done: true, discard: true }), [answer]);
});

test('D21 rebinds the existing answer ID and places the merged question above it', () => {
    const rows = [
      { id: 'live-brain-q-q1', role: 'interviewer', text: 'Design a store.' },
      { id: 'live-brain-text--1', role: 'system', text: 'Partial', whatToAnswerGeneration: -1 },
    ];
    const replacement = replaceLiveBrainAnswer(rows, -2, { previousGenerationId: -1 });
    const merged = placeLiveBrainQuestion(replacement, { questionId: 'q1', generationId: -2, text: 'Design a store. Use MongoDB.', done: true });
    assert.deepEqual(merged.map(row => row.id), rows.map(row => row.id));
    assert.equal(merged[0].text, 'Design a store. Use MongoDB.');
    assert.equal(merged[1].text, '');
    assert.equal(merged[1].whatToAnswerGeneration, -2);
});

test('D21 a withdrawn preview restores the old row under a fresh generation', () => {
    const rows = [{ id: 'stable', role: 'system', text: 'Original', whatToAnswerGeneration: -1 }];
    const preview = replaceLiveBrainAnswer(rows, -2, { previousGenerationId: -1 });
    const restored = replaceLiveBrainAnswer(preview, -3, { previousGenerationId: -2, restore: true });
    assert.equal(restored[0].id, 'stable');
    assert.equal(restored[0].text, 'Original');
    assert.equal(restored[0].whatToAnswerGeneration, -3);
});

test('a writer cut off by the interviewer keeps its partial row like a correction', () => {
  // D21: the replacement answer reuses that row; a turn with no answer leaves it visible.
  assert.equal(keepsPartialOnDiscard('answer_corrected'), true);
  assert.equal(keepsPartialOnDiscard('interviewer_interrupted'), true);
  for (const reason of ['superseded', 'no_answer', 'dispatch_timeout', 'user_barge_in', undefined]) {
    assert.equal(keepsPartialOnDiscard(reason), false, String(reason));
  }
});

test('the renderer keeps the partial on an interviewer interruption discard', async () => {
  const { readFileSync } = await import('node:fs');
  const ui = readFileSync(new URL('../../components/NativelyInterface.tsx', import.meta.url), 'utf8');
  assert.match(ui, /if \(keepsPartialOnDiscard\(data\.reason\) && data\.generationId !== undefined\)/);
  assert.doesNotMatch(ui, /if \(data\.reason === 'answer_corrected' && data\.generationId !== undefined\)/);
});

test('settle: a blanked replacement row is removed when the answer landed in another row', async () => {
  const { settleLiveBrainAnswerRows } = await import('../liveBrainChat.mjs');
  const rows = [
    { id: 'q', role: 'interviewer', text: 'Is HTTP stateless? TCP or UDP?' },
    { id: 'old', role: 'system', text: '', isStreaming: true, whatToAnswerGeneration: 16 },
    { id: 'new', role: 'system', text: 'UDP, because low delay matters more.', whatToAnswerGeneration: 16 },
  ];
  assert.deepEqual(settleLiveBrainAnswerRows(rows, 16, 'UDP, because low delay matters more.', null).map(r => r.id), ['q', 'new']);
});

test('settle: a blanked row is filled with the final text when nothing else shows it', async () => {
  const { settleLiveBrainAnswerRows } = await import('../liveBrainChat.mjs');
  const rows = [{ id: 'old', role: 'system', text: '', isStreaming: true, whatToAnswerGeneration: 16 }];
  assert.deepEqual(settleLiveBrainAnswerRows(rows, 16, 'HTTP is stateless.', null),
    [{ id: 'old', role: 'system', text: 'HTTP is stateless.', isStreaming: false, whatToAnswerGeneration: 16 }]);
});

test('settle: the row still streaming, asks, other generations and no-ops are untouched', async () => {
  const { settleLiveBrainAnswerRows } = await import('../liveBrainChat.mjs');
  const typing = [{ id: 'typing', role: 'system', text: '', isStreaming: true, whatToAnswerGeneration: 16 }];
  assert.equal(settleLiveBrainAnswerRows(typing, 16, 'Answer', 'typing'), typing);
  const ask = [{ id: 'ask', role: 'system', kind: 'ask', text: '', whatToAnswerGeneration: 16 }];
  assert.equal(settleLiveBrainAnswerRows(ask, 16, 'Answer', null), ask);
  const other = [{ id: 'x', role: 'system', text: '', whatToAnswerGeneration: 15 }];
  assert.equal(settleLiveBrainAnswerRows(other, 16, 'Answer', null), other);
  const full = [{ id: 'y', role: 'system', text: 'Done', whatToAnswerGeneration: 16 }];
  assert.equal(settleLiveBrainAnswerRows(full, 16, 'Done', null), full);
});

test('settle: an empty final drops blank rows; a real final keeps exactly one row', async () => {
  const { settleLiveBrainAnswerRows } = await import('../liveBrainChat.mjs');
  const rows = [{ id: 'old', role: 'system', text: '  ', whatToAnswerGeneration: 16 }, { id: 'old2', role: 'system', text: '', whatToAnswerGeneration: 16 }];
  assert.deepEqual(settleLiveBrainAnswerRows(rows, 16, '', null), []);
  const filled = settleLiveBrainAnswerRows(rows, 16, 'Text', null);
  assert.deepEqual(filled.map(r => [r.id, r.text]), [['old2', 'Text']]);
});

test('visible: the interrupted-replacement case that showed nothing now shows the final answer', async () => {
  const { ensureLiveBrainAnswerVisible, replaceLiveBrainAnswer } = await import('../liveBrainChat.mjs');
  // Live test 2026-11-29: answer 8 was cut off, answer 9 replaced it and finished with no visible row.
  let rows = [
    { id: 'q', role: 'interviewer', text: 'If that CMS got ten times the traffic… Let\'s do a quick design exercise.' },
    { id: 'a8', role: 'system', text: 'I think the deal', whatToAnswerGeneration: 8 },
  ];
  rows = replaceLiveBrainAnswer(rows, 9, { previousGenerationId: 8, writer: true });
  assert.equal(rows[1].text, '');
  const final = 'I would separate creating a link from opening it.';
  const { messages, action } = ensureLiveBrainAnswerVisible(rows, 9, final, null);
  assert.equal(action, 'filled');
  assert.deepEqual(messages.map(r => [r.id, r.text, r.isStreaming ?? false]), [['q', rows[0].text, false], ['a8', final, false]]);
});

test('visible: no row at all for the generation gets the answer appended as its own row', async () => {
  const { ensureLiveBrainAnswerVisible } = await import('../liveBrainChat.mjs');
  const rows = [{ id: 'q', role: 'interviewer', text: 'Design a URL shortener.' }];
  const { messages, action } = ensureLiveBrainAnswerVisible(rows, 9, 'Two paths, create and redirect.', null);
  assert.equal(action, 'inserted');
  assert.deepEqual(messages.at(-1), { id: 'live-brain-final-9', role: 'system', intent: 'what_to_answer',
    text: 'Two paths, create and redirect.', isStreaming: false, whatToAnswerGeneration: 9 });
});

test('visible: a shown answer, an empty final, an ask and a row the stream still owns are left alone', async () => {
  const { ensureLiveBrainAnswerVisible } = await import('../liveBrainChat.mjs');
  const shown = [{ id: 'a', role: 'system', text: 'Done', whatToAnswerGeneration: 9 }];
  assert.deepEqual(ensureLiveBrainAnswerVisible(shown, 9, 'Done', null), { messages: shown, action: 'none' });
  const blank = [{ id: 'a', role: 'system', text: '', whatToAnswerGeneration: 9 }];
  assert.deepEqual(ensureLiveBrainAnswerVisible(blank, 9, '   ', null), { messages: blank, action: 'none' });
  assert.deepEqual(ensureLiveBrainAnswerVisible(blank, 9, 'Text', 'a'), { messages: blank, action: 'streaming' });
  const ask = [{ id: 'k', role: 'system', kind: 'ask', text: '', whatToAnswerGeneration: 9 }];
  const out = ensureLiveBrainAnswerVisible(ask, 9, 'Text', null);
  assert.equal(out.action, 'inserted');
  assert.equal(out.messages[0], ask[0]);
});

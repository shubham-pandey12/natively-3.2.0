// src/lib/liveBrainChat.mjs
//
// D14 (2026-11-26): Live Brain shows the overlay as a chat. The interviewer's
// words stream into an interviewer row, and the answer appears directly below
// it. Pure; no DOM, no platform branches.

/** Row id of a Live Brain answer (matches NativelyInterface). */
export const liveBrainAnswerRowId = (generationId) => `live-brain-text-${generationId}`;
/** Row id of a Live Brain interviewer bubble. */
export const liveBrainQuestionRowId = (questionId) => `live-brain-q-${questionId}`;

/**
 * D21: a discard that keeps the streamed partial on screen, sealed, instead of
 * deleting the row. A correction and a Live Brain writer cut off by the
 * interviewer both keep it, so the replacement answer can reuse that row, and a
 * turn that needs no answer leaves the partial visible rather than nothing.
 */
export const keepsPartialOnDiscard = (reason) =>
  reason === 'answer_corrected' || reason === 'interviewer_interrupted' || reason === 'live_brain_disconnected';

/**
 * Adds or updates the interviewer row for `question`. When the question is
 * linked to an answer that is already on screen (a transcript that arrived
 * after its answer started), the row is moved directly above that answer.
 * Returns `messages` itself when nothing changes.
 */
export function placeLiveBrainQuestion(messages, question) {
  const id = liveBrainQuestionRowId(question.questionId);
  if (question.discard) return messages.filter((message) => message.id !== id);
  const patch = { text: question.text, isStreaming: !question.done };
  const index = messages.findIndex((message) => message.id === id);
  let next;
  if (index >= 0) {
    const existing = messages[index];
    next = existing.text === patch.text && Boolean(existing.isStreaming) === patch.isStreaming
      ? messages
      : messages.map((message, i) => (i === index ? { ...message, ...patch } : message));
  } else {
    next = [...messages, { id, role: 'interviewer', ...patch }];
  }
  if (question.generationId === undefined) return next;
  const answerIndex = next.findIndex((message) => message.id === liveBrainAnswerRowId(question.generationId)
    || message.whatToAnswerGeneration === question.generationId);
  const rowIndex = next.findIndex((message) => message.id === id);
  if (answerIndex < 0 || rowIndex === answerIndex - 1) return next;
  const row = next[rowIndex];
  const without = next.filter((_, i) => i !== rowIndex);
  const insertAt = rowIndex < answerIndex ? answerIndex - 1 : answerIndex;
  return [...without.slice(0, insertAt), row, ...without.slice(insertAt)];
}

/** Rebind the display slot. The generation still identifies each independent stream. */
export function replaceLiveBrainAnswer(messages, generationId, replacement) {
  const { previousGenerationId, previousAskId, askId, writer, pipelineQuestion, restore } = replacement;
  const old = messages.find(message => message.whatToAnswerGeneration === previousGenerationId
    || (previousAskId && (message.liveBrainAskId === previousAskId || message.id === `live-brain-ask-${previousAskId}`)));
  if (!old) return messages;
  const previousQuestionId = `interviewer-answer-${previousGenerationId}`;
  const nextQuestionId = `interviewer-answer-${generationId}`;
  const oldQuestion = messages.find(message => message.id === previousQuestionId);
  return messages.flatMap(message => {
    if (pipelineQuestion && oldQuestion && message.id === nextQuestionId) return [];
    if (pipelineQuestion && message === oldQuestion) {
      return [{ ...message, text: `${message.text} ${pipelineQuestion}`, answerPending: false }];
    }
    if (message !== old) return [message];
    if (restore) {
      const backup = message.liveBrainReplacementBackup;
      return backup ? [{ ...backup, whatToAnswerGeneration: generationId }] : [message];
    }
    return [{
      ...message, text: '', isStreaming: true, whatToAnswerGeneration: generationId,
      kind: askId ? 'ask' : undefined, liveBrainAskId: askId, liveBrainText: !writer,
      updated: true, outdated: false, interviewerSpeaking: false, failure: undefined,
      liveBrainReplacementBackup: writer ? undefined : { ...message, liveBrainReplacementBackup: undefined },
    }];
  });
}

/**
 * A writer replacement blanks the interrupted answer row and rebinds it to the
 * new generation. If the replacement's text then lands in a different row
 * (its tokens can arrive before the replacement message), or arrives only as a
 * final payload, the blanked row stayed empty and "Answer ready" showed with no
 * answer (live test 2026-11-29). Once the final answer of `generationId` is
 * known, an empty row of that generation is removed when another row already
 * shows the answer, or filled with the final text otherwise. The row still
 * being streamed (`activeStreamId`) is never touched; its stream owns it.
 * Returns `messages` itself when nothing changes.
 */
/**
 * Safety net run after a Live Brain answer has finished streaming. A writer
 * replacement whose interrupted answer was cut off just after it started could
 * finish with its text stored and "Answer ready" shown, but no visible row
 * (live test 2026-11-29: a 984-character design answer never appeared). Once
 * the stream no longer owns any row of `generationId`:
 *  - a row of that generation with text: nothing to do ('none');
 *  - a blank row of that generation: it gets the final text ('filled');
 *  - no row at all: the answer is appended as its own row ('inserted').
 * While `activeStreamId` is one of that generation's rows the stream still
 * owns it, so the caller retries later ('streaming'). Asks are never touched.
 */
export function ensureLiveBrainAnswerVisible(messages, generationId, finalText, activeStreamId) {
  const text = typeof finalText === 'string' ? finalText.trim() : '';
  if (!text) return { messages, action: 'none' };
  const rows = messages.filter((message) => message.whatToAnswerGeneration === generationId && message.kind !== 'ask');
  if (rows.some((message) => typeof message.text === 'string' && message.text.trim())) return { messages, action: 'none' };
  if (activeStreamId && rows.some((message) => message.id === activeStreamId)) return { messages, action: 'streaming' };
  const blank = rows[rows.length - 1];
  if (blank) {
    return {
      messages: messages.map((message) => message === blank ? { ...message, text: finalText, isStreaming: false } : message),
      action: 'filled',
    };
  }
  return {
    messages: [...messages, {
      id: `live-brain-final-${generationId}`, role: 'system', intent: 'what_to_answer',
      text: finalText, isStreaming: false, whatToAnswerGeneration: generationId,
    }],
    action: 'inserted',
  };
}

export function settleLiveBrainAnswerRows(messages, generationId, finalText, activeStreamId) {
  const text = typeof finalText === 'string' ? finalText.trim() : '';
  const isEmptyRow = (message) => message.whatToAnswerGeneration === generationId
    && message.id !== activeStreamId
    && message.kind !== 'ask'
    && !(typeof message.text === 'string' && message.text.trim());
  const empty = messages.filter(isEmptyRow);
  if (!empty.length) return messages;
  const shown = messages.some((message) => message.whatToAnswerGeneration === generationId
    && !isEmptyRow(message));
  if (shown || !text) {
    // Nothing to put in an empty row: drop it rather than leave a blank answer.
    return messages.filter((message) => !isEmptyRow(message));
  }
  const keep = empty[empty.length - 1];
  return messages.flatMap((message) => {
    if (!isEmptyRow(message)) return [message];
    if (message !== keep) return [];
    return [{ ...message, text: finalText, isStreaming: false }];
  });
}

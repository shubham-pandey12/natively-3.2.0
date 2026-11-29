# Phase 10 — Shared Interview Context: Second-Round Audit Report

**Role:** Independent second-round reviewer for "Phase 10 — Shared interview context" (`feat/live-brain`).  
**Scope:** Commits `9a5bea58d`, `e608ada63`, `14de03e03`, `06db4cb32`, and subsequent commits through `HEAD` (`868638b96` / `1bb463ce3`) on top of `449093e6b`.  
**Operating System:** Windows (`win32`). Working tree was clean prior to writing this uncommitted report.  
**Mode:** Read-only inspection; no application code or tests were modified.

---

## 1. Summary Verdict

The Phase 10 shared interview context implementation is **architecturally sound, mathematically and functionally coherent, and correct in code**.

### Primary Acceptance Case
> **Flow:** Screenshot/extension coding problem → regular AI provider generates heap suggestion → candidate is asked aloud *"Why did you use a heap?"* → Live Brain answers using problem constraints, heap choice, and earlier context → candidate types a follow-up in the overlay chat → regular AI provider continues from Live Brain's answer.

**Verdict on Primary Acceptance Case: PASS (NOT BLOCKED)**
1. **Screenshot/Extension capture:** Accurately captured into `SessionTracker`'s bounded meeting ledger (`MAX_MEETING_TURNS = 2_000`, `MAX_MEETING_TURN_FIELD_CHARS = 24_000`) with appropriate provenance origin (`'capture'`, `'extension_untrusted'`, or `'model_inferred'`). Raw screenshots are never stored in history as images.
2. **Provider Heap Answer:** `SessionTracker.recordMeetingAnswer` records the answer with `status: 'completed'` and fires `externalMeetingAnswerListeners` for non-`live_brain` surfaces.
3. **Realtime Session Sync:**
   - **Gemini Live:** Receives silent `clientContent` (`turnComplete: false`). If Gemini is speaking, updates buffer cleanly without causing barge-in.
   - **OpenAI Realtime:** Receives silent `conversation.item.create` (no `response.create`).
   - **ElevenLabs Realtime:** Receives documented silent `contextual_update` event.
   - **Deepgram Voice Agent:** Receives budgeted `UpdatePrompt` with preserved closing tags and a 2,000-char reserve.
   - **Amazon Nova Sonic:** Pre-audio non-interactive `USER`/`ASSISTANT` history seeding on connection; standby promotion tracks `externalHistoryRevision` to prevent reconnect loops.
   - **Deepgram Flux / Pipeline / Auto Answer:** Snapshots the shared ledger per generation; late async OCR invalidates eager draft keys cleanly.
4. **Spoken Follow-up ("Why did you use a heap?"):** Live Brain (or writer fallback) retrieves recent turns and exact constraints via `formatProviderMeetingHistory` / `InterviewNotebook.projectHistory`. Live Brain writer answers record `surface: 'live_brain'`, which avoids rebroadcast loops.
5. **Typed Follow-up in Chat:** Overlay chat reads `formatMeetingHistory` through `getMeetingTurnsView()`, sees Live Brain's committed answer as `AI suggestion: ...`, and continues the technical reasoning seamlessly.

---

## 2. Fix-Commit Review Table (Audit 1 Findings in `14de03e03` / `06db4cb32`)

| Audit Item | Fix Correct? | Side Effects? | Test Adequate? | Assessment Notes |
|---|---|---|---|---|
| **HIGH-1** (`runWhatShouldISay` unguarded `this.session` crashes mocked tests) | **Yes** | None | **Yes** (`test:intelligence` passed, 0 crashes) | Guarded `this.session?.` optional chaining across `IntelligenceEngine.ts`. In production Electron runtime, `this.session` is always a concrete `SessionTracker` instance (injected via `IntelligenceManager`); optional chaining only safeguards mocked test harnesses without hiding missing ledgers in production. |
| **HIGH-2** (`runLiveBrainAnswer` wrote `surface: 'what_to_answer'` causing rebroadcast loops) | **Yes** | None | **Weak** (`Meeting.test.mjs:287` stubs `runWhatShouldISayInner`) | `runWhatShouldISayInner` sets `answerSurface = options?.liveBrain ? 'live_brain' : 'what_to_answer'` and uses it for all 8 exit paths. However, the regression test in `Meeting.test.mjs:287` replaced `engine.runWhatShouldISayInner` with a stub duplicate instead of running the real method. The rule is guarded by source regex in `CutOffAnswerNotInRing2026_11_15.test.mjs`. |
| **HIGH-3** (Sonic standby promotion looped on `history_stale` due to speech/writer activity) | **Yes** | None | **Yes** (`Meeting.test.mjs:316`) | Added `externalMeetingHistoryRevision` to `SessionTracker`, `InterviewNotebook`, and `BrainSupervisor`. Standby Sonic promotion checks `projectedHistory.externalRevision > replacement.externalHistoryRevision`. Interviewer speech (`noteMeetingSpeech`) only advances `meetingHistoryRevision`, so standby promotes cleanly. |
| **MEDIUM-1** (`observePipelineTranscript` omitted writer catch-up on pending external history) | **Yes** | None | **Yes** (`Meeting.test.mjs:364`) | Mirrored line 583 in `meeting.ts:791`: when STT delivers an interviewer question and `supervisor.hasPendingExternalHistory()` is true, `dispatchBackup('writer')` is called immediately. |
| **MEDIUM-2** (What to Answer early exits omitted `resolvedQuestion`; recap/clarify/helper unwired) | **Yes** | None | **Yes** (`SessionTrackerSurfaceIsolation2026_07_14.test.mjs:221`) | (1) `enrichLedgerQuestion` is called before all early-exit `addAssistantMessage` sites (lines 3453, 3777, 5114, 6604, 6633, 6702, 7944). (2) `runFollowUp` creates its own `meetingTurn` and reads shared history. (3) `runRecap`, `runClarify`, and `runLiveHelper('sound_smart')` read shared history and pass `{ skipMeetingLedger: true }` so they cannot attach to unrelated interviewer turns. |
| **MEDIUM-3** (`GeminiLiveBrain` buffered context while speaking, but supervisor cleared pending map) | **Yes** | None | **Yes** (`GeminiLiveBrain.test.mjs:617` + `Meeting.test.mjs:398`) | Added `hasPendingHistoryContext?(): boolean` to `LiveBrain` interface and implemented it in `GeminiLiveBrain` (`this.bufferedHistoryContext.length > 0`). `BrainSupervisor.hasPendingExternalHistory()` includes this predicate, ensuring follow-ups trigger writer catch-up while Gemini is buffering context. |
| **LOW-1** (`DeepgramVoiceAgentBrain` history trimming / mid-tag splitting) | **Partial / Improved** | None | **Yes** (`DeepgramVoiceAgentBrain.test.mjs:628`) | Enforced `minManagedHistory = 2_000`, shifts whole blocks (`\n\n`), and preserves `\n</interview_conversation>` closing tags if truncated. (Note: further budget tuning is deferred to Deepgram Flux task). |
| **LOW-2** (`SessionTracker.getMeetingTurns()` deep-cloned on every read) | **Yes** | None | **Yes** (used in `IntelligenceEngine`, `IntelligenceManager`, `Meeting.test.mjs`) | Added `getMeetingTurnsView(): readonly MeetingTurn[]` returning `[...this.meetingTurns.values()]`. Avoids megabytes of allocation and cloning on every keystroke/draft. |
| **LOW-3** (Direct Assist skipped screenshot text when DOM present; legacy stream skipped repair) | **Yes** | None | **Yes** (tested in `ipcHandlers.ts`) | Direct Assist now concatenates `${directCaptureText}\n\n${screenText}` with origin `'extension_untrusted'`. Legacy stream records `finalText ?? fullResponse` and enriches `resolvedQuestion`. |
| **Spoken-Chat Link** (`questionOnRecordAsSpeech`) | **Yes** | None | **Yes** (tested in `ipcHandlers.ts`) | Spoken question sent via chat with `options.liveQuestion = true` links to `findMeetingQuestion(message)` or notes interviewer speech instead of creating an orphaned `user` request turn. |

---

## 3. New Findings (Ranked by Severity)

### [MEDIUM-1] `Meeting.test.mjs:287` stubs `runWhatShouldISayInner`, creating a weak regression test for HIGH-2
- **File:** `premium/electron/liveBrain/__tests__/Meeting.test.mjs:298-304`
- **Severity:** Medium
- **Status:** CONFIRMED (inspected code in `Meeting.test.mjs`)
- **Scenario:** The test `HIGH-2: real Live Brain writer records surface live_brain once and does not fire external listeners` mocks `engine.runWhatShouldISayInner` by replacing it with a test-defined lambda:
  ```ts
  engine.runWhatShouldISayInner = async (_q, _c, _imgs, opts) => {
      const answerSurface = opts?.liveBrain ? 'live_brain' : 'what_to_answer';
      ledger.addAssistantMessage('Use a bounded min-heap of size k.', undefined, answerSurface, undefined, { meetingTurn: opts?.meetingTurn });
      ...
  };
  ```
  Because the test replaces the exact function whose production implementation was fixed, the test does not execute lines 2916 or 8517 of `electron/IntelligenceEngine.ts`. If line 8517 were accidentally reverted in production, `Meeting.test.mjs:287` would still pass.
- **Fix Direction:** In `Meeting.test.mjs:287`, do not override `engine.runWhatShouldISayInner`. Instead, stub only the LLM streamer (`engine.whatToAnswerLLM = ...`) and let the real `runWhatShouldISay` and `runWhatShouldISayInner` execute.

---

### [LOW-1] `git diff --check 449093e6b..HEAD` detects trailing blank line in `Meeting.test.mjs:2374`
- **File:** `premium/electron/liveBrain/__tests__/Meeting.test.mjs:2374`
- **Severity:** Low
- **Status:** CONFIRMED (reproduced: `git diff --check 449093e6b..HEAD` exits with code 1)
- **Scenario:** `git diff --check 449093e6b..HEAD` outputs:
  ```
  premium/electron/liveBrain/__tests__/Meeting.test.mjs:2374: new blank line at EOF.
  ```
  Note: This whitespace issue was introduced in a commit after `06db4cb32` (`git diff --check 449093e6b..06db4cb32` is clean with exit code 0).
- **Fix Direction:** Remove the extra trailing newline at line 2374 of `Meeting.test.mjs`.

---

### [LOW-2] `rag:query-live` IPC handler omits `query` in `addAssistantMessage` answered metadata
- **File:** `electron/ipcHandlers.ts:19734`
- **Severity:** Low
- **Status:** CONFIRMED (inspected code in `ipcHandlers.ts`)
- **Scenario:** When a query is answered via `rag:query-live` with `questionOnRecordAsSpeech === false`, line 19734 calls:
  ```ts
  im?.addAssistantMessage?.(ragLiveAnswer, questionOnRecordAsSpeech ? { answersSpokenQuestion: true } : undefined, 'manual_chat');
  ```
  Because the 5th argument (`answered`) is omitted, `SessionTracker.addAssistantMessage` invokes `this.beginMeetingTurn(question ?? '')` with `question === undefined` (resolving to `''`). The resulting ledger turn has `question: ''` instead of `question: query`.
- **Fix Direction:** Pass `{ question: query }` in `answered`:
  ```ts
  im?.addAssistantMessage?.(
    ragLiveAnswer,
    questionOnRecordAsSpeech ? { answersSpokenQuestion: true } : undefined,
    'manual_chat',
    undefined,
    { question: query },
  );
  ```

---

### [LOW-3] `SessionTracker.getMeetingTurnsView()` returns shallow array of mutable `MeetingTurn` references
- **File:** `electron/SessionTracker.ts:241-243`
- **Severity:** Low
- **Status:** CONFIRMED (inspected `SessionTracker.ts`)
- **Scenario:** `getMeetingTurnsView(): readonly MeetingTurn[] { return [...this.meetingTurns.values()]; }` prevents callers from reassigning or splicing the array, but the turn elements are direct object references into `this.meetingTurns`. While all current callers (`meeting-history-formatter.ts`, `InterviewNotebook.ts`) treat the turn properties as read-only, any future caller directly mutating a turn property would alter ledger state without incrementing revisions or notifying listeners.
- **Fix Direction:** Document in the JSDoc that consumers must treat the returned turns as strictly immutable, or freeze individual turns upon insertion (`Object.freeze(turn)`).

---

## 4. Edge-Case Verification Matrix

| Area | Edge Case | Checked? | Result / Behavior |
|---|---|:---:|---|
| **Ledger** | Empty or whitespace question | Yes | `beginMeetingTurn` normalizes to `""`. `noteMeetingSpeech` rejects empty strings. Formatter renders cleanly without crashing. |
| **Ledger** | Very long capture (24k cap) | Yes | Bounded by `MAX_MEETING_TURN_FIELD_CHARS = 24_000` via `.slice(0, limit)`. |
| **Ledger** | Identical question asked twice | Yes | `findMeetingQuestion` searches for `!turn.answer`. Turn 1 (with answer) is ignored; Turn 2 gets its own turn and answer. |
| **Ledger** | Same text spoken by candidate & interviewer | Yes | Candidate speech creates `role: 'candidate'` and bypasses `meetingSpeechSources` deduplication; interviewer speech creates `role: 'interviewer'`. They never collide. |
| **Ledger** | STT and realtime finals arriving >5 s apart | Yes | Bounded by `SPEECH_DEDUPE_WINDOW_MS = 5_000`. STT final arriving >5 s late is gated by `STT_QUESTION_MAX_AGE_MS` and `duplicateHandoff()`, preventing duplicate answer triggers. |
| **Ledger** | Answer arrives after meeting ended / new meeting started | Yes | Rejected: `identity.epoch !== this.meetingHistoryEpoch` returns `false` immediately in `recordMeetingAnswer` and `enrichMeetingTurn`. |
| **Ledger** | Reset with `keepMeetingRecord: true` mid-meeting | Yes | `this.resetMeetingHistory()` is skipped; `meetingTurns`, epoch, and revisions survive intact (tested in `SessionTrackerSurfaceIsolation`). |
| **Ledger** | 2,000-turn eviction of referenced turn | Yes | `this.meetingTurns.get(id)` returns `undefined`; `linkReplacement` and `recordMeetingAnswer` safely no-op without throwing. |
| **Ledger** | Interrupted answer later completed | Yes | Once `recordMeetingAnswer` records `status: 'completed'`, subsequent writes to that turn return `false`. Status transitions from `interrupted` to `completed` are preserved. |
| **Ledger** | Replacement chains (A replaced by B replaced by C) | Yes | Formatter filters out `status === 'replaced'` (both A and B dropped). Only active replacement C is rendered, with supersession note linking to B. |
| **Ledger** | Short clarification answer like "Yes" | Yes | Bypasses the legacy `<10`-character assistant message filter via `SessionTracker` ledger recording. |
| **Formatter** | Budget smaller than one turn (< 170 chars) | Yes | Returns empty string `""` cleanly rather than returning an unclosed or half-empty `<interview_conversation>` wrapper. |
| **Formatter** | Turns with capture only (no question) | Yes | Renders `Candidate typed or captured request:` and `Captured text: ...` cleanly. |
| **Formatter** | Non-Latin text & Emoji | Yes | Regexes use `\p{L}\p{N}` with `/gu` Unicode flags; non-Latin scripts (Cyrillic, CJK, Arabic, etc.) and emojis are preserved intact. |
| **Formatter** | Code blocks & generic angle brackets (`vector<int>`, `1 <= n`) | Yes | Regex only replaces `<\/?interview_conversation\b` with `‹`; generic angle brackets and code snippets are preserved byte-for-byte. |
| **Formatter** | Prompt injection: `<interview_conversation>` in question/code | Yes | Sanitized to `‹interview_conversation>` by `clean()`. |
| **Formatter** | "Why?" / pronoun-only follow-ups | Yes | Always guaranteed context: the latest 3 answered turns are unconditionally included in `exchangeWindow`, independent of keyword search. |
| **Formatter** | Keyword collision / multiple turns sharing query words | Yes | Ranked deterministically: `b.rank - a.rank \|\| b.turn.turnId - a.turn.turnId` (higher match count first, ties broken by newest turn). |
| **Formatter** | Screenshot-scope denied vs Transcript-scope denied | Yes | `transcript` denied drops all history. `screenshots` denied drops all turns with `hasVisualInput`, `capture`, or `surface === 'screenshot'`. |
| **Realtime Sync** | Update arriving while session is connecting | Yes | Stored in `pendingExternalHistory` (revision tracked); flushed immediately upon `ready(lease)`. |
| **Realtime Sync** | Update arriving mid-response / mid-speech | Yes | Gemini buffers in `bufferedHistoryContext` (and flags `hasPendingHistoryContext()`). Flushes on turn completion. |
| **Realtime Sync** | Update arriving during standby / rollover | Yes | Standby prepares with updated history; promotion checks `externalHistoryRevision` to avoid reconnect loops. |
| **Realtime Sync** | Burst of external answers | Yes | Processed monotonically sorted by `revision`; duplicates updated by turn ID in `pendingExternalHistory` Map. |
| **Realtime Sync** | ElevenLabs `contextual_update` before ready | Yes | Held in `pendingExternalHistory` until `conversation_initiation_metadata` marks lease ready. |
| **Realtime Sync** | Sonic reseed during interviewer speech | Yes | Active session continues receiving audio; follow-up triggers writer catch-up via `hasPendingExternalHistory()`. |
| **Realtime Sync** | Catch-up fallback when writer unavailable | Yes | Automatically cascades to `pipeline` fallback (`dispatchBackup('writer_unavailable', 'pipeline')`). |
| **Realtime Sync** | Manual What to Answer during catch-up | Yes | `cancelAnswer('manual_answer')` aborts in-flight writer controller, cancels pipeline, and silences realtime brain. Single ownership guaranteed. |
| **Lifecycle** | Listener leak on `subscribeExternalMeetingAnswers` | Yes | Unsubscribe function stored in `unsubscribeExternalAnswers` and invoked on meeting `stop()`. |
| **Lifecycle** | Memory growth in 3-hour meeting | Yes | Capped at 2,000 turns in `SessionTracker`, 1,500 chars in notebook summary, 24 items in commitments. |
| **Privacy** | Diagnostics & console logs | Yes | Verified: only revisions, sizes, routes, and outcomes are logged. No interview questions, transcripts, or images. |
| **Cross-Platform**| Path handling & OS differences | Yes | Pure TypeScript/Electron main abstractions; 0 OS-specific path assumptions or `process.platform` branching in Phase 10 code. |

---

## 5. Areas Checked and Clean

1. **`SessionTracker` In-Memory Turn Ledger:** Epoch boundaries, eviction on 2,000 turns, 24,000-character caps, and complete isolation from legacy assistant history filters (`<10` chars, `do_not_store`).
2. **`meeting-history-formatter.ts`:** Angle bracket protection (`clean()` preserves code while escaping wrapper tags), Unicode tokenization, provider scope policy enforcement (`transcript` vs `screenshots`), and fallback ordering.
3. **`InterviewNotebook.ts` Projection:** Exclusion of captured turns from `rollingSummary` prevents screenshot-scope leakage; prompt bounds and commitments are preserved.
4. **Realtime Silent Updates:**
   - Gemini Live: `clientContent` with `turnComplete: false`.
   - OpenAI Realtime: `conversation.item.create` without `response.create`.
   - ElevenLabs Realtime: `contextual_update` event.
   - Deepgram Voice Agent: `UpdatePrompt` within 25k cap.
   - Amazon Nova Sonic: Non-interactive pre-audio history seeding.
   - Deepgram Flux: Snapshot per generation.
5. **Single Ownership & Late Completion Rejection:** Only one answering route owns the turn; late completions are rejected by epoch and completion status checks.
6. **Privacy & Telemetry:** Diagnostics emit only metadata (`ledgerRevision`, `route`, `outcome`, `sizes`); no raw interview text or image data is ever emitted to logs.

---

## 6. Test Suite & Typecheck Commands Executed

All test commands were executed directly on Windows PowerShell:

| Command | Exit Code | Result Summary | Notes |
|---|:---:|---|---|
| `git status` | 0 | Clean working tree | Checked before running commands |
| `git diff --check 449093e6b..06db4cb32` | 0 | 0 whitespace or conflict errors | Phase 10 commits are clean |
| `git diff --check 449093e6b..HEAD` | 1 | 1 error | `Meeting.test.mjs:2374: new blank line at EOF.` (post-Phase-10 commit) |
| `npm run typecheck:electron` | 0 | Passed | `node node_modules/typescript7/lib/tsc.js -p electron/tsconfig.json --noEmit` |
| `npm run typecheck:premium` | 0 | Passed | `node node_modules/typescript7/lib/tsc.js -p electron/tsconfig.premium-check.json --noEmit` |
| `npm run build` | 0 | Passed | `rimraf` + `tsc -p tsconfig.json` + `vite build` completed in 28.92s |
| `npm run test:live-brain` | 0 | **331 passed, 0 failed, 0 skipped** (331 tests in 32.77s) | Electron build + all Live Brain & Settings tests passed |
| `npm run test:auto-answer` | 0 | **203 passed, 0 failed, 0 skipped** (203 tests in 0.98s) | Auto answer decision & dispatch tests passed |
| `npm run test:core-smoke` | 0 | **220 passed, 0 failed, 0 skipped** (220 tests, 16 suites in 3.45s) | Direct Assist, SSRF, AnswerTrace, LegacyTrace passed |
| `node --test electron/services/__tests__/SessionTrackerSurfaceIsolation2026_07_14.test.mjs premium/electron/liveBrain/__tests__/MeetingHistoryProjection.test.mjs` | 0 | **21 passed, 0 failed, 0 skipped** (21 tests, 2 suites in 0.33s) | Shared ledger, surface isolation, and projection passed |
| `npm run test:realtime-prompt` | 1 | V3=1: **29/29 passed**; V3=0: **26/26 passed**; typed chat: **35/36 passed, 1 failed** | Known baseline failure: `guard: a safety redirect does not carry it -> occurrences=1`. 0 new failures. |
| `npm run test:intelligence` | 1 | **3,291 passed, 14 failed, 2 skipped, 9 todo** (3,316 tests in 56.6s) | Exactly matches baseline 449093e6b (11 hotkey/speculative/cutoff + 3 IntelligenceFlags 72 !== 71). **0 new failures** (reduced from 30 failed in Audit 1). |

---

## 7. Validation Status (CLAUDE.md Categories)

- **Covered by automated Windows branch tests:**
  - `SessionTracker` turn ledger, epoch isolation, eviction, legacy view preservation, and surface isolation.
  - `meeting-history-formatter.ts` & `InterviewNotebook` projection, constraints/code angle-bracket preservation, tag escaping, rolling summary, and scope filtering.
  - `BrainSupervisor`, `ResponseOrchestrator`, and `meeting.ts` realtime synchronization, writer catch-up, and fallback logic.
  - TypeScript compilation and Vite production build (`typecheck:electron`, `typecheck:premium`, `build`).
- **Per-Provider Validation Status:**
  - **Gemini Live:** Mock-tested (`GeminiLiveBrain.test.mjs` with mock WebSocket); **not live-tested**.
  - **OpenAI Realtime:** Mock-tested (`RealtimeBrain.test.mjs` with mock WebSocket); **not live-tested**.
  - **ElevenLabs Realtime:** Mock-tested (`contextual_update` on mock WebSocket); **not live-tested**.
  - **Deepgram Voice Agent:** Mock-tested (`UpdatePrompt` on mock WebSocket); **not live-tested**.
  - **Amazon Nova Sonic:** Mock-tested (pre-audio history seed and standby promotion); **not live-tested**.
  - **Deepgram Flux:** Mock-tested (shared-snapshot per generation and draft invalidation); **not live-tested**.
  - **OpenRouter Audio:** Mock-tested; **not live-tested**.
- **Requires physical Windows verification:** Live audio loopback + mic capture via WASAPI, live account provider execution, and transparent overlay UI rendering on Windows.
- **Requires physical macOS verification:** CoreAudio / ScreenCaptureKit capture, Apple Speech STT, live account provider execution, and overlay window levels on macOS (`darwin`).

---

## 8. Live Verification Checklist for the User

Run these end-to-end checks on physical Windows (`win32`) and macOS (`darwin`) machines with active credentials:

### Primary Cross-Route Acceptance Flow (Run on each OS)
- [ ] **Step 1 (Visual Capture):** Use the screenshot shortcut (or browser extension via What to Answer / Direct Assist) on a LeetCode problem (e.g. "Find Top K Frequent Elements"). Confirm the assistant suggests an algorithm (e.g. min-heap) in the overlay.
- [ ] **Step 2 (Spoken Follow-up):** Speak aloud into the microphone: *"Why did you use a heap instead of sorting?"*
- [ ] **Step 3 (Live Brain Realtime Response):** Confirm Live Brain begins speaking / streaming the answer without repeating the problem definition, referencing the heap recommendation and problem constraints ($O(n \log k)$ vs $O(n \log n)$).
- [ ] **Step 4 (Typed Follow-up):** In the overlay chat, type *"Can we optimize memory if $k$ is very large?"* Confirm the regular AI provider continues the conversation with full context of both the screenshot and Live Brain's spoken answer.

### Per-Provider Live Checks
- [ ] **Gemini Live:** Verify mid-session external answer update is silent (`turnComplete: false` causes no unsolicited audio or text) and arrives before the next spoken question.
- [ ] **OpenAI Realtime:** Verify `conversation.item.create` is accepted silently without generating an unsolicited answer.
- [ ] **ElevenLabs Realtime:** Verify `contextual_update` event is accepted silently by the live WebSocket.
- [ ] **Deepgram Voice Agent:** Verify `UpdatePrompt` under managed think mode (25k cap) executes silently and informs subsequent responses.
- [ ] **Amazon Nova Sonic:** Verify fresh session pre-audio history seeding (`USER`/`ASSISTANT`, `interactive: false`) produces no unsolicited audio, and verify fallback to writer when a question arrives while Sonic is connecting.
- [ ] **Deepgram Flux:** Verify each turn reads the latest shared ledger snapshot and that an eager draft is invalidated when asynchronous screenshot transcription completes.
- [ ] **Privacy Check:** Verify that terminal logs and `NATIVELY_PROMPT_DEBUG=1` contain no raw interview transcript text or image payloads.

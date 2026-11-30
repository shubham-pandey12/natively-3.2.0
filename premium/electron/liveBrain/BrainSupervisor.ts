import { REALTIME_READY_RESET_MS } from '../../../electron/audio/realtimeTransport';
import { formatProviderMeetingHistory } from '../../../electron/context-intelligence/meeting-history-formatter';
import type { MeetingTurn } from '../../../electron/SessionTracker';
import { InterviewNotebook, renderRecentTurns } from './InterviewNotebook';
import { createResponseParser } from './responseParser';
import type { OrchestratorDisposition, ResponseClock } from './ResponseOrchestrator';
import type { ConversationTurn, LiveBrain, LiveBrainEvent, LiveBrainId, LiveBrainStartContext } from './types';

const FALLBACK_ORDER: readonly LiveBrainId[] = [
    'gemini-live',
    'openrouter-audio',
    'elevenlabs-realtime',
    'deepgram-flux',
    'deepgram-voice-agent',
    'openai-realtime',
    'amazon-sonic',
];
const ROLLOVER_MS = {
    'gemini-live': 13.5 * 60_000,
    'openai-realtime': 50 * 60_000,
    'elevenlabs-realtime': 8.5 * 60_000,
    'deepgram-voice-agent': 110 * 60_000,
    'deepgram-flux': 50 * 60_000,
    'amazon-sonic': 7.5 * 60_000,
};
const MAX_AUDIO_SAMPLES = 160_000; // 10 s of 16 kHz PCM
const PREROLL_SAMPLES = 16_000; // 1 s before OpenRouter detects a turn
const MAX_RESPONSE_CHARS = 16_000; // notebook only; the overlay receives the entire stream
const NO_RESPONSE_MS = 6_000;
const BARGE_IN_GRACE_MS = 1_500;

interface Lease {
    brain: LiveBrain;
    model: string;
    reason: string;
    since: number;
    readyAt?: number;
    ready: boolean;
    controller: AbortController;
    seeded?: ConversationTurn[];
    seededHistory?: ReadonlyMap<number, string>;
    groundingKey?: string;
    pendingFluxTranscript?: { text: string; at: number };
    unsubscribe?: () => void;
    historyRevision: number;
    externalHistoryRevision: number;
    pendingExternalHistory: Map<number, { turn: MeetingTurn; revision: number }>;
}

export class BrainSupervisor<Timer> {
    private active?: Lease;
    private standby?: Lease;
    private stopped = true;
    private rollover?: Timer;
    private responseTimeoutSource: 'provider' | 'capture' = 'capture';
    private deadline?: Timer;
    private responseTimeout?: Timer;
    private bargeInGrace?: Timer;
    private latestSpeechStop?: number;
    private missed = 0;
    private speaking = false;
    private response?: { id: string; text: string };
    private audio: Int16Array[] = [];
    private audioSamples = 0;
    /** OpenRouter: between its speech start and stop, the turn audio is recorded. */
    private openRouterTurnOpen = false;
    private preroll: Int16Array[] = [];
    private prerollSamples = 0;
    private candidates: { text: string; at: number }[] = [];
    private quoteAfter = 0;
    private rolloverAt?: number;
    private forceHandoff = false;
    private externalWriting = false;
    private missedTurnsDiscards = 0;
    private groundingDiscards = 0;
    private connectionSequence = 0;
    private readonly attempted = new Set<LiveBrainId>();
    private readonly retriedFresh = new Set<LiveBrainId>();

    constructor(private readonly options: {
        sessionId: string;
        preferred: LiveBrainId;
        instructions(id: LiveBrainId, notebookText?: string): string;
        groundingKey?(): string | undefined;
        notebook: InterviewNotebook;
        clock: ResponseClock<Timer>;
        create(id: LiveBrainId): { brain: LiveBrain; model: string } | undefined;
        onEvent(event: LiveBrainEvent, id: LiveBrainId, model: string): OrchestratorDisposition | void;
        onSwitch?(data: { from?: LiveBrainId; to: LiveBrainId; reason: string; elapsedMs: number }): void;
        onRollover?(data: { brain: LiveBrainId; reason: string; elapsedMs: number }): void;
        /** First missed response: the provider stays active, but the current turn can be rescued. */
        onResponseTimeout?(id: LiveBrainId): void;
        onLeaseDetached?(lease: { brain: LiveBrain; model: string }, reason: string, role: 'active' | 'standby'): void;
    }) { }

    get current(): LiveBrain | undefined { return this.active?.brain; }
    get notebookContext(): string {
        const projected = this.options.notebook.projectHistory();
        if (projected) return projected.text;
        return [this.options.notebook.renderNotebook(), renderRecentTurns(this.options.notebook.recentTurns())].filter(Boolean).join('\n\n');
    }
    get pipelineContext(): string {
        return this.current?.id === 'pipeline' ? this.notebookContext : '';
    }

    setExternalWriting(writing: boolean): void {
        this.externalWriting = writing;
        if (!writing) this.promote();
    }

    recordAssistantTurn(text: string, isClarification = false): void {
        if (!this.stopped && text.trim()) {
            this.options.notebook.record({ role: 'assistant', text: text.trim(), at: this.options.clock.now() }, isClarification);
        }
    }

    /** Apply completed turns written by non-Live-Brain routes to the open provider session. */
    syncExternalHistory(turn: MeetingTurn, revision: number): 'ignored' | 'sent' | 'pending' | 'snapshot_route' | 'reseed' {
        const lease = this.active;
        if (this.stopped || !lease || turn.answer?.status !== 'completed'
            || turn.answer.surface === 'live_brain' || revision <= lease.historyRevision) return 'ignored';
        if (lease.brain.id === 'deepgram-flux' || lease.brain.id === 'pipeline') {
            lease.historyRevision = revision;
            return 'snapshot_route';
        }
        lease.pendingExternalHistory.set(turn.turnId, { turn: structuredClone(turn), revision });
        if (!lease.brain.addHistoryContext) {
            if (lease.brain.id === 'amazon-sonic') {
                this.restartStandbyForHistory(lease);
                return 'reseed';
            }
            return 'pending';
        }
        this.flushExternalHistory(lease);
        return lease.pendingExternalHistory.size ? 'pending' : 'sent';
    }

    hasPendingExternalHistory(): boolean {
        return Boolean(this.active?.pendingExternalHistory.size || this.active?.brain.hasPendingHistoryContext?.());
    }

    getPendingHistoryRevision(): number {
        const revisions = [...(this.active?.pendingExternalHistory.values() ?? [])].map(entry => entry.revision);
        return revisions.length ? Math.max(...revisions) : this.active?.historyRevision ?? 0;
    }

    private restartStandbyForHistory(active: Lease): void {
        if (this.standby) {
            const stale = this.standby;
            this.standby = undefined;
            if (this.deadline !== undefined) this.options.clock.clearTimeout(this.deadline);
            this.deadline = undefined;
            this.release(stale, 'history_stale', 'standby');
        }
        this.prepareFresh(active, 30_000, 'shared_history');
    }

    private flushExternalHistory(lease: Lease): void {
        if (lease !== this.active || !lease.ready || !lease.brain.addHistoryContext || !lease.pendingExternalHistory.size) return;
        const missed = [...lease.pendingExternalHistory.values()].sort((a, b) => a.revision - b.revision);
        for (const entry of missed) {
            if (entry.revision <= lease.historyRevision) continue;
            const history = formatProviderMeetingHistory([entry.turn], { includeQuestion: entry.turn.role !== 'interviewer' });
            // addHistoryContext is deliberately a context-only protocol method;
            // it must not create a response or audible answer.
            if (history) lease.brain.addHistoryContext(history);
            lease.historyRevision = entry.revision;
            lease.pendingExternalHistory.delete(entry.turn.turnId);
        }
    }

    mergeInterviewerTurn(previous: string, next: string, at: number): void {
        if (this.stopped) return;
        if (this.active?.pendingFluxTranscript?.text === next) this.active.pendingFluxTranscript = undefined;
        this.options.notebook.mergeInterviewerTurn(previous, next, at);
    }

    recordInterviewerTurn(text: string, at: number): void {
        if (!this.stopped) this.options.notebook.record({ role: 'interviewer', text, at });
    }

    start(): void {
        if (!this.stopped) return;
        const preferred = this.options.preferred;
        if (preferred !== 'pipeline' && !FALLBACK_ORDER.includes(preferred)) {
            throw new Error(`Unsupported live brain: ${String(preferred)}`);
        }
        this.stopped = false;
        this.missedTurnsDiscards = 0;
        this.groundingDiscards = 0;
        this.options.notebook.clear();
        this.attempted.clear();
        this.retriedFresh.clear();
        this.select('meeting_start');
    }

    stop(): void {
        this.stopped = true;
        this.clearTimers();
        const { active, standby } = this;
        this.active = this.standby = undefined;
        this.release(active, 'stopped', 'active');
        this.release(standby, 'stopped', 'standby');
        this.response = undefined;
        this.rolloverAt = undefined;
        this.latestSpeechStop = undefined;
        this.missed = 0;
        this.speaking = false;
        this.forceHandoff = false;
        this.externalWriting = false;
        this.missedTurnsDiscards = 0;
        this.groundingDiscards = 0;
        this.clearAudio();
        this.candidates = [];
        this.options.notebook.clear();
    }

    refreshContext(): void {
        const previous = this.active;
        if (this.stopped || !previous || previous.brain.id === 'pipeline' || previous.brain.id === 'deepgram-flux') return;
        const replacement = this.create(previous.brain.id, 'context_revoked');
        this.finishActiveResponse(previous, 'cancelled', 'context_revoked');
        this.active = replacement;
        const standby = this.standby;
        this.standby = undefined;
        this.clearTimers();
        this.release(previous, 'context_revoked', 'active');
        this.release(standby, 'context_revoked', 'standby');
        this.speaking = false;
        this.missed = 0;
        this.latestSpeechStop = undefined;
        this.rolloverAt = this.options.clock.now();
        if (replacement) this.launch(replacement);
        else this.select('context_revoked', previous.brain.id);
    }

    pushAudio(pcm: Int16Array): void {
        if (this.stopped || this.current?.id === 'pipeline' || !pcm.length) return;
        // OpenRouter answers a turn only after it ends, so it fails after the
        // question. Record only that turn (speech start to stop, plus preroll)
        // so silence while the request is in flight cannot evict the question.
        const openRouter = !this.standby && this.active?.ready === true && this.active.brain.id === 'openrouter-audio';
        if (!this.active?.ready || this.standby || (openRouter && this.openRouterTurnOpen)) {
            const chunk = new Int16Array(pcm.subarray(Math.max(0, pcm.length - MAX_AUDIO_SAMPLES)));
            this.audio.push(chunk);
            this.audioSamples += chunk.length;
            while (this.audioSamples > MAX_AUDIO_SAMPLES) this.audioSamples -= this.audio.shift()!.length;
        }
        if (openRouter) {
            const chunk = new Int16Array(pcm.subarray(Math.max(0, pcm.length - PREROLL_SAMPLES)));
            this.preroll.push(chunk);
            this.prerollSamples += chunk.length;
            while (this.prerollSamples > PREROLL_SAMPLES) this.prerollSamples -= this.preroll.shift()!.length;
        }
        if (this.active?.ready) this.active.brain.pushInterviewerAudio(pcm, 16_000);
    }

    addCandidateText(text: string, at: number): void {
        if (this.stopped) return;
        this.options.notebook.record({ role: 'candidate', text, at });
        if (!this.active?.ready || this.standby) {
            this.candidates.push({ text: text.slice(0, 2_000), at });
            if (this.candidates.length > 20) this.candidates.shift();
        }
        if (this.active?.ready) this.active.brain.addCandidateText(text, at);
    }

    noteSpeechStop(at: number, source: 'provider' | 'capture' = 'capture'): void {
        const lease = this.active;
        if (!lease?.ready || lease.brain.id === 'pipeline') return;
        this.speaking = false;
        // Flux decides turn ends from the speech itself. A capture VAD stop on
        // noise or filler gets no Flux turn, so it must not count as a missed
        // response; only Flux's own speech stop arms the watchdog.
        if (source === 'capture' && lease.brain.id === 'deepgram-flux') return;
        // OpenRouter waits for a whole HTTP reply, often past 6 s; its own
        // first-chunk and request timeouts fail the turn instead.
        if (lease.brain.id === 'openrouter-audio') return;
        if (this.responseTimeout !== undefined || (this.latestSpeechStop !== undefined && at - this.latestSpeechStop < 1_500)) return;
        this.latestSpeechStop = at;
        this.responseTimeoutSource = source;
        this.armResponseTimeout(lease);
    }

    private armResponseTimeout(lease: Lease): void {
        this.responseTimeout = this.options.clock.setTimeout(() => {
            this.responseTimeout = undefined;
            if (this.active !== lease) return;
            this.missed++;
            console.log('[LiveBrain:supervisor] response_timeout', {
                brain: lease.brain.id, missed: this.missed, source: this.responseTimeoutSource,
            });
            if (this.missed >= 2) this.fail(lease, 'response_timeout');
            else this.options.onResponseTimeout?.(lease.brain.id);
        }, NO_RESPONSE_MS);
    }

    private create(id: LiveBrainId, reason: string): Lease | undefined {
        const provider = this.options.create(id);
        if (!provider) return undefined;
        if (provider.brain.id !== id) throw new Error(`Live brain factory returned ${provider.brain.id} for ${id}`);
        return {
            ...provider, reason, since: this.options.clock.now(), ready: false, controller: new AbortController(),
            historyRevision: 0, externalHistoryRevision: 0, pendingExternalHistory: new Map(),
        };
    }

    private select(reason: string, from?: LiveBrainId): void {
        const preferred = this.options.preferred;
        const ids: readonly LiveBrainId[] = preferred === 'pipeline'
            ? ['pipeline']
            : [preferred, ...FALLBACK_ORDER.filter(id => id !== preferred), 'pipeline'];
        for (const id of ids) {
            if (this.attempted.has(id)) continue;
            this.attempted.add(id);
            const lease = this.create(id, reason);
            if (!lease) continue;
            this.active = lease;
            const change = {
                from, to: id, reason: reason === 'meeting_start' && id !== preferred ? 'preferred_unavailable' : reason, elapsedMs: 0,
            };
            console.log('[LiveBrain:supervisor] switch', change);
            this.options.onSwitch?.(change);
            this.launch(lease);
            return;
        }
    }

    private launch(lease: Lease): void {
        const { notebook } = this.options;
        lease.groundingKey = this.options.groundingKey?.();
        const refreshContext = () => {
            const recentTurns = notebook.recentTurns();
            const id = lease.brain.id;
            // Without a ledger reader, Deepgram gets the legacy turns as separate context messages.
            const projected = notebook.projectHistory(undefined, undefined, lease === this.standby);
            if (lease === this.standby) lease.seededHistory = projected?.fingerprints;
            const notebookText = projected?.text ?? [notebook.renderNotebook(), id !== 'deepgram-voice-agent' && renderRecentTurns(recentTurns)]
                .filter(Boolean).join('\n\n');
            const initialHistory = projected?.messages ?? [
                ...(notebook.renderNotebook() ? [{ role: 'USER' as const, text: notebook.renderNotebook() }] : []),
                ...recentTurns.map(turn => ({
                    role: turn.role === 'assistant' ? 'ASSISTANT' as const : 'USER' as const,
                    text: `${turn.role}: ${turn.text}`,
                })),
            ];
            return {
                notebook: notebook.snapshot(), recentTurns: projected ? [] : recentTurns,
                instructions: this.options.instructions(id, id === 'amazon-sonic' ? undefined : notebookText),
                ...(id === 'amazon-sonic' ? { historyMessages: initialHistory } : {}),
            };
        };
        const initial = refreshContext();
        const initialProjection = notebook.projectHistory();
        lease.historyRevision = initialProjection?.revision ?? 0;
        lease.externalHistoryRevision = initialProjection?.externalRevision ?? lease.historyRevision;
        if (lease === this.standby) lease.seeded = notebook.recentTurns();
        else this.quoteAfter = this.options.clock.now();
        const ctx: LiveBrainStartContext = {
            sessionId: this.options.sessionId, responseNamespace: `${this.options.sessionId}:${++this.connectionSequence}`,
            signal: lease.controller.signal, ...initial,
            needsFreshContext: () => lease.groundingKey !== this.options.groundingKey?.(),
            ...(lease.brain.id === 'deepgram-voice-agent' ? { refreshContext } : {}),
        };
        lease.unsubscribe = lease.brain.onEvent(event => this.onEvent(lease, event));
        void lease.brain.start(ctx).then(() => {
            if (!lease.ready) this.onEvent(lease, { type: 'status', status: 'ready' });
        }, () => this.fail(lease, 'startup_failed'));
    }

    private onEvent(lease: Lease, event: LiveBrainEvent): void {
        if (this.stopped || (lease !== this.active && lease !== this.standby)) return;
        if (event.type === 'error' && event.fatal) {
            if (lease === this.active) this.options.onEvent(event, lease.brain.id, lease.model);
            this.fail(lease, event.code, event.detail === 'session_resumption_failed'
                || (lease.brain.id === 'amazon-sonic' && (event.code === 'network' || event.code === 'timeout')));
            return;
        }
        if (event.type === 'status' && event.status === 'ready') {
            lease.ready = true;
            if (lease === this.standby) {
                this.promote();
                return;
            }
            this.ready(lease);
        }
        if (lease !== this.active) return;
        if (event.type === 'status' && (event.status === 'connecting' || event.status === 'degraded')) {
            lease.ready = false;
            this.clearResponseTimeout();
        }
        if (event.type === 'session_expiring') {
            this.rolloverAt ??= this.options.clock.now();
            if (event.resumable === false || lease.groundingKey !== this.options.groundingKey?.()) this.prepareFresh(lease, event.inMs, event.resumable === false ? 'no_resume_handle' : 'context_changed');
        }
        if (event.type === 'interviewer_speech_started') {
            this.speaking = true;
            this.clearResponseTimeout();
            if (lease.brain.id === 'openrouter-audio') {
                // A new turn replaces any unanswered or cancelled one, as it does
                // inside OpenRouter itself.
                this.audio = [...this.preroll];
                this.audioSamples = this.prerollSamples;
                this.openRouterTurnOpen = true;
            }
        }
        if (event.type === 'interviewer_speech_stopped' && lease.brain.id === 'openrouter-audio') this.openRouterTurnOpen = false;
        if (event.type === 'interviewer_speech_stopped') this.noteSpeechStop(event.at, 'provider');
        if (event.type === 'provider_response_progress' && this.responseTimeout !== undefined && !this.speaking) {
            this.missed = 0;
            this.clearResponseTimeout();
            this.armResponseTimeout(lease);
        }
        if (event.type === 'decision') {
            this.clearResponseTimeout();
            this.missed = 0;
            this.speaking = false;
            if (event.action === 'answer') this.clearAudio();
        }
        if (event.type === 'response_started') {
            this.clearBargeInGrace();
            this.clearResponseTimeout();
            this.missed = 0;
            this.speaking = false;
            this.response = { id: event.responseId, text: '' };
            // The current provider owns this question. OpenRouter keeps it until
            // the answer completes, so a failure mid-answer can replay it.
            if (lease.brain.id !== 'openrouter-audio') this.clearAudio();
        }
        if (event.type === 'response_delta' && this.response?.id === event.responseId) {
            this.response.text += event.text.slice(0, MAX_RESPONSE_CHARS - this.response.text.length);
        }
        let rawResponse: string | undefined;
        if (event.type === 'response_done' && this.response?.id === event.responseId) {
            if (event.status === 'completed') {
                rawResponse = event.finalText ?? this.response.text;
                if (lease.brain.id === 'openrouter-audio') this.clearAudio();
            }
            else if (event.status === 'cancelled') {
                rawResponse = this.response.text;
                if (lease.brain.id !== 'pipeline' && !this.speaking
                    && (event.cancelReason === 'interviewer_barge_in' || event.cancelReason === undefined)) {
                    this.clearBargeInGrace();
                    this.bargeInGrace = this.options.clock.setTimeout(() => {
                        this.bargeInGrace = undefined;
                        this.promote();
                    }, BARGE_IN_GRACE_MS);
                }
            }
            this.response = undefined;
        }
        if (event.type === 'response_silent') {
            if (lease.brain.id === 'openrouter-audio') this.clearAudio();
            this.clearBargeInGrace();
            this.clearResponseTimeout();
            this.missed = 0;
            this.speaking = false;
        }
        const disposition = this.options.onEvent(event, lease.brain.id, lease.model);
        if (event.type === 'interviewer_transcript' && event.final && disposition?.kind !== 'interviewer_already_recorded') {
            // Flux confirms this transcript in the immediately following decision.
            // Draft and final use the same pre-question notebook.
            if (lease.brain.id === 'deepgram-flux') lease.pendingFluxTranscript = event;
            else this.recordInterviewerTurn(event.text, event.at);
        }
        if ((disposition?.kind === 'interviewer_confirmed' || disposition?.kind === 'interviewer_already_recorded')
            && disposition.deferredAnswer !== undefined) {
            this.recordAssistantTurn(disposition.deferredAnswer, disposition.deferredAsk);
        }
        if (event.type === 'decision' && lease.pendingFluxTranscript) {
            const { text, at } = lease.pendingFluxTranscript;
            lease.pendingFluxTranscript = undefined;
            this.recordInterviewerTurn(text, at);
        }
        if (rawResponse !== undefined) {
            if (disposition?.kind === 'answer' || disposition?.kind === 'ask') {
                this.recordAssistantTurn(disposition.text, disposition.kind === 'ask');
            } else if (!disposition) {
                this.recordAnswer(rawResponse);
            }
        }
        if (event.type === 'response_done' || event.type === 'response_silent') this.promote();
    }

    private recordAnswer(text: string): void {
        const parser = createResponseParser();
        const parts = [...parser.push(text), ...parser.finish()];
        const kind = parts.find(part => part.type === 'kind')?.kind;
        if (kind === 'answer' || kind === 'ask') {
            const answer = parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
            this.options.notebook.record({ role: 'assistant', text: answer, at: this.options.clock.now() }, kind === 'ask');
        }
    }

    private ready(lease: Lease): void {
        const id = lease.brain.id;
        lease.readyAt = this.options.clock.now();
        this.flushExternalHistory(lease);
        const began = this.rolloverAt;
        if (began !== undefined) {
            const rollover = { brain: id, reason: lease.reason, elapsedMs: this.options.clock.now() - began };
            console.log('[LiveBrain:supervisor] rollover', rollover);
            this.options.onRollover?.(rollover);
            this.rolloverAt = undefined;
        }
        const audio = this.audio;
        if (id === 'deepgram-flux') {
            console.log('[LiveBrain:supervisor] audio replay', {
                brain: id, bufferedMs: this.audioSamples / 16, startupMs: lease.readyAt - lease.since,
            });
        }
        this.clearAudio();
        this.resetOpenRouterTurn();
        if (id === 'openrouter-audio') {
            // Replayed audio does not pass through pushAudio. Seed it as preroll
            // so the turn it opens stays replayable if OpenRouter fails too.
            this.preroll = [...audio];
            this.prerollSamples = this.audioSamplesOf(audio);
        }
        for (const chunk of audio) lease.brain.pushInterviewerAudio(chunk, 16_000);
        for (const candidate of this.candidates.splice(0)) {
            if (candidate.at >= this.quoteAfter) lease.brain.addCandidateText(candidate.text, candidate.at);
        }
        if (this.rollover !== undefined) this.options.clock.clearTimeout(this.rollover);
        if (id !== 'pipeline' && id !== 'openrouter-audio') this.rollover = this.options.clock.setTimeout(() => {
            if (this.active !== lease || this.standby) return;
            this.rolloverAt = this.options.clock.now();
            if (lease.groundingKey !== this.options.groundingKey?.() || !lease.brain.requestSessionRollover?.(30_000)) this.prepareFresh(lease, 30_000, 'scheduled');
        }, ROLLOVER_MS[id]);
    }

    private prepareFresh(lease: Lease, inMs: number, reason: string): void {
        if (this.standby) return;
        this.standby = this.create(lease.brain.id, reason);
        if (!this.standby) return;
        console.log('[LiveBrain:supervisor] rollover setup', { brain: lease.brain.id, reason, inMs });
        this.forceHandoff = false;
        this.deadline = this.options.clock.setTimeout(() => {
            this.forceHandoff = true;
            this.promote();
        }, Math.max(0, inMs - 1_000));
        this.launch(this.standby);
    }

    private promote(force = false): void {
        const replacement = this.standby;
        if (!replacement?.ready || (!force && !this.forceHandoff && (this.response || this.externalWriting || this.speaking || this.bargeInGrace !== undefined) && this.active?.ready)) return;
        if (replacement.groundingKey !== this.options.groundingKey?.() && !force && !this.forceHandoff && this.groundingDiscards < 3) {
            this.groundingDiscards++;
            this.standby = undefined;
            if (this.deadline !== undefined) {
                this.options.clock.clearTimeout(this.deadline);
                this.deadline = undefined;
            }
            this.forceHandoff = false;
            this.release(replacement, 'context_changed', 'standby');
            if (!this.stopped && this.active) this.prepareFresh(this.active, 30_000, 'context_changed');
            else if (!this.stopped) this.select('context_changed', replacement.brain.id);
            return;
        }
        const seeded = replacement.seeded ?? [];
        const history = this.options.notebook.recentTurns().filter(
            turn => !seeded.some(before => before.at === turn.at && before.role === turn.role && before.text === turn.text),
        );
        const projectedHistory = this.options.notebook.projectHistory(undefined, replacement.seededHistory);
        const historyText = projectedHistory?.text ?? renderRecentTurns(history);
        if (replacement.brain.id === 'amazon-sonic' && projectedHistory
            && projectedHistory.externalRevision > replacement.externalHistoryRevision) {
            this.standby = undefined;
            if (this.deadline !== undefined) this.options.clock.clearTimeout(this.deadline);
            this.deadline = undefined;
            this.release(replacement, 'history_stale', 'standby');
            if (this.active) this.prepareFresh(this.active, 30_000, 'shared_history');
            return;
        }
        if (historyText && !(replacement.brain.id === 'amazon-sonic' && projectedHistory) && !replacement.brain.addHistoryContext
            && !force && !this.forceHandoff && this.missedTurnsDiscards < 1) {
            this.missedTurnsDiscards++;
            this.standby = undefined;
            if (this.deadline !== undefined) {
                this.options.clock.clearTimeout(this.deadline);
                this.deadline = undefined;
            }
            this.forceHandoff = false;
            this.release(replacement, 'missed_turns', 'standby');
            if (!this.stopped && this.active) this.prepareFresh(this.active, 30_000, 'missed_turns');
            else if (!this.stopped) this.select('missed_turns', replacement.brain.id);
            return;
        }
        const previous = this.active;
        const detachReason = this.forceHandoff ? 'forced_rollover' : 'rollover';
        console.log('[LiveBrain:supervisor] promote', { from: previous?.brain.id, to: replacement.brain.id, reason: detachReason });
        this.missedTurnsDiscards = 0;
        this.groundingDiscards = 0;
        this.finishActiveResponse(previous, 'cancelled', 'rollover');
        this.active = replacement;
        this.standby = undefined;
        this.speaking = false;
        this.clearTimers();
        this.release(previous, detachReason, 'active');
        if (replacement.brain.addHistoryContext) {
            replacement.brain.addHistoryContext(historyText);
            this.candidates = [];
        }
        if (projectedHistory) {
            replacement.historyRevision = projectedHistory.revision;
            replacement.externalHistoryRevision = projectedHistory.externalRevision;
        }
        if (replacement.brain.id === 'amazon-sonic') replacement.pendingExternalHistory.clear();
        replacement.seeded = undefined;
        replacement.seededHistory = undefined;
        this.ready(replacement);
        this.options.onEvent({ type: 'status', status: 'ready' }, replacement.brain.id, replacement.model);
    }

    private fail(lease: Lease, reason: string, retryFresh = false): void {
        console.log('[LiveBrain:supervisor] fail', {
            brain: lease.brain.id, reason, role: lease === this.active ? 'active' : lease === this.standby ? 'standby' : 'stale',
        });
        if (lease === this.standby) {
            this.standby = undefined;
            this.release(lease, reason, 'standby');
            if (!this.active) {
                this.rolloverAt = undefined;
                this.select(reason, lease.brain.id);
            }
            return;
        }
        if (lease !== this.active) return;
        this.finishActiveResponse(lease, 'failed');
        this.resetOpenRouterTurn();
        this.active = undefined;
        this.speaking = false;
        this.missed = 0;
        this.latestSpeechStop = undefined;
        this.clearTimers();
        this.release(lease, reason, 'active');
        if (this.standby) {
            if (reason !== 'auth' && reason !== 'quota') {
                this.promote(true);
                return;
            }
            const standby = this.standby;
            this.standby = undefined;
            this.release(standby, reason, 'standby');
        }
        if (retryFresh && lease.brain.id === 'amazon-sonic'
            && lease.readyAt !== undefined
            && this.options.clock.now() - lease.readyAt >= REALTIME_READY_RESET_MS) {
            this.retriedFresh.delete('amazon-sonic');
        }
        if (retryFresh && !this.retriedFresh.has(lease.brain.id)) {
            this.retriedFresh.add(lease.brain.id);
            const fresh = this.create(lease.brain.id, 'resumption_failed');
            if (fresh) {
                this.rolloverAt ??= this.options.clock.now();
                this.active = fresh;
                this.launch(fresh);
                return;
            }
        }
        this.rolloverAt = undefined;
        this.select(reason, lease.brain.id);
    }

    private finishActiveResponse(
        lease: Lease | undefined,
        status: 'cancelled' | 'failed',
        cancelReason?: 'interviewer_barge_in' | 'manual' | 'rollover' | 'context_revoked',
    ): void {
        if (lease && this.response) this.options.onEvent({
            type: 'response_done', responseId: this.response.id, status,
            ...(cancelReason ? { cancelReason } : {}),
        }, lease.brain.id, lease.model);
        this.response = undefined;
    }

    private release(lease?: Lease, reason = 'released', role: 'active' | 'standby' = 'active'): void {
        if (!lease) return;
        lease.unsubscribe?.();
        lease.controller.abort();
        this.options.onLeaseDetached?.({ brain: lease.brain, model: lease.model }, reason, role);
        void lease.brain.stop().catch(() => { });
    }

    private clearAudio(): void { this.audio = []; this.audioSamples = 0; }
    private audioSamplesOf(chunks: Int16Array[]): number { return chunks.reduce((sum, chunk) => sum + chunk.length, 0); }
    private resetOpenRouterTurn(): void { this.openRouterTurnOpen = false; this.preroll = []; this.prerollSamples = 0; }
    private clearResponseTimeout(): void {
        if (this.responseTimeout !== undefined) this.options.clock.clearTimeout(this.responseTimeout);
        this.responseTimeout = undefined;
    }
    private clearBargeInGrace(): void {
        if (this.bargeInGrace !== undefined) this.options.clock.clearTimeout(this.bargeInGrace);
        this.bargeInGrace = undefined;
    }

    private clearTimers(): void {
        this.clearBargeInGrace();
        this.clearResponseTimeout();
        if (this.rollover !== undefined) this.options.clock.clearTimeout(this.rollover);
        if (this.deadline !== undefined) this.options.clock.clearTimeout(this.deadline);
        this.rollover = this.deadline = undefined;
    }
}

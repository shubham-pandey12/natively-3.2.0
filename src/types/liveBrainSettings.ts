import type { LiveBrainExplicitReasoningEffort, LiveBrainReasoningEffort } from './liveBrainReasoning';
export * from './liveBrainReasoning';

export type LiveBrainKeyProvider = 'gemini-live' | 'openai-realtime' | 'elevenlabs-realtime' | 'deepgram-voice-agent' | 'deepgram-flux' | 'openrouter-audio';
export type LiveBrainProvider = LiveBrainKeyProvider | 'amazon-sonic' | 'pipeline';
export type LiveBrainPromptVariant = 'full' | 'trimmed';
export type DeepgramThinkMode = 'managed' | 'byo';
export type DeepgramManagedProvider = 'open_ai' | 'anthropic' | 'google' | 'nvidia';
export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-3.1-flash-live-preview';
export const DEFAULT_OPENAI_REALTIME_MODEL = 'gpt-realtime-2.1';
export const DEFAULT_ELEVENLABS_REALTIME_MODEL = 'eleven_realtime_v1_mini';
export const DEFAULT_DEEPGRAM_VOICE_AGENT_THINK_PROVIDER: DeepgramManagedProvider = 'open_ai';
export const DEFAULT_DEEPGRAM_VOICE_AGENT_THINK_MODEL = 'gpt-4o-mini';
export const DEFAULT_DEEPGRAM_FLUX_MODEL = 'flux-general-multi';
export const DEFAULT_OPENROUTER_AUDIO_MODEL = 'qwen/qwen3.8-omni-flash';
/** OpenRouter models offered for Live Brain, in display order. OpenRouter has no
 *  realtime API, so each turn waits for a full reply: only fast flash/omni models
 *  that take audio and return text belong here. Pro/reasoning models, routers
 *  (openrouter/auto), free/preview tiers and audio-output models are left out. */
export const OPENROUTER_AUDIO_MODELS: readonly string[] = [
    DEFAULT_OPENROUTER_AUDIO_MODEL,
    'google/gemini-3.8-flash',
    'google/gemini-3.7-flash',
    'google/gemini-3.6-flash',
    'google/gemini-3.5-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'xiaomi/mimo-v2.6-flash',
    'mistralai/voxtral-small-24b-2507',
    'thinkingmachines/inkling-small',
];
export const DEFAULT_AMAZON_SONIC_MODEL = 'amazon.nova-2-5-sonic';
export const AMAZON_SONIC_REGIONS = ['us-east-1', 'us-west-2', 'eu-north-1', 'ap-northeast-1'] as const;
export const AMAZON_SONIC_MODELS = [
    { id: DEFAULT_AMAZON_SONIC_MODEL, label: 'Nova 2.5 Sonic' },
    { id: 'amazon.nova-2-sonic-v1:0', label: 'Nova 2 Sonic' },
] as const;

export interface FluxAiRouteStatus {
    provider: string;
    providerLabel: string;
    model: string;
    modelId?: string;
    configured: boolean;
    reason?: string;
}

export interface FluxAiRouteTestStatus extends FluxAiRouteStatus {
    replied: boolean;
    detail: string;
}

export interface DeepgramByoOption {
    id: string;
    label: string;
    configured: boolean;
    defaultModel?: string;
    customUrl?: string;
}

export interface DeepgramSettingsConfig {
    thinkMode: DeepgramThinkMode;
    managedProvider: DeepgramManagedProvider;
    managedModel: string;
    byoKeyProvider: string;
    byoModel?: string;
    byoRecommendedModels: LiveBrainModel[];
    byoCustomUrl: string;
    byoHasCustomHeader: boolean;
    byoOptions: DeepgramByoOption[];
}

export interface LiveBrainConfig {
    provider: LiveBrainProvider;
    hasKey: boolean;
    hasDedicatedKey: boolean;
    maskedSuffix: string | null;
    useAiProvidersKey: boolean;
    usingAiProvidersKey: boolean;
    /** Where the key in use comes from. 'env' is .env, in development builds only.
     *  'ai-providers' is the vendor's existing Natively key (AI Providers for
     *  Gemini/OpenAI; Speech Provider for ElevenLabs/Deepgram). */
    keySource: 'dedicated' | 'env' | 'ai-providers' | null;
    model: string;
    promptVariant: LiveBrainPromptVariant | null;
    reasoningEffort?: LiveBrainReasoningEffort;
    /** True when the effective effort is the automatic default, rather than a saved choice. */
    reasoningEffortDefaulted?: boolean;
    supportedReasoningEfforts?: readonly LiveBrainExplicitReasoningEffort[];
    deepgram?: DeepgramSettingsConfig;
    fluxAiRoute?: FluxAiRouteStatus;
    sonicRegion?: string;
    available?: boolean;
    meetingActive?: boolean;
}

export type LiveBrainOptions =
    | { provider: LiveBrainKeyProvider; model: string }
    | { provider: LiveBrainKeyProvider; useAiProvidersKey: boolean }
    | { provider: Exclude<LiveBrainProvider, 'pipeline'>; reasoningEffort: LiveBrainReasoningEffort }
    | { provider: 'amazon-sonic'; region: string; model: string }
    | {
        provider: 'deepgram-voice-agent';
        thinkMode?: DeepgramThinkMode;
        managedProvider?: DeepgramManagedProvider;
        managedModel?: string;
        byoKeyProvider?: string;
        byoModel?: string;
        byoCustomUrl?: string;
        byoCustomHeader?: string;
    }
    | { promptVariant: LiveBrainPromptVariant };

export type LiveBrainSettingsResult = {
    success: boolean;
    error?: string;
    message?: string;
    fluxResult?: {
        connected: boolean;
        detail: string;
        aiRoute: FluxAiRouteTestStatus;
    };
};

export interface LiveBrainModel { id: string; label: string; description?: string }
export type LiveBrainModelsResult = { success: boolean; models: LiveBrainModel[]; error?: string };

export interface LiveBrainSettingsApi {
    getLiveBrainEnabled(): Promise<boolean>;
    setLiveBrainEnabled(enabled: boolean): Promise<LiveBrainSettingsResult>;
    getLiveBrainConfig(): Promise<LiveBrainConfig>;
    setLiveBrainProvider(provider: LiveBrainProvider): Promise<LiveBrainSettingsResult>;
    setLiveBrainKey(payload: { provider: LiveBrainKeyProvider; apiKey: string }): Promise<LiveBrainSettingsResult>;
    setLiveBrainOptions(options: LiveBrainOptions): Promise<LiveBrainSettingsResult>;
    testLiveBrainConnection(): Promise<LiveBrainSettingsResult>;
    listLiveBrainModels(): Promise<LiveBrainModelsResult>;
}

export declare const REVEAL_FALLBACK_MS: number;
export declare function requestRevealFrame(
  callback: (ts: number) => void,
  env?: {
    raf?: (cb: (ts: number) => void) => number;
    caf?: (id: number) => void;
    setTimer?: (cb: () => void, ms: number) => unknown;
    clearTimer?: (id: any) => void;
    now?: () => number;
  },
): number;
export declare function cancelRevealFrame(handle: number | null | undefined): void;

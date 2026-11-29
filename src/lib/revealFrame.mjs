// src/lib/revealFrame.mjs
//
// The answer reveal ticker painted only from requestAnimationFrame. Chromium
// stops frame callbacks while it considers a window hidden: minimized, fully
// covered (Windows native occlusion), on another Space or behind a fullscreen
// app (macOS). The overlay then kept the answer text invisible, and the final
// answer waited for a reveal that never moved, until a 10+ second finalize net
// fired (reproduced 2026-11-29 by replaying a live Live Brain event sequence:
// 2.0 s with the window visible, ~9 s with it hidden).
//
// requestRevealFrame schedules BOTH a frame and a short timer and runs the
// callback once, from whichever fires first, cancelling the other. While the
// window is visible the frame wins and nothing changes; while frames are
// paused the timer keeps the reveal moving. Timers are not throttled here
// (backgroundThrottling: false and --disable-background-timer-throttling).

export const REVEAL_FALLBACK_MS = 100;

let nextHandle = 1;
const pending = new Map();

/**
 * @param {(ts: number) => void} callback
 * @param {{ raf?: typeof requestAnimationFrame, caf?: typeof cancelAnimationFrame, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, now?: () => number }} [env]
 * @returns {number} handle for cancelRevealFrame
 */
export function requestRevealFrame(callback, env = {}) {
  const raf = env.raf ?? globalThis.requestAnimationFrame?.bind(globalThis);
  const caf = env.caf ?? globalThis.cancelAnimationFrame?.bind(globalThis);
  const setTimer = env.setTimer ?? globalThis.setTimeout.bind(globalThis);
  const clearTimer = env.clearTimer ?? globalThis.clearTimeout.bind(globalThis);
  const now = env.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
  const handle = nextHandle++;
  const entry = { frameId: null, timerId: null, caf, clearTimer };
  const run = (ts) => {
    if (!pending.has(handle)) return;
    pending.delete(handle);
    if (entry.frameId !== null && caf) caf(entry.frameId);
    if (entry.timerId !== null) clearTimer(entry.timerId);
    callback(ts);
  };
  pending.set(handle, entry);
  if (raf) entry.frameId = raf((ts) => run(ts));
  entry.timerId = setTimer(() => run(now()), REVEAL_FALLBACK_MS);
  return handle;
}

/** Cancels a pending requestRevealFrame. Unknown or already-run handles are ignored. */
export function cancelRevealFrame(handle) {
  const entry = pending.get(handle);
  if (!entry) return;
  pending.delete(handle);
  if (entry.frameId !== null && entry.caf) entry.caf(entry.frameId);
  if (entry.timerId !== null) entry.clearTimer(entry.timerId);
}

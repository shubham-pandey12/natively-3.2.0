import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestRevealFrame, cancelRevealFrame, REVEAL_FALLBACK_MS } from '../revealFrame.mjs';

function fakeEnv() {
  const frames = new Map(); const timers = new Map(); let id = 0;
  return {
    frames, timers,
    raf: (cb) => { frames.set(++id, cb); return id; },
    caf: (i) => frames.delete(i),
    setTimer: (cb, ms) => { timers.set(++id, { cb, ms }); return id; },
    clearTimer: (i) => timers.delete(i),
    now: () => 1234,
    fireFrame(ts) { const [[i, cb]] = [...frames]; frames.delete(i); cb(ts); },
    fireTimer() { const [[i, t]] = [...timers]; timers.delete(i); t.cb(); },
  };
}

test('visible window: the frame runs the callback once and cancels the backup timer', () => {
  const env = fakeEnv(); const calls = [];
  requestRevealFrame((ts) => calls.push(ts), env);
  assert.equal(env.timers.size, 1);
  assert.equal([...env.timers.values()][0].ms, REVEAL_FALLBACK_MS);
  env.fireFrame(16);
  assert.deepEqual(calls, [16]);
  assert.equal(env.timers.size, 0);
});

test('hidden window (frames paused): the backup timer runs the callback and cancels the frame', () => {
  const env = fakeEnv(); const calls = [];
  requestRevealFrame((ts) => calls.push(ts), env);
  env.fireTimer();
  assert.deepEqual(calls, [1234]);
  assert.equal(env.frames.size, 0);
});

test('cancel stops both; a cancelled or finished handle is ignored', () => {
  const env = fakeEnv(); const calls = [];
  const h = requestRevealFrame(() => calls.push('x'), env);
  cancelRevealFrame(h);
  assert.equal(env.frames.size + env.timers.size, 0);
  cancelRevealFrame(h);
  cancelRevealFrame(null);
  assert.deepEqual(calls, []);
});

test('no requestAnimationFrame at all (e.g. a worker or test): the timer still drives it', () => {
  const env = fakeEnv(); const calls = [];
  requestRevealFrame((ts) => calls.push(ts), { ...env, raf: undefined, caf: undefined });
  env.fireTimer();
  assert.deepEqual(calls, [1234]);
});

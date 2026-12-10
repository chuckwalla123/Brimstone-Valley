import assert from 'node:assert/strict';
import { executeRound } from './src/battleEngine.js';
import { makeEmptyMain, makeReserve } from './shared/gameLogic.js';

const p1Board = makeEmptyMain('player1');
const p2Board = makeEmptyMain('player2');
p1Board[0] = {
  ...p1Board[0],
  hero: { id: 'test-frenzy', name: 'Frenzy Test', health: 20, armor: 0, speed: 0, energy: 0, spells: {} },
  currentHealth: 20,
  currentEnergy: 0,
  _passives: [{ name: 'Frenzy' }],
  effects: [{ name: 'Test damage', pulse: { type: 'damage', value: 1 }, duration: 2 }],
};
p2Board[0] = {
  ...p2Board[0],
  hero: { id: 'test-opponent', name: 'Opponent', health: 20, armor: 0, speed: 0, energy: 0, spells: {} },
  currentHealth: 20,
  currentEnergy: 0,
};
const state = { p1Board, p2Board, p1Reserve: makeReserve('player1'), p2Reserve: makeReserve('player2') };
const options = { castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0, quiet: true };
const originalSetTimeout = globalThis.setTimeout;
const delays = [];
globalThis.setTimeout = (callback, delay, ...args) => {
  delays.push(delay);
  return setImmediate(callback, ...args);
};
try {
  const normal = await executeRound(state, options);
  assert.ok(delays.includes(800), 'normal combat should wait for the Frenzy animation');
  delays.length = 0;
  const headless = await executeRound(state, { ...options, skipAnimationDelays: true });
  assert.deepEqual(delays, [], 'headless combat should not schedule animation waits');
  assert.deepEqual(headless, normal, 'skipping animation waits must not change battle outcomes');
} finally {
  globalThis.setTimeout = originalSetTimeout;
}
console.log('Headless battle delay test passed');

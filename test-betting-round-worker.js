import assert from 'node:assert/strict';
import { runBettingRoundInWorker } from './server/bettingMode.js';

function makeHero(id, name) {
  return {
    id,
    name,
    health: 15,
    armor: 0,
    speed: 5,
    energy: 0,
    spellPower: 0,
    spells: {
      front: { id: 'basicAttack', cost: 1, casts: 1 },
      middle: { id: 'basicAttack', cost: 1, casts: 1 },
      back: { id: 'basicAttack', cost: 1, casts: 1 }
    }
  };
}

function makeBoard(player, hero) {
  return Array.from({ length: 9 }, (_, index) => ({
    id: `${player}-main-${index}`,
    player,
    index,
    type: 'main',
    hero: index === 0 ? hero : null
  }));
}

const input = {
  round: 1,
  p1Main: makeBoard('player1', makeHero('worker-p1', 'Worker P1')),
  p2Main: makeBoard('player2', makeHero('worker-p2', 'Worker P2')),
  p1Reserve: [],
  p2Reserve: [],
  priorityPlayer: 'player1',
  lastCastActionBySide: null
};

const completed = await runBettingRoundInWorker(input, { timeoutMs: 5_000 });
assert.ok(completed.result?.state, 'the worker should return the completed round state');
assert.equal(completed.movementSteps.length, 0, 'round one should not include movement steps');

await assert.rejects(
  () => runBettingRoundInWorker(input, {
    timeoutMs: 100,
    workerUrl: new URL('./server/test-betting-round-worker-stall.js', import.meta.url)
  }),
  (error) => error?.code === 'BETTING_ROUND_WORKER_TIMEOUT'
);

console.log('Betting round worker regression passed');

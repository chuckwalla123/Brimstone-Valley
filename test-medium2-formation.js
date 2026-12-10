import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { repairMediumAI2PickPlacement } from './src/ai/mediumAI2Formation.js';

const board = (length) => Array.from({ length }, () => ({ hero: null }));
const state = { p1Main: board(9), p1Reserve: board(2), p2Main: board(9), p2Reserve: board(2) };
const warrior = HEROES.find((entry) => entry.id === 'warriorID');
const best = { hero: warrior, slotType: 'main', slotIndex: 4 };
const ledger = (next) => (next.p2Main[4]?.hero ? 10 : next.p2Main[3]?.hero ? 9 : 0);
const placedAt = (candidate) => candidate.p2Main.findIndex((tile) => tile?.hero);

const moved = await repairMediumAI2PickPlacement(best, [warrior], state, [], {
  scoreRoster: ledger,
  scoreStates: async (states) => states.map((candidate) => (placedAt(candidate) === 3 ? 1 : 0)),
});
assert.equal(moved.slotIndex, 3, 'simulation prefers the near-equal slot that wins');

const kept = await repairMediumAI2PickPlacement(best, [warrior], state, [], {
  scoreRoster: ledger,
  scoreStates: async (states) => states.map(() => 0),
});
assert.equal(kept.slotIndex, 4, 'ties keep the ledger placement');

const tooCostly = await repairMediumAI2PickPlacement(best, [warrior], state, [], {
  scoreRoster: ledger,
  scoreStates: async (states) => states.map((candidate) => (placedAt(candidate) === 3 ? 1 : 0)),
  tolerance: 0.5,
});
assert.equal(tooCostly.slotIndex, 4, 'placements outside the ledger tolerance are not simulated');
console.log('MediumAI2 formation repair tests passed');

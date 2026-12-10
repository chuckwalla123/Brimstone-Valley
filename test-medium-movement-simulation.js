import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { deepClone } from './shared/gameLogic.js';
import { indexToRow } from './src/targeting.js';
import {
  buildEasyAIPlusMovementCandidates,
  compareMovesDeterministically,
  makeEasyAIPlusMovementDecision,
} from './src/ai/training/easyAIPlusTeacher.js';
import { selectMediumMovementCandidates, simulateMediumMovement } from './src/ai/mediumMovementSimulation.js';
import { makeMovementDecision } from './src/ai/mediumAI.js';

const board = (size) => Array.from({ length: size }, () => ({ hero: null, effects: [] }));
const tile = (id) => {
  const hero = deepClone(HEROES.find((entry) => entry.id === id));
  assert(hero, `Missing hero ${id}`);
  return { hero, currentHealth: hero.health, currentArmor: hero.armor, currentEnergy: hero.energy, effects: [] };
};
const state = {
  p1Main: board(9), p1Reserve: board(2), p2Main: board(9), p2Reserve: board(2),
  priorityPlayer: 'player1', roundNumber: 5, lastCastActionBySide: { p1: { spellId: 'previous' } }, gameMode: 'classic',
};
state.p2Main[0] = tile('witchDoctorID');
state.p2Main[1] = tile('warriorID');
state.p2Reserve[0] = tile('clericID');
state.p1Main[2] = tile('warriorID');
const original = deepClone(state);
const phase = { sequence: ['p1', 'p2', 'p2', 'p1'], index: 1 };
const groups = selectMediumMovementCandidates(state, phase);
assert.equal(groups.length, 3);
const ranked = buildEasyAIPlusMovementCandidates(state.p2Main, state.p2Reserve, state.p1Main, state.p1Reserve, { opponentHasLastMove: true });
const getSpell = (hero, token) => {
  if (token.startsWith('p2Reserve:')) return null;
  const row = indexToRow(Number(token.split(':')[1]), 'p2');
  const data = hero.spells[['front', 'middle', 'back'][row]];
  return data?.spell || data?.id || null;
};
for (const group of groups) {
  const source = group[0].sourceId;
  const [prefix, index] = source.split(':');
  const hero = (prefix === 'p2' ? state.p2Main : state.p2Reserve)[Number(index)].hero;
  const base = ranked.find((entry) => entry.sourceId === entry.destinationId);
  const possible = ranked.filter((entry) => entry.sourceId === source && entry.sourceId !== entry.destinationId);
  possible.push({ ...base, sourceId: source, destinationId: source });
  possible.sort(compareMovesDeterministically);
  assert.equal(group[0].destinationId, possible[0].destinationId);
  const firstSpell = getSpell(hero, group[0].destinationId);
  const second = possible.find((entry) => getSpell(hero, entry.destinationId) !== firstSpell);
  assert.equal(group[1]?.destinationId, second?.destinationId);
}
assert.equal(selectMediumMovementCandidates(state, phase, ['witchDoctorID']).length, 2);

let calls = [];
const executeBattle = async (input) => {
  calls.push({ priority: input.priorityPlayer, round: input.roundNumber, last: input.lastCastActionBySide });
  return { ...input, priorityPlayer: input.priorityPlayer, lastCastActionBySide: { p2: { spellId: 'next' } }, winner: 'player2' };
};
const moves = [];
const decideMove = (current, side, currentPhase) => {
  moves.push(`${side}:${currentPhase.index}`);
  const index = current[`${side}Main`].findIndex((entry) => entry.hero);
  return { sourceId: `${side}:${index}`, destinationId: `${side}:${index}` };
};
const first = { sourceId: 'p2:0', destinationId: 'p2:0' };
const score = await simulateMediumMovement(state, phase, first, [], { executeBattle, decideMove });
assert(score > 1, 'a win must rank above every nonterminal ECV');
assert.equal(calls.length, 3, 'evaluate all three EasyAI+ opponent responses');
assert.deepEqual(calls.map((entry) => entry.round), [5, 5, 5]);
assert.deepEqual(calls.map((entry) => entry.priority), ['player2', 'player2', 'player2']);
assert.deepEqual(calls[0].last, state.lastCastActionBySide);
assert.deepEqual(state, original, 'rollouts must not mutate the live board');

calls = [];
await simulateMediumMovement(state, phase, first, [], {
  executeBattle: async (input) => {
    calls.push(input.roundNumber);
    return { ...input, priorityPlayer: input.priorityPlayer, winner: null };
  },
  decideMove,
});
assert.deepEqual(calls, [5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8],
  'simulate four rounds for each of the three opponent response branches');

const outcomeScore = async (winner, p2Health, p1Health) => simulateMediumMovement(state, phase, first, [], {
  executeBattle: async (input) => {
    input.p2Board[0].currentHealth = p2Health;
    input.p1Board[2].currentHealth = p1Health;
    return { ...input, winner };
  },
  decideMove,
});
const poorWin = await outcomeScore('player2', 1, 1000);
const richLoss = await outcomeScore('player1', 1000, 1);
const ongoing = await outcomeScore(null, 1000, 1);
assert(poorWin > ongoing, 'a win with poor ECV outranks a nonterminal high-ECV position');
assert(ongoing > richLoss, 'a loss with high ECV ranks below a nonterminal position');
assert.equal(await outcomeScore('draw', 1, 1000), 0);

const realScore = await simulateMediumMovement(state, phase, first);
assert(Number.isFinite(realScore), 'the real battle engine returns a finite ECV');
assert.deepEqual(state, original);

const workers = [];
const savedWorker = globalThis.Worker;
globalThis.Worker = class {
  constructor() { workers.push(this); }
  postMessage(data) {
    this.data = data;
    queueMicrotask(() => this.onmessage({ data: { scores: data.candidates.map((_, index) => workers.indexOf(this) * 10 + index) } }));
  }
  terminate() { this.terminated = true; }
};
try {
  const decision = await makeMovementDecision(state.p2Main, state.p2Reserve, { movementPhase: phase }, state.p1Main, state.p1Reserve, state);
  assert.equal(workers.length, groups.length);
  assert(workers.every((worker) => worker.terminated));
  const best = groups[groups.length - 1].at(-1);
  assert.deepEqual(decision, { sourceId: best.sourceId, destinationId: best.destinationId });
  const fallbackPhase = { sequence: ['p2', 'p1', 'p1', 'p2'], index: 3 };
  const easyAIPlusDecision = makeEasyAIPlusMovementDecision(
    state.p2Main,
    state.p2Reserve,
    state.p1Main,
    state.p1Reserve,
    { movementPhase: fallbackPhase },
  );
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(data) {
      queueMicrotask(() => this.onmessage({
        data: { scores: data.candidates.map((_, index) => -2.98 + (index * 0.01)) },
      }));
    }
    terminate() { this.terminated = true; }
  };
  const fallbackDecision = await makeMovementDecision(
    state.p2Main,
    state.p2Reserve,
    { movementPhase: fallbackPhase },
    state.p1Main,
    state.p1Reserve,
    state,
  );
  assert.deepEqual(
    fallbackDecision,
    easyAIPlusDecision,
    'near-equal simulation scores must fall back to the full EasyAI+ decision',
  );
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage() { queueMicrotask(() => this.onmessage({ data: { error: 'simulation failed' } })); }
    terminate() { this.terminated = true; }
  };
  await assert.rejects(
    makeMovementDecision(state.p2Main, state.p2Reserve, { movementPhase: phase }, state.p1Main, state.p1Reserve, state),
    /simulation failed/,
  );
  assert(workers.every((worker) => worker.terminated), 'failed workers are terminated');
} finally {
  if (savedWorker === undefined) delete globalThis.Worker;
  else globalThis.Worker = savedWorker;
}

console.log('Medium movement simulation tests passed');

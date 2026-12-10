import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HEROES } from './src/heroes.js';
import { getValidDraftSlots } from './src/ai/mediumAI.js';
import { deepClone, makeEmptyMain, makeReserve } from './shared/gameLogic.js';
import { draftQueue, parseOptions, playGame, player1Perspective, runDraft, runMatchup } from './scripts/simulate-medium-vs-easyplus.mjs';

assert.equal(parseOptions(['--opponent', 'medium2']).opponent, 'medium2');
assert.throws(() => parseOptions(['--opponent', 'other']), /Invalid opponent/);

const state = {
  phase: 'draft', step: 0, roundNumber: 0, gameMode: 'classic', priorityPlayer: 'player1',
  availableHeroes: HEROES.filter((hero) => hero && hero.draftable !== false).slice(0, 30).map((hero) => deepClone(hero)),
  bans: [], p1Main: makeEmptyMain('player1'), p1Reserve: makeReserve('player1'),
  p2Main: makeEmptyMain('player2'), p2Reserve: makeReserve('player2'),
  lastCastActionBySide: null,
};
const actions = draftQueue();
const withEffects = structuredClone(state);
withEffects.p1Main[0].effects = [{
  name: 'Soul Link', appliedByBoardName: 'p1Board', appliedByIndex: 2,
  appliedBy: { boardName: 'p1Board', board: 'p1', index: 2 },
}];
withEffects.p2Reserve[0].effects = [{ appliedByBoardName: 'p2Reserve', appliedByIndex: 1 }];
const mirrored = player1Perspective(withEffects, true);
assert.equal(mirrored.p2Main[8].index, 8);
assert.equal(mirrored.p2Main[8].boardName, 'p2Board');
assert.equal(mirrored.p2Main[8].effects[0].appliedByBoardName, 'p2Board');
assert.equal(mirrored.p2Main[8].effects[0].appliedByIndex, 6);
assert.deepEqual(mirrored.p2Main[8].effects[0].appliedBy, { boardName: 'p2Board', board: 'p2', index: 6 });
assert.deepEqual(mirrored.p1Reserve[0].effects[0], { appliedByBoardName: 'p1Reserve', appliedByIndex: 1 });
assert.equal(withEffects.p1Main[0].effects[0].appliedByIndex, 2, 'mirroring must not mutate the game state');
const calls = [];
const movementCalls = [];
const bot = (name) => ({
  makeBanDecision(pool, boards, options) {
    calls.push({ name, options });
    return pool[0];
  },
  makePickDecision(pool, boards, options) {
    calls.push({ name, options });
    const slot = getValidDraftSlots(boards, 'player2')[0];
    return { hero: pool[0], slotType: slot.type, slotIndex: slot.index };
  },
  makeMovementDecision(main, reserve, movement, enemy, enemyReserve, context) {
    movementCalls.push({ name, sequence: movement.movementPhase.sequence, context });
    for (const [prefix, board] of [['p2', main], ['p2Reserve', reserve]]) {
      const index = board.findIndex((tile) => tile?.hero && !tile._dead
        && !(tile.effects || tile.hero.effects || []).some((effect) => effect?.preventMovement));
      if (index >= 0) return { sourceId: `${prefix}:${index}`, destinationId: `${prefix}:${index}` };
    }
    return { sourceId: 'p2:0', destinationId: 'p2:0' };
  },
});
const bots = { medium: bot('medium'), medium2: bot('medium2') };
const players = { player1: 'medium', player2: 'medium2' };
const draft = await runDraft(state, 42, players, bots);
assert.equal(draft.picks.medium.length, 7);
assert.equal(draft.picks.medium2.length, 7);
assert.equal(draft.picks.medium[0].slotIndex, 8, 'mirror Player 1 main-board placement back to the real board');
for (let index = 0; index < actions.length; index += 1) {
  const action = actions[index];
  assert.equal(calls[index].name, players[action.player]);
  const expected = actions.slice(index + 1).map((next) => ({
    ...next,
    player: action.player === 'player1'
      ? (next.player === 'player1' ? 'player2' : 'player1') : next.player,
  }));
  assert.deepEqual(calls[index].options.draftActions, expected,
    'future draft actions must use the current AI’s Player 2 perspective');
}

await playGame({ seed: 42, maxRounds: 2, players, bots });
assert(movementCalls.some((call) => call.name === 'medium'), 'exercise mirrored Player 1 movement');
assert(movementCalls.some((call) => call.name === 'medium2'), 'exercise Player 2 movement');
for (const call of movementCalls) {
  assert.equal(call.context.priorityPlayer, call.sequence[0] === 'p1' ? 'player1' : 'player2',
    'movement priority must use the same perspective as its sequence');
}
const p1Movement = movementCalls.find((call) => call.name === 'medium');
const p2Movement = movementCalls.find((call) => call.name === 'medium2');
assert.equal(p1Movement.context.lastCastActionBySide?.p2?.spellId, p2Movement.context.lastCastActionBySide?.p1?.spellId);
assert.equal(p1Movement.context.lastCastActionBySide?.p1?.spellId, p2Movement.context.lastCastActionBySide?.p2?.spellId);

const directory = await mkdtemp(path.join(tmpdir(), 'brimstone-medium-match-'));
try {
  const output = path.join(directory, 'results.json');
  const options = { games: 4, seed: 42, maxRounds: 3, out: output, opponent: 'medium2' };
  const seen = [];
  const fakeGame = async ({ seed, players: sides }) => {
    seen.push({ seed, players: sides });
    return { seed, outcome: seen.length % 2 ? 'medium' : 'medium2', rounds: 2, picks: {} };
  };
  const report = await runMatchup(options, { playGame: fakeGame });
  assert.deepEqual(seen.map((game) => game.seed), [42, 42, 43, 43]);
  assert.deepEqual(seen.map((game) => game.players.player1), ['medium2', 'medium', 'medium2', 'medium']);
  assert.equal(report.sideBalanced, true);
  assert.equal(report.summary.mediumWins, 2);
  assert.equal(report.summary.medium2Wins, 2);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), report);
  await assert.rejects(runMatchup(options, { playGame: fakeGame }), /EEXIST/,
    'do not overwrite an existing benchmark report');

  const interruptedOutput = path.join(directory, 'interrupted.json');
  const interruptedOptions = { ...options, out: interruptedOutput };
  let count = 0;
  await assert.rejects(runMatchup(interruptedOptions, { playGame: async ({ seed }) => {
    count += 1;
    if (count === 2) throw new Error('test interruption');
    return { seed, outcome: 'draw', rounds: 1, picks: {} };
  } }), /test interruption/);
  const checkpoint = JSON.parse(await readFile(interruptedOutput, 'utf8'));
  assert.equal(checkpoint.summary.games, 1, 'save progress after each completed game');
  assert.equal(checkpoint.sideBalanced, false);
} finally {
  await rm(directory, { recursive: true, force: true });
}
console.log('Medium versus MediumAI2 matchup tests passed');

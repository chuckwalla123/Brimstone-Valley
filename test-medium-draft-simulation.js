import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { deepClone, recomputeModifiers } from './shared/gameLogic.js';
import { indexToRow } from './src/targeting.js';
import {
  buildMediumDraftCandidates,
  applyDraftPick,
  buildMediumDraftBeam,
  buildMediumDraftContinuationChoices,
  completeMediumDraft,
  completeMediumDraftBranches,
  evaluateDraftFormationExposure,
  getMediumDraftBranchWorkerRanges,
  getMediumDraftWorkerCount,
  makePickDecision,
  projectMediumDraftStates,
  repairMediumDraftBeamRootPlacements,
  scoreMediumDraftGroups,
  simulateSeededDraft,
} from './src/ai/mediumAI.js';

const board = (size, side, reserve = false) => Array.from({ length: size }, (_, index) => ({
  hero: null, effects: [], index, boardName: `${side}${reserve ? 'Reserve' : 'Board'}`,
}));
const emptyState = () => ({
  p1Main: board(9, 'p1'), p1Reserve: board(2, 'p1', true),
  p2Main: board(9, 'p2'), p2Reserve: board(2, 'p2', true),
});
const hero = (id) => {
  const found = HEROES.find((entry) => entry.id === id);
  assert(found, `Missing hero ${id}`);
  return deepClone(found);
};
const place = (boardTiles, index, id) => {
  boardTiles[index] = { ...boardTiles[index], hero: hero(id) };
};

const elementalistPick = applyDraftPick(emptyState(), 'player2', hero('elementalistID'), { index: 1, type: 'main' });
assert.equal(elementalistPick.p2Main[1].hero._startingRow, 'middle');
recomputeModifiers(elementalistPick.p2Main[1]);
assert.equal(elementalistPick.p2Main[1].currentSpeed, 4, 'simulated draft preserves the middle-row speed bonus');

const queenAttack = emptyState();
place(queenAttack.p1Main, 1, 'queenID');
const tyrannyExposure = [];
for (const index of [0, 2, 6, 8]) {
  place(queenAttack.p2Main, index, 'warriorID');
  tyrannyExposure.push(evaluateDraftFormationExposure(queenAttack, 'player2'));
}
assert.deepEqual(tyrannyExposure, [0, 5, 12, 21],
  'Tyranny includes target-count amplification in existing formation repair');

for (const [attacker, position, vulnerable, safe] of [
  ['lancerID', 1, [0, 1], [0, 3]],
  ['warriorID', 1, [0, 3], [0, 1]],
  ['alchemistID', 0, [0, 1], [0, 3]],
]) {
  const state = emptyState();
  place(state.p1Main, position, attacker);
  vulnerable.forEach((index) => place(state.p2Main, index, 'warriorID'));
  const clustered = evaluateDraftFormationExposure(state, 'player2');
  state.p2Main = board(9, 'p2');
  safe.forEach((index) => place(state.p2Main, index, 'warriorID'));
  const separated = evaluateDraftFormationExposure(state, 'player2');
  assert(clustered > separated, `${attacker} should threaten its actual multiple targets`);
}

const state = emptyState();
place(state.p1Main, 4, 'poisonMageID');
place(state.p1Main, 0, 'paladinID');
const pool = ['warriorID', 'dragonID', 'behemothID', 'titanID', 'demonID', 'ironGolemID', 'rockGolemID', 'darkKnightID']
  .map(hero);
const originalState = deepClone(state);
const groups = buildMediumDraftCandidates(pool, state);
assert.equal(groups.length, 7, 'evaluate the top seven EasyAI+ hero-and-slot candidates');
assert(groups.every((group) => group.length === 1), 'each candidate must be one exact hero placement');
assert.deepEqual(state, originalState);

const duplicateSpellGroups = buildMediumDraftCandidates([hero('behemothID')], emptyState());
assert.equal(duplicateSpellGroups.length, 4,
  'evaluate Behemoth once per active row spell plus once in reserve, not once per column');
assert.equal(
  new Set(duplicateSpellGroups.map(([choice]) => (
    choice.slotType === 'reserve'
      ? `reserve:${choice.hero.id}`
      : choice.hero.spells[['front', 'middle', 'back'][indexToRow(choice.slotIndex, 'p2')]].id
  ))).size,
  duplicateSpellGroups.length,
  'normal draft candidates must activate distinct spells',
);

const utilityPool = [
  ...pool,
  hero('priestID'),
  hero('palaceGuardID'),
  hero('thiefID'),
];
const utilityState = emptyState();
place(utilityState.p1Main, 4, 'blacksmithID');
const utilityGroups = buildMediumDraftCandidates(utilityPool, utilityState);
const utilityChoices = utilityGroups.map(([choice]) => choice);
assert(utilityGroups.length >= 10, 'add every removal hero to the seven EasyAI+ choices');
assert.equal(new Set(utilityChoices.map((choice) => `${choice.hero.id}:${choice.slotType}:${choice.slotIndex}`)).size, utilityChoices.length,
  'utility candidates must not duplicate an existing hero-and-slot candidate');
assert(utilityChoices.some((choice) => choice.hero.id === 'priestID' && choice.slotType === 'main'
  && [1, 2, 4, 5, 7, 8].includes(choice.slotIndex)),
  'include Priest in either its Cleanse row or preferred energy-charge row');
assert(utilityChoices.some((choice) => choice.hero.id === 'palaceGuardID'),
  'include Palace Guard as a buff-removal candidate');
assert(utilityChoices.some((choice) => choice.hero.id === 'thiefID' && choice.slotType === 'main'
  && [1, 4, 7].includes(choice.slotIndex)),
  'include Thief in Pilfer’s middle row after Blacksmith applies a buff');

const projected = projectMediumDraftStates(emptyState(), pool.slice(0, 5), [
  { type: 'pick', player: 'player2' },
  { type: 'ban', player: 'player2' },
  { type: 'pick', player: 'player1' },
]);
assert(projected.length > 0);
for (const scenario of projected) {
  const p1 = [...scenario.p1Main, ...scenario.p1Reserve].filter((tile) => tile?.hero);
  const p2 = [...scenario.p2Main, ...scenario.p2Reserve].filter((tile) => tile?.hero);
  assert.equal(p1.length, 1);
  assert.equal(p2.length, 1);
  assert.notEqual(p1[0].hero.id, p2[0].hero.id);
  assert.notEqual(p1[0].hero.id, 'behemothID', 'projected ban removes the highest-base-stat hero');
}
const snake = projectMediumDraftStates(emptyState(), pool.slice(0, 3), [
  { type: 'pick', player: 'player2' },
  { type: 'pick', player: 'player2' },
]);
assert.equal(snake[0].p1Main.filter((tile) => tile?.hero).length, 0);
assert.equal([...snake[0].p2Main, ...snake[0].p2Reserve].filter((tile) => tile?.hero).length, 2);

const rolloutState = emptyState();
const rolloutPool = ['warriorID', 'clericID', 'darkKnightID', 'titanID'].map(hero);
const rollout = completeMediumDraft(rolloutState, rolloutPool, [
  { type: 'ban', player: 'player1' },
  { type: 'pick', player: 'player1' },
  { type: 'pick', player: 'player2' },
]);
assert.equal(rollout.pool.length, 1, 'complete the remaining ban and every remaining pick');
assert.equal([...rollout.state.p1Main, ...rollout.state.p1Reserve].filter((tile) => tile?.hero).length, 1);
assert.equal([...rollout.state.p2Main, ...rollout.state.p2Reserve].filter((tile) => tile?.hero).length, 1);
assert.deepEqual(rolloutState, emptyState(), 'draft rollout must not mutate the live boards');

const movementRolloutState = emptyState();
place(movementRolloutState.p1Main, 0, 'warriorID');
place(movementRolloutState.p2Main, 0, 'warriorID');
let movementCalls = 0;
let battleInput = null;
await simulateSeededDraft(movementRolloutState, 1103, 'player2', {
  decideMovement: (movementState, player) => {
    movementCalls += 1;
    if (player === 'player2' && movementCalls === 1) {
      return { sourceId: 'p2:0', destinationId: 'p2:1' };
    }
    const mainIndex = (player === 'player2' ? movementState.p2Main : movementState.p1Main)
      .findIndex((tile) => tile?.hero && !tile._dead);
    const prefix = player === 'player2' ? 'p2' : 'p1';
    return { sourceId: `${prefix}:${mainIndex}`, destinationId: `${prefix}:${mainIndex}` };
  },
  executeBattle: async (roundState) => {
    battleInput = roundState;
    return { ...roundState, winner: 'draw' };
  },
});
assert.equal(movementCalls, 4, 'draft simulation executes the full four-action movement phase before combat');
assert.equal(battleInput.p2Board[0].hero, null, 'draft movement applies the selected P2 move before combat');
assert.equal(battleInput.p2Board[1].hero.id, 'warriorID', 'draft movement preserves the moved hero state');

const scytheExposure = emptyState();
place(scytheExposure.p2Main, 0, 'ironGolemID');
place(scytheExposure.p2Main, 2, 'lightningMageID');
place(scytheExposure.p2Main, 5, 'apothecaryID');
const reaperBranches = completeMediumDraftBranches(scytheExposure, [
  hero('reaperID'),
  hero('iceMageID'),
  hero('warriorID'),
  hero('clericID'),
], [{ type: 'pick', player: 'player1' }]);
assert(reaperBranches.some((branch) => branch.state.p1Main[2]?.hero?.id === 'reaperID'),
  'branch Reaper into its Scythe’s Harvest row against an exposed enemy back row');
const utilityBranches = completeMediumDraftBranches(scytheExposure, [
  hero('reaperID'),
  hero('warriorID'),
  hero('rogueID'),
  hero('priestID'),
  hero('palaceGuardID'),
], [{ type: 'pick', player: 'player1' }]);
assert.equal(utilityBranches.length, 5, 'branch the normal, tactical, and two removal utility responses');
assert.equal(new Set(utilityBranches.map((branch) => {
  const tile = branch.state.p1Main.find((entry) => entry?.hero);
  return `${tile.hero.id}:${tile.index}`;
})).size, 5, 'each counter branch must use a distinct hero-and-slot response');
assert.deepEqual(getMediumDraftBranchWorkerRanges(2), [{ start: 0, count: 2 }],
  'keep fewer than three response branches in one worker');
assert.deepEqual(getMediumDraftBranchWorkerRanges(3), [{ start: 0, count: 3 }],
  'keep exactly three response branches in one worker');
assert.deepEqual(getMediumDraftBranchWorkerRanges(11), [
  { start: 0, count: 3 },
  { start: 3, count: 3 },
  { start: 6, count: 3 },
  { start: 9, count: 2 },
], 'batch each hero response tree into workers containing at most three branches');
assert.equal(getMediumDraftWorkerCount(39, 16), 8,
  'cap opening draft simulations at eight reusable workers');
assert.equal(getMediumDraftWorkerCount(3, 2), 2,
  'respect lower hardware concurrency when scheduling draft workers');

const fragile = emptyState();
place(fragile.p2Main, 2, 'lightningMageID');
const threatPool = ['dragonID', 'behemothID', 'titanID', 'warriorID', 'ironGolemID', 'rogueID'].map(hero);
const opponentPick = [{ type: 'pick', player: 'player1' }];
const threatScenarios = projectMediumDraftStates(fragile, threatPool, opponentPick);
assert(threatScenarios.some((scenario) => scenario.p1Main.some((tile, index) => (
  tile?.hero?.id === 'rogueID' && [2, 5, 8].includes(index)
))), 'include Rogue in a Combo row even when outside the normal top responses');
const safeScenarios = projectMediumDraftStates(fragile, threatPool.filter((entry) => entry.id !== 'rogueID'), opponentPick);
assert(!safeScenarios.some((scenario) => scenario.p1Main.some((tile) => tile?.hero?.id === 'rogueID')),
  'removed threats must not be projected');
const columnState = emptyState();
place(columnState.p2Main, 1, 'apothecaryID');
place(columnState.p2Main, 2, 'lightningMageID');
const columnPool = ['dragonID', 'behemothID', 'titanID', 'ironGolemID', 'lancerID'].map(hero);
const columnScenarios = projectMediumDraftStates(columnState, columnPool, opponentPick);
assert(columnScenarios.some((scenario) => scenario.p1Main[1]?.hero?.id === 'lancerID'),
  'project a column attacker in a row that can use its column spell');
const columnContinuationChoices = buildMediumDraftContinuationChoices(
  columnState,
  columnPool,
  { type: 'pick', player: 'player1' },
);
assert(columnContinuationChoices.some((choice) => choice.hero.id === 'lancerID' && choice.slotIndex === 1),
  'reserve a formation-punishment continuation that attacks the occupied column');
assert.equal(new Set(columnContinuationChoices.map((choice) => (
  choice.slotType === 'reserve'
    ? `reserve:${choice.hero.id}`
    : choice.hero.spells[['front', 'middle', 'back'][indexToRow(choice.slotIndex, 'p1')]].id
))).size, columnContinuationChoices.length,
  'use each active spell at most once in a draft-beam continuation set');

const exposedSummonerState = emptyState();
place(exposedSummonerState.p1Main, 1, 'lancerID');
place(exposedSummonerState.p2Main, 0, 'nymphID');
place(exposedSummonerState.p2Main, 1, 'summonerID');
const exposedSummoner = {
  hero: hero('summonerID'),
  slotType: 'main',
  slotIndex: 1,
  score: 0,
};
const repairedSummonerBeam = repairMediumDraftBeamRootPlacements([{
  state: exposedSummonerState,
  rootKeys: new Set(['summonerID:main:1']),
}], new Map([['summonerID:main:1', exposedSummoner]]));
assert.equal(repairedSummonerBeam.length, 1);
assert.equal(repairedSummonerBeam[0].rootChoice.hero.id, 'summonerID');
assert.equal(repairedSummonerBeam[0].rootChoice.slotType, 'main');
assert.notEqual(repairedSummonerBeam[0].rootChoice.slotIndex, 1,
  'repair an exposed root placement instead of preserving the Lancer Pierce column');
assert(
  evaluateDraftFormationExposure(repairedSummonerBeam[0].state, 'player2')
    < evaluateDraftFormationExposure(exposedSummonerState, 'player2'),
  'repair lowers the final roster’s existing formation exposure',
);
const laterOpponent = projectMediumDraftStates(fragile, threatPool, [
  { type: 'pick', player: 'player2' },
  { type: 'pick', player: 'player2' },
  { type: 'pick', player: 'player1' },
]);
assert(laterOpponent.some((scenario) => scenario.p1Main.some((tile) => tile?.hero)),
  'look past two consecutive allied picks to the next opponent response');
const carryState = emptyState();
place(carryState.p1Main, 0, 'warriorID');
place(carryState.p2Main, 0, 'warriorID');
const carry = { hero: hero('lightningMageID'), slotType: 'main', slotIndex: 2, score: 0 };
const carryPool = [carry.hero, ...threatPool.filter((entry) => entry.id !== 'warriorID')];
const completedTrialStates = [];
const carryActions = [
  { type: 'pick', player: 'player1' },
  { type: 'pick', player: 'player2' },
];
await scoreMediumDraftGroups(carryState, carryPool, [[carry]], carryActions, {
  simulateTrial: async (projectedState) => {
    completedTrialStates.push(projectedState);
    return 0;
  },
});
assert(completedTrialStates.length > 0,
  'simulate each opponent response branch once');
assert(completedTrialStates.every((projectedState) => projectedState.p1Main.filter((tile) => tile?.hero).length === 2));
assert(completedTrialStates.every((projectedState) => projectedState.p2Main.filter((tile) => tile?.hero).length === 3));

const trialCalls = [];
await scoreMediumDraftGroups(state, [pool[0]], [[{ hero: pool[0], slotType: 'main', slotIndex: 0 }]], [], {
  simulateTrial: async (_state, seed, priority) => {
    trialCalls.push([seed, priority]);
    return 0;
  },
});
assert.deepEqual(trialCalls, [[1103, 'player1']]);

const beamRoots = [
  { hero: hero('warriorID'), slotType: 'main', slotIndex: 0, score: 1 },
  { hero: hero('clericID'), slotType: 'main', slotIndex: 1, score: 0.9 },
];
const beamPool = [
  ...beamRoots.map((choice) => choice.hero),
  ...['darkKnightID', 'titanID', 'demonID', 'ironGolemID', 'rockGolemID', 'rogueID', 'priestID', 'palaceGuardID']
    .map(hero),
];
const draftBeam = buildMediumDraftBeam(emptyState(), beamPool, { type: 'pick', player: 'player2' }, beamRoots, [
  { type: 'pick', player: 'player1' },
  { type: 'ban', player: 'player2' },
  { type: 'pick', player: 'player2' },
  { type: 'ban', player: 'player1' },
  { type: 'pick', player: 'player1' },
  { type: 'ban', player: 'player2' },
  { type: 'pick', player: 'player2' },
  { type: 'ban', player: 'player1' },
  { type: 'pick', player: 'player1' },
]);
assert(draftBeam.length <= 20, 'retain no more than twenty completed draft states for battle rollout');
assert(draftBeam.every((scenario) => scenario.rootKeys.size > 0),
  'keep each completed state associated with the opening draft choice it evaluates');

const formation = emptyState();
place(formation.p1Main, 1, 'lancerID');
place(formation.p2Main, 0, 'warriorID');
const before = deepClone(formation);
const originalRandom = Math.random;
const firstPromise = makePickDecision([hero('dragonID')], formation, { draftActions: [] });
assert.equal(Math.random, originalRandom, 'draft workers must not replace the live process RNG');
const first = await firstPromise;
const second = await makePickDecision([hero('dragonID')], formation, { draftActions: [] });
assert.deepEqual(first, second, 'seeded draft evaluations must be repeatable');
assert.equal(first.slotType, 'main');
assert(![1, 2].includes(first.slotIndex), 'avoid stacking another hero in Pierce’s threatened column');
assert.deepEqual(formation, before, 'draft evaluation must not mutate the live boards');
assert.equal(Math.random, originalRandom);

console.log('Medium draft simulation tests passed');

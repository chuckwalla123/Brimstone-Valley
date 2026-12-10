import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HEROES } from './src/heroes.js';
import { getAI } from './src/ai/index.js';
import { chooseMediumAI2DraftAction, mediumAI2Model, scoreMediumAI2Draft } from './src/ai/mediumAI2Draft.js';
import { buildMediumAI2StartingValueModel, scoreMediumAI2StartingValue } from './src/ai/mediumAI2Scorer.js';
import { getMediumAI2HeroEcv } from './src/ai/mediumAI2Features.js';
import { getDraftChoiceKey, makeMovementDecision as mediumMovement } from './src/ai/mediumAI.js';
import { getValidDraftSlots } from './src/ai/mediumAI.js';
import { isValidMove, processMove } from './shared/gameLogic.js';

const board = (length) => Array.from({ length }, () => ({ hero: null }));
const empty = () => ({ p1Main: board(9), p1Reserve: board(2), p2Main: board(9), p2Reserve: board(2) });
const hero = (id) => HEROES.find((entry) => entry.id === id);
const warrior = hero('warriorID');
const cleric = hero('clericID');
assert(warrior && cleric);
const model = {
  global: { samples: 1, meanWorth: 0 },
  byHero: new Map([
    [warrior.id, { samples: 1, meanWorth: 20 }],
    [cleric.id, { samples: 1, meanWorth: 5 }],
  ]),
  byHeroAndRow: new Map(),
  byHeroAndSlot: new Map([
    [`${warrior.id}|player2|main:4`, { samples: 1, meanWorth: 40 }],
    [`${warrior.id}|player1|main:4`, { samples: 1, meanWorth: 35 }],
  ]),
  featureScores: new Map(),
};

const initial = empty();
const original = structuredClone(initial);
const makeSideModel = (values) => ({
  ...model,
  byHero: new Map(),
  byHeroAndSlot: new Map(Object.entries(values).flatMap(([id, sides]) => (
    Object.entries(sides).flatMap(([side, value]) => [
      ...Array.from({ length: 9 }, (_, index) => [`${id}|${side}|main:${index}`, { samples: 1, meanWorth: value }]),
      ...Array.from({ length: 2 }, (_, index) => [`${id}|${side}|reserve:${index}`, { samples: 1, meanWorth: value }]),
    ])
  ))),
});
const denyModel = makeSideModel({
  [warrior.id]: { player1: 1, player2: 10 },
  [cleric.id]: { player1: 100, player2: 8 },
});
const immediatePick = await chooseMediumAI2DraftAction('pick', [warrior, cleric], initial, [], denyModel);
assert.equal(immediatePick.hero.id, warrior.id, 'choose the higher immediate ledger value without future actions');
const denyPick = await chooseMediumAI2DraftAction('pick', [warrior, cleric], initial,
  [{ type: 'pick', player: 'player1' }], denyModel, { maxDepth: 1 });
assert.equal(denyPick.hero.id, cleric.id, 'deny an opponent-favored hero when the final ledger is better');
const denyBan = await chooseMediumAI2DraftAction('ban', [warrior, cleric], initial,
  [{ type: 'pick', player: 'player1' }], denyModel, { maxDepth: 1 });
assert.equal(denyBan.id, cleric.id, 'ban the opponent-favored hero based on the completed draft');
assert.deepEqual(initial, original, 'ledger search must not mutate live draft boards');
await assert.rejects(chooseMediumAI2DraftAction('pick', [warrior, cleric], initial, [], denyModel,
  { timeBudgetMs: Number.MIN_VALUE }), /timed out before evaluating every candidate/,
'do not silently choose an unequally evaluated root when the time budget is exhausted');

const queen = hero('queenID');
const matchupState = empty();
matchupState.p1Main[0].hero = queen;
const matchupModel = {
  ...model,
  global: { samples: 1, meanWorth: 0 },
  byHero: new Map(),
  byHeroAndSlot: new Map(),
  matchupScores: new Map([
    [`${cleric.id}|enemy|${queen.id}`, { samples: 10, adjustment: 5 }],
    [`${warrior.id}|enemy|${queen.id}`, { samples: 10, adjustment: -5 }],
  ]),
};
const counterPick = await chooseMediumAI2DraftAction('pick', [warrior, cleric], matchupState, [], matchupModel);
assert.equal(counterPick.hero.id, cleric.id, 'final ledger scoring accounts for the opposing hero');
const positionModel = makeSideModel({
  [warrior.id]: { player1: 0, player2: 0 },
  [queen.id]: { player1: 0, player2: 0 },
});
positionModel.byHeroAndSlot.set(`${warrior.id}|player2|main:0`, { samples: 1, meanWorth: 10 });
positionModel.byHeroAndSlot.set(`${warrior.id}|player2|main:1`, { samples: 1, meanWorth: 9 });
positionModel.areaTargetScores = new Map([['queenID|openingAoeEnemyTargets:tyranny:ready', {
  samples: 10, meanTargets: 0, slope: 10,
}]]);
const positionalPick = await chooseMediumAI2DraftAction('pick', [warrior, queen], initial,
  [{ type: 'pick', player: 'player1' }], positionModel, { maxDepth: 1 });
assert.equal(positionalPick.hero.id, warrior.id);
assert.equal(positionalPick.slotIndex, 1,
  'choose the lower immediate-value placement when the final ledger sees a future area punish');
const adversarialModel = makeSideModel({
  [warrior.id]: { player1: 8, player2: 100 },
  [cleric.id]: { player1: 9, player2: 10 },
  [queen.id]: { player1: 0, player2: 0 },
});
const originalConsole = {
  groupCollapsed: console.groupCollapsed, groupEnd: console.groupEnd,
  table: console.table, log: console.log,
};
const previousDiagnosticFlag = globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__;
const tables = [];
let searchStats;
try {
  console.groupCollapsed = () => {};
  console.groupEnd = () => {};
  console.table = (rows) => { tables.push(rows); };
  console.log = (label, stats) => { if (label === 'Ledger search') searchStats = stats; };
  globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = true;
  await chooseMediumAI2DraftAction('pick', [warrior, cleric, queen], initial, [
    { type: 'pick', player: 'player1' },
    { type: 'pick', player: 'player2' },
  ], adversarialModel, { maxDepth: 1 });
  const queenRow = tables[0].find((row) => row.heroId === queen.id && row.searched);
  assert.equal(queenRow.finalLedgerScore, 2,
    'the opponent chooses a lower immediate-value pick to deny a stronger future AI pick');
  assert.equal(searchStats.completedDepth, 1, 'complete the adversarial search for every root');
  assert(searchStats.exploredBranches >= 2 && searchStats.completedDrafts >= 2);
  assert(tables[0].filter((row) => row.searched).every((row) => Number.isFinite(row.finalLedgerScore)));
  assert(tables[0].filter((row) => !row.searched).every((row) => row.finalLedgerScore === null));
  assert.equal(tables[0].filter((row) => row.selected).length, 1);
  assert(!('simulationScore' in queenRow), 'diagnostics do not report obsolete battle simulation scores');
  const delayedOpponent = [
    { type: 'ban', player: 'player1' },
    { type: 'ban', player: 'player2' },
    { type: 'pick', player: 'player1' },
    { type: 'pick', player: 'player2' },
  ];
  await chooseMediumAI2DraftAction('pick', [warrior, cleric, queen, hero('alchemistID')], initial,
    delayedOpponent, adversarialModel, { maxDepth: 1 });
  assert.deepEqual(searchStats.branchedActions, ['2:player1:pick'],
    'prioritize the opponent pick when only one action can be branched');
  await chooseMediumAI2DraftAction('pick', [warrior, cleric, queen, hero('alchemistID')], initial,
    delayedOpponent, adversarialModel, { maxDepth: 2 });
  assert.deepEqual(searchStats.branchedActions, ['0:player1:ban', '2:player1:pick'],
    'use limited depth to branch a later opponent pick as well as the next ban');
} finally {
  Object.assign(console, originalConsole);
  if (previousDiagnosticFlag === undefined) delete globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__;
  else globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = previousDiagnosticFlag;
}
const fullMain = empty();
for (let index = 0; index < 5; index += 1) fullMain.p2Main[index].hero = cleric;
const reservePick = await chooseMediumAI2DraftAction('pick', [warrior], fullMain, [], model, { maxDepth: 0 });
assert.equal(reservePick.slotType, 'reserve', 'do not exceed the main-board hero limit');
fullMain.p2Reserve.forEach((tile) => { tile.hero = cleric; });
assert.equal(await chooseMediumAI2DraftAction('pick', [warrior], fullMain, [], model, { maxDepth: 0 }), null);

let wideDiagnostics;
await chooseMediumAI2DraftAction('pick', HEROES.filter((entry) => entry.draftable !== false).slice(0, 15),
  initial, [], mediumAI2Model, { maxDepth: 0, onDiagnostics: (value) => { wideDiagnostics = value; } });
assert.equal(wideDiagnostics.rows.filter((row) => row.searched).length, 100,
  'evaluate up to 100 distinct hero-and-slot root choices');
assert(new Set(wideDiagnostics.rows.filter((row) => row.searched).map((row) => row.heroId)).size >= 15,
  'preserve hero diversity when widening the shortlist');

const previousPerformanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance');
try {
  let tick = 0;
  Object.defineProperty(globalThis, 'performance', { value: { now: () => tick++ }, configurable: true });
  let partial;
  await chooseMediumAI2DraftAction('pick', [warrior, cleric], initial, [], model, {
    timeBudgetMs: 3, maxDepth: 0, allowPartial: true, onSearchResults: (value) => { partial = value; },
  });
  assert.equal(partial.choices.length, 2, 'retain only completely evaluated roots when the budget expires');
  assert.equal(partial.iterations[0].results.size, 2);
  assert.equal(partial.stats.incompleteShortlist, true);
  assert.equal(partial.stats.shortlistedRoots, 22);
} finally {
  if (previousPerformanceDescriptor) Object.defineProperty(globalThis, 'performance', previousPerformanceDescriptor);
  else delete globalThis.performance;
}

const mirrored = empty();
mirrored.p1Main[4].hero = warrior;
assert.equal(scoreMediumAI2Draft(mirrored, model), -35, 'score the opposing side using player1 slot keys');
mirrored.p2Main[4].hero = warrior;
assert.equal(scoreMediumAI2Draft(mirrored, model), 5);
assert.equal(getAI('medium2').makeMovementDecision, mediumMovement);
assert(mediumAI2Model.global.samples > 0, 'the selectable AI includes a built model');
const previousWorker = globalThis.Worker;
const workerMessages = [];
let terminatedWorkers = 0;
const workerConsoleGroups = [];
try {
  console.groupCollapsed = (label) => { workerConsoleGroups.push(label); };
  console.groupEnd = () => {};
  console.table = () => {};
  console.log = () => {};
  globalThis.Worker = class {
    postMessage(data) {
      workerMessages.push(data);
      queueMicrotask(async () => {
        let searchResults;
        try {
          const choice = await chooseMediumAI2DraftAction(data.operation, data.pool, data.state, data.actions,
            mediumAI2Model, {
              partitionIndex: data.partitionIndex, partitionCount: data.partitionCount,
              onDiagnostics: () => {},
              onSearchResults: ({ ranked, ...results }) => {
                searchResults = { ...results, ranked: data.diagnostics ? ranked : undefined };
              },
            });
          this.onmessage({ data: { choice, searchResults } });
        } catch (error) {
          this.onmessage({ data: { error: error.message } });
        }
      });
    }
    terminate() { terminatedWorkers += 1; }
  };
  globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = true;
  assert.equal((await getAI('medium2').makeBanDecision([warrior], initial, {
    gameMode: 'classic', draftActions: [{ type: 'pick', player: 'player1' }],
  })).id, warrior.id);
  assert.equal(workerMessages[0].operation, 'ban');
  assert.equal(workerMessages[0].diagnostics, true, 'forward the diagnostics flag to the first worker');
  const banWorkers = workerMessages.length;
  assert.equal((await getAI('medium2').makePickDecision([warrior], initial, { gameMode: 'classic' })).hero.id, warrior.id);
  assert.deepEqual(workerConsoleGroups, ['[MediumAI2] ban candidates', '[MediumAI2] pick candidates'],
    'print worker diagnostics for both actions on the main thread');
  globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = false;
  const priorMessages = workerMessages.length;
  await getAI('medium2').makeBanDecision([warrior], initial, { gameMode: 'classic' });
  assert(workerMessages.slice(priorMessages).every((message) => message.diagnostics === false));
  assert.equal(workerConsoleGroups.length, 2, 'do not print diagnostics when disabled');
  assert.equal(terminatedWorkers, workerMessages.length, 'terminate every worker after receiving a ledger result');
  assert(banWorkers >= 1);
  const priorTerminations = terminatedWorkers;
  globalThis.Worker = class {
    postMessage() { queueMicrotask(() => this.onmessage({ data: { error: 'search failed' } })); }
    terminate() { terminatedWorkers += 1; }
  };
  await assert.rejects(getAI('medium2').makeBanDecision([warrior], initial, { gameMode: 'classic' }), /search failed/);
  assert.equal(terminatedWorkers, priorTerminations + banWorkers, 'terminate every worker when the search fails');
} finally {
  Object.assign(console, originalConsole);
  if (previousWorker === undefined) delete globalThis.Worker;
  else globalThis.Worker = previousWorker;
  if (previousDiagnosticFlag === undefined) delete globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__;
  else globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = previousDiagnosticFlag;
}

const previousNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
try {
  Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 2 }, configurable: true });
  globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = false;
  const partitionMessages = [];
  let closed = 0;
  let incomplete = false;
  globalThis.Worker = class {
    postMessage(data) {
      partitionMessages.push(data);
      const index = data.partitionIndex;
      const choice = { hero: index === 0 ? warrior : cleric, slotType: 'main', slotIndex: index, score: 1 };
      const result = (score) => new Map([[getDraftChoiceKey(choice), { score, state: initial }]]);
      const iterations = [{ results: result(index === 0 ? 0 : 10), acceptedDrafts: 1, acceptedBranches: 0, branchedActions: [] }];
      if (incomplete && index === 1) iterations.length = 0;
      if (index === 0) iterations.push({
        results: result(100), acceptedDrafts: 2, acceptedBranches: 1, branchedActions: ['0:player1:pick'],
      });
      queueMicrotask(() => this.onmessage({ data: {
        searchResults: {
          choices: incomplete && index === 1 ? [] : [choice], iterations, shortlistedRoots: 2,
          stats: {
            completedDrafts: iterations.length, exploredBranches: index === 0 ? 1 : 0,
            budgetReached: index === 1, incompleteShortlist: incomplete && index === 1,
          },
        },
      } }));
    }
    terminate() { closed += 1; }
  };
  const fairChoice = await getAI('medium2').makePickDecision([warrior, cleric], initial, { gameMode: 'classic', formationRepair: false });
  assert.equal(fairChoice.hero.id, cleric.id,
    'compare all roots at the deepest iteration completed by every worker');
  assert.deepEqual(partitionMessages.map((message) => message.partitionIndex), [0, 1]);
  assert(partitionMessages.every((message) => message.partitionCount === 2));
  assert.equal(closed, 2);
  incomplete = true;
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => { warnings.push(message); };
  try {
    const partialChoice = await getAI('medium2').makePickDecision([warrior, cleric], initial, { gameMode: 'classic', formationRepair: false });
    assert.equal(partialChoice.hero.id, warrior.id, 'accept completed roots when another partition times out');
    assert.match(warnings[0], /1 of 2 shortlisted candidates/);
  } finally {
    console.warn = originalWarn;
  }
} finally {
  if (previousNavigatorDescriptor) Object.defineProperty(globalThis, 'navigator', previousNavigatorDescriptor);
  else delete globalThis.navigator;
  if (previousWorker === undefined) delete globalThis.Worker;
  else globalThis.Worker = previousWorker;
  if (previousDiagnosticFlag === undefined) delete globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__;
  else globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = previousDiagnosticFlag;
}

const previousSelf = globalThis.self;
const workerResults = [];
try {
  globalThis.self = { postMessage: (message) => { workerResults.push(message); } };
  globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = false;
  await import('./src/ai/mediumAI2DraftWorker.js');
  for (const operation of ['pick', 'ban']) {
    await globalThis.self.onmessage({ data: { operation, pool: [warrior], state: initial, actions: [], diagnostics: true } });
    const result = workerResults.at(-1);
    assert(result.searchResults.ranked.length);
    assert(result.searchResults.choices.length);
    assert.equal(result.searchResults.iterations[0].results.size, result.searchResults.choices.length);
    assert(Number.isFinite(result.searchResults.stats.elapsedMs));
  }
  await globalThis.self.onmessage({ data: { operation: 'ban', pool: [warrior], state: initial, actions: [], diagnostics: false } });
  assert.equal(workerResults.at(-1).searchResults.ranked, undefined);
} finally {
  if (previousSelf === undefined) delete globalThis.self;
  else globalThis.self = previousSelf;
  if (previousDiagnosticFlag === undefined) delete globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__;
  else globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = previousDiagnosticFlag;
}

const contextModel = {
  ...model,
  byHeroAndSlot: new Map(),
  byHero: new Map([[warrior.id, { samples: 1, meanWorth: 0 }], [cleric.id, { samples: 1, meanWorth: 0 }]]),
  teammateEcvScores: new Map([[warrior.id, { samples: 10, meanEcv: 60, slope: 1 }]]),
  options: { maxEcvAdjustment: 100 },
};
const partial = empty();
partial.p2Main[0].hero = warrior;
assert.equal(scoreMediumAI2Draft(partial, contextModel), 0,
  'unfilled slots use the learned average instead of counting as zero ECV');
const poolHero = { id: 'pool', health: 20, armor: 0 };
assert.equal(scoreMediumAI2Draft(partial, contextModel, [poolHero]), 15,
  'available heroes provide a discounted estimate for unfilled slots');
partial.p2Main[1].hero = cleric;
assert(Math.abs(scoreMediumAI2Draft(partial, contextModel)
  - (getMediumAI2HeroEcv(cleric) - 10)) < 1e-10,
're-evaluate existing heroes when a teammate is drafted, excluding their own ECV');

const areaOpponentModel = {
  ...model,
  global: { samples: 1, meanWorth: 0 },
  byHero: new Map(),
  byHeroAndSlot: new Map(),
  featureScores: new Map(),
  areaTargetScores: new Map([['blacksmithID|openingAoeEnemyTargets:moltenPour:ready', {
    samples: 2, meanTargets: 2, slope: 3,
  }]]),
};
const exposed = empty();
exposed.p1Main[0].hero = hero('blacksmithID');
exposed.p2Main[0].hero = hero('poisonMageID');
exposed.p2Main[3].hero = hero('stonecasedKingID');
exposed.p2Main[4].hero = hero('natureGolemID');
exposed.p2Main[6].hero = hero('darkMageID');
const spread = structuredClone(exposed);
spread.p2Main[7] = spread.p2Main[6];
spread.p2Main[6] = { hero: null };
assert.equal(scoreMediumAI2Draft(exposed, areaOpponentModel),
  scoreMediumAI2Draft(spread, areaOpponentModel) - 3,
  'an extra Molten Pour target increases the opponent score against the current formation');

const picks = [
  'player1', 'player2', 'player2', 'player1', 'player1', 'player2', 'player2',
  'player1', 'player1', 'player2', 'player2', 'player1', 'player1', 'player2',
];
const actions = picks.flatMap((player) => [
  { type: 'ban', player: player === 'player1' ? 'player2' : 'player1' },
  { type: 'pick', player },
]);
let live = {
  ...empty(), phase: 'draft', gameMode: 'classic', step: 0, bans: [],
  availableHeroes: HEROES.filter((entry) => entry.draftable !== false).slice(0, 30),
};
for (const [index, action] of actions.entries()) {
  let move;
  if (action.type === 'ban') {
    const banned = action.player === 'player2'
      ? await chooseMediumAI2DraftAction('ban', live.availableHeroes, live, [], mediumAI2Model, { maxDepth: 0 })
      : live.availableHeroes[0];
    move = { type: 'banHero', hero: banned };
  } else {
    const choice = action.player === 'player2'
      ? await chooseMediumAI2DraftAction('pick', live.availableHeroes, live, [], mediumAI2Model, { maxDepth: 0 })
      : (() => {
        const slot = getValidDraftSlots(live, 'player1')[0];
        return { hero: live.availableHeroes[0], slotType: slot.type, slotIndex: slot.index };
      })();
    assert(choice?.hero, `missing pick at action ${index}`);
    move = { type: 'draftHero', player: action.player, hero: choice.hero, tileType: choice.slotType, tileIndex: choice.slotIndex };
  }
  assert(isValidMove(live, move), `invalid ${action.type} at action ${index}`);
  live = await processMove(live, move);
}
assert(isValidMove(live, { type: 'startBattle' }), 'a full draft produces two playable rosters');

const realBattleState = empty();
realBattleState.p1Main[0].hero = cleric;
for (let index = 0; index < 5; index += 1) realBattleState.p2Main[index].hero = cleric;
realBattleState.p2Reserve[0].hero = cleric;
const realBattlePick = await getAI('medium2').makePickDecision([warrior], realBattleState, { gameMode: 'classic' });
assert.equal(realBattlePick.hero.id, warrior.id, 'the selectable AI returns a legal ledger draft choice');
assert.equal(realBattlePick.slotIndex, 1);
assert.equal(realBattlePick.slotType, 'reserve');

const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'brimstone-medium2-'));
try {
  const input = path.join(temporaryDirectory, 'report.json');
  const output = path.join(temporaryDirectory, 'model.mjs');
  const records = [{
    heroId: warrior.id, side: 'player2', startingSlot: 'main:4', totalWorth: 42,
    allies: [`${warrior.id}@m4`], enemies: [], features: { allyMainCount: 1 },
  }];
  writeFileSync(input, JSON.stringify({ schemaVersion: 3, completedGames: 1, records }));
  const run = () => spawnSync(process.execPath, ['scripts/build-medium2.mjs', '--input', input, '--output', output], { encoding: 'utf8' });
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  const generated = (await import(pathToFileURL(output).href)).default;
  const loaded = {
    ...generated,
    byHero: new Map(generated.byHero),
    byHeroAndRow: new Map(generated.byHeroAndRow),
    byHeroAndSlot: new Map(generated.byHeroAndSlot),
    featureScores: new Map(generated.featureScores),
    areaTargetScores: new Map(generated.areaTargetScores),
    teammateEcvScores: new Map(generated.teammateEcvScores),
    matchupScores: new Map(generated.matchupScores),
  };
  const choice = { hero: warrior, slotType: 'main', slotIndex: 4 };
  const context = { side: 'player2', features: { allyMainCount: 1 } };
  assert.deepEqual(scoreMediumAI2StartingValue(loaded, choice, context),
    scoreMediumAI2StartingValue(buildMediumAI2StartingValueModel(records), choice, context));
  records.push({ ...records[0], totalWorth: 12, enemies: ['warriorID@m2', 'clericID@m5'] });
  writeFileSync(input, JSON.stringify({ schemaVersion: 3, completedGames: 2, records }));
  const rebuilt = run();
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  const updated = (await import(`${pathToFileURL(output).href}?rebuilt`)).default;
  assert.equal(updated.global.samples, 2, 'rebuilding incorporates newly appended records');
  assert.equal(updated.global.meanWorth, 27);
  const updatedModel = {
    ...updated,
    byHero: new Map(updated.byHero),
    byHeroAndRow: new Map(updated.byHeroAndRow),
    byHeroAndSlot: new Map(updated.byHeroAndSlot),
    featureScores: new Map(updated.featureScores),
    areaTargetScores: new Map(updated.areaTargetScores),
    teammateEcvScores: new Map(updated.teammateEcvScores),
    matchupScores: new Map(updated.matchupScores),
  };
  const areaContext = { side: 'player2', features: { 'openingAoeEnemyTargets:cleave:ready': 1 } };
  assert(updatedModel.areaTargetScores.size > 0, 'serialize learned target trends');
  assert.deepEqual(scoreMediumAI2StartingValue(updatedModel, choice, areaContext),
    scoreMediumAI2StartingValue(buildMediumAI2StartingValueModel(records), choice, areaContext),
    'restored target trends predict the same result as the trained model');
  const saved = readFileSync(output, 'utf8');
  writeFileSync(input, JSON.stringify({ schemaVersion: 2, completedGames: 1, records }));
  assert.notEqual(run().status, 0, 'reject incompatible data');
  assert.equal(readFileSync(output, 'utf8'), saved, 'failed builds preserve the previous model');
  writeFileSync(input, JSON.stringify({ schemaVersion: 3, completedGames: 1, records: [{ ...records[0], totalWorth: null }] }));
  assert.notEqual(run().status, 0, 'reject invalid records rather than silently training on them');
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}

console.log('MediumAI2 draft and build tests passed');

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HEROES } from './src/heroes.js';
import { createRandomState } from './scripts/generate-medium2-data.mjs';
import { buildMediumAI2OutcomeModel, scoreMediumAI2OutcomeAdjustment } from './src/ai/mediumAI2Outcome.js';
import { scoreMediumAI2Roster } from './src/ai/mediumAI2RosterScore.js';
import { buildMediumAI2StartingValueModel } from './src/ai/mediumAI2Scorer.js';
import { chooseMediumAI2DraftAction } from './src/ai/mediumAI2Draft.js';

for (let game = 0; game < 200; game += 1) {
  const state = createRandomState();
  const sides = [state.p1Main, state.p1Reserve, state.p2Main, state.p2Reserve];
  assert.deepEqual(sides.map((board) => board.filter((tile) => tile.hero).length), [5, 2, 5, 2]);
  const ids = sides.flatMap((board) => board.flatMap((tile) => tile.hero ? [tile.hero.id] : []));
  assert.equal(new Set(ids).size, 14, 'random games must use a single shared pool');
}

const heroes = HEROES.filter((hero) => hero && hero.draftable !== false).slice(0, 14);
const picks = (values, mirror = false) => values.map((hero, index) => ({
  hero: hero.id, slotType: index < 5 ? 'main' : 'reserve',
  slotIndex: index < 5 ? (mirror ? 8 - index : index) : index - 5,
}));
const game = {
  players: { player1: 'medium', player2: 'medium2' },
  picks: { medium: picks(heroes.slice(0, 7)), medium2: picks(heroes.slice(7)) },
  outcome: 'medium2',
};
const mirroredGame = {
  players: { player1: 'medium2', player2: 'medium' },
  picks: { medium: picks(heroes.slice(0, 7), true), medium2: picks(heroes.slice(7), true) },
  outcome: 'medium2',
};
const report = { options: { opponent: 'medium2' }, games: [game, mirroredGame, { outcome: 'unfinished' }] };
const trained = buildMediumAI2OutcomeModel(report, () => 0);
assert.equal(trained.games, 2);
assert.equal(trained.unfinished, 1);
const board = (length) => Array.from({ length }, () => ({ hero: null }));
const state = { p1Main: board(9), p1Reserve: board(2), p2Main: board(9), p2Reserve: board(2) };
for (const [prefix, selection] of [['p1', game.picks.medium], ['p2', game.picks.medium2]]) {
  for (const pick of selection) {
    state[`${prefix}${pick.slotType === 'main' ? 'Main' : 'Reserve'}`][pick.slotIndex].hero =
      heroes.find((hero) => hero.id === pick.hero);
  }
}
const positive = scoreMediumAI2OutcomeAdjustment(state, trained);
assert(positive > 0 && positive <= 8, 'learn a bounded correction favoring the winning roster');
const reversed = {
  p1Main: [...state.p2Main].reverse(), p1Reserve: state.p2Reserve,
  p2Main: [...state.p1Main].reverse(), p2Reserve: state.p1Reserve,
};
assert(Math.abs(scoreMediumAI2OutcomeAdjustment(reversed, trained) + positive) < 1e-10,
  'reversing the teams and their positions reverses the correction');
const losingReport = { ...report, games: [{ ...game, outcome: 'medium' }] };
assert(scoreMediumAI2OutcomeAdjustment(state, buildMediumAI2OutcomeModel(losingReport, () => 0)) < 0,
  'losses supply the opposite learning signal');
const balancedReport = { ...report, games: [game, { ...game, outcome: 'medium' }] };
assert(Math.abs(scoreMediumAI2OutcomeAdjustment(state, buildMediumAI2OutcomeModel(balancedReport, () => 0))) < 1e-10,
  'opposite outcomes with the same rosters cancel');
const manyGames = { ...report, games: Array.from({ length: 200 }, () => game) };
const manyModel = buildMediumAI2OutcomeModel(manyGames, () => 0);
assert(manyModel.weights.get(`hero|${heroes[7].id}`) > trained.weights.get(`hero|${heroes[7].id}`),
  'consistent outcomes receive less shrinkage as the training sample grows');
const partial = { ...state, p2Reserve: board(2) };
assert.equal(scoreMediumAI2OutcomeAdjustment(partial, trained), 0, 'do not extrapolate outcome scores to incomplete drafts');
assert.throws(() => buildMediumAI2OutcomeModel({ ...report, games: [{ ...game, picks: {
  ...game.picks, medium2: [game.picks.medium[0], ...game.picks.medium2.slice(1)],
} }] }, () => 0), /Invalid match-training pick/);
assert.throws(() => buildMediumAI2OutcomeModel({ ...report, games: [{ outcome: 'unfinished' }] }, () => 0),
  /at least one finished game/);

const records = [{
  heroId: heroes[0].id, side: 'player1', startingSlot: 'main:0', totalWorth: 10,
  allies: [`${heroes[0].id}@m0`], enemies: [],
}];
const base = buildMediumAI2StartingValueModel(records);
const baseScore = scoreMediumAI2Roster(state, base);
assert.equal(scoreMediumAI2Roster(state, { ...base, outcomeModel: trained }), baseScore + positive);

const almostComplete = structuredClone(state);
const removedHero = almostComplete.p2Reserve[1].hero;
almostComplete.p2Reserve[1].hero = null;
const candidatePool = [removedHero, HEROES.filter((entry) => entry && entry.draftable !== false)[20]]
  .sort((left, right) => left.id.localeCompare(right.id));
const neutral = buildMediumAI2StartingValueModel([]);
const favored = candidatePool[1];
const correction = { scale: 10, maxAdjustment: 8, weights: new Map([[`hero|${favored.id}`, 100]]) };
const withoutCorrection = await chooseMediumAI2DraftAction('pick', candidatePool, almostComplete, [], neutral, { maxDepth: 0 });
const withCorrection = await chooseMediumAI2DraftAction('pick', candidatePool, almostComplete, [],
  { ...neutral, outcomeModel: correction }, { maxDepth: 0 });
assert.equal(withoutCorrection.hero.id, candidatePool[0].id);
assert.equal(withCorrection.hero.id, favored.id, 'the optional correction affects completed-draft choices');

const directory = mkdtempSync(path.join(tmpdir(), 'brimstone-medium2-outcome-'));
try {
  const input = path.join(directory, 'ledger.json');
  const matches = path.join(directory, 'matches.json');
  const output = path.join(directory, 'model.mjs');
  writeFileSync(input, JSON.stringify({ schemaVersion: 3, completedGames: 1, records }));
  writeFileSync(matches, JSON.stringify(report));
  const run = (withMatches) => spawnSync(process.execPath, [
    'scripts/build-medium2.mjs', '--input', input, '--output', output,
    ...(withMatches ? ['--matchups', matches] : []),
  ], { encoding: 'utf8' });
  const built = run(true);
  assert.equal(built.status, 0, built.stderr);
  const generated = (await import(pathToFileURL(output).href)).default;
  assert.equal(generated.outcomeModel.games, 2);
  assert(generated.outcomeModel.weights.length > 0);
  const restored = { ...generated.outcomeModel, weights: new Map(generated.outcomeModel.weights) };
  const expected = buildMediumAI2OutcomeModel(report, (draft) => scoreMediumAI2Roster(draft, base));
  assert.equal(scoreMediumAI2OutcomeAdjustment(state, restored), scoreMediumAI2OutcomeAdjustment(state, expected),
    'the serialized correction gives the same score after it is loaded');
  const saved = readFileSync(output, 'utf8');
  writeFileSync(matches, JSON.stringify({ ...report, games: [{ outcome: 'unfinished' }] }));
  assert.notEqual(run(true).status, 0);
  assert.equal(readFileSync(output, 'utf8'), saved, 'invalid training data must not replace the model');
  assert.equal(run(false).status, 0);
  const baseline = (await import(`${pathToFileURL(output).href}?baseline`)).default;
  assert.equal(baseline.outcomeModel, undefined, 'the correction is included only by explicit request');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
console.log('MediumAI2 outcome training tests passed');

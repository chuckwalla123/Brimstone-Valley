import assert from 'node:assert/strict';

import {
  buildMediumAI2StartingValueModel,
  scoreMediumAI2StartingValue,
} from './src/ai/mediumAI2Scorer.js';
import { extractMediumAI2PositionFeatures, getMediumAI2HeroEcv, getMediumAI2RosterEcv } from './src/ai/mediumAI2Features.js';
import { HEROES } from './src/heroes.js';

const model = buildMediumAI2StartingValueModel([
  { heroId: 'lancerID', side: 'player2', startingSlot: 'main:1', totalWorth: 12 },
  { heroId: 'lancerID', side: 'player2', startingSlot: 'main:1', totalWorth: 18 },
  { heroId: 'lancerID', side: 'player2', startingSlot: 'main:4', totalWorth: 6 },
]);

const matchupRecords = Array.from({ length: 8 }, (_, index) => {
  const favorable = index < 4;
  return {
    heroId: 'lancerID', side: 'player2', startingSlot: 'main:1', totalWorth: favorable ? 20 : 0,
    allies: ['lancerID@m1', 'warriorID@m0', 'clericID@m2', 'berserkerID@m3', 'tinkererID@m4',
      'zombieID@r0', favorable ? 'apothecaryID@r1' : 'gryphonID@r1'],
    enemies: ['fireGolemID@m0', 'ironGolemID@m1', 'bloodGolemID@m2', 'mudGolemID@m3',
      'specterID@m4', 'princeID@r0', favorable ? 'queenID@r1' : 'alchemistID@r1'],
  };
});
const matchupModel = buildMediumAI2StartingValueModel(matchupRecords, {
  matchupPriorWeight: 0, maxMatchupAdjustment: 20, maxRosterAdjustment: 100,
  featurePriorWeight: 1000000, maxEcvAdjustment: 0,
});
const matchupChoice = { hero: { id: 'lancerID' }, slotType: 'main', slotIndex: 1 };
const versusQueen = scoreMediumAI2StartingValue(matchupModel, matchupChoice, {
  side: 'player2', enemies: ['queenID@m0'],
});
const versusAlchemist = scoreMediumAI2StartingValue(matchupModel, matchupChoice, {
  side: 'player2', enemies: ['alchemistID@m0'],
});
assert(versusQueen.rosterAdjustment > versusAlchemist.rosterAdjustment,
  'learn hero-specific opposing roster adjustments from complete training rosters');
const withApothecary = scoreMediumAI2StartingValue(matchupModel, matchupChoice, {
  side: 'player2', allies: ['lancerID@m1', 'apothecaryID@r1'],
});
const withGryphon = scoreMediumAI2StartingValue(matchupModel, matchupChoice, {
  side: 'player2', allies: ['lancerID@m1', 'gryphonID@r1'],
});
assert(withApothecary.rosterAdjustment > withGryphon.rosterAdjustment,
  'learn hero-specific teammate adjustments without crediting the hero itself');

const pierce = scoreMediumAI2StartingValue(model, {
  hero: { id: 'lancerID' },
  slotType: 'main',
  slotIndex: 1,
});
assert.equal(pierce.samples, 2);
assert.equal(pierce.source, 'hero-slot');
assert(pierce.meanWorth > 12 && pierce.meanWorth < 15,
  'shrink a sparse exact-slot estimate toward the hero and global priors');

const fallbackRow = scoreMediumAI2StartingValue(model, {
  hero: { id: 'lancerID' },
  slotType: 'main',
  slotIndex: 2,
});
assert.equal(fallbackRow.samples, 3);
assert.equal(fallbackRow.source, 'hero');
assert.equal(fallbackRow.meanWorth, 12);

const unknown = scoreMediumAI2StartingValue(model, {
  hero: { id: 'unknownID' },
  slotType: 'reserve',
  slotIndex: 0,
});
assert.equal(unknown.samples, 3);
assert.equal(unknown.source, 'global');
assert.equal(unknown.meanWorth, 12);

const featureModel = buildMediumAI2StartingValueModel([
  {
    heroId: 'lancerID', side: 'player2', startingSlot: 'main:1', totalWorth: 20,
    features: { enemyTargetColumnCount: 2 },
  },
  {
    heroId: 'lancerID', side: 'player2', startingSlot: 'main:4', totalWorth: 0,
    features: { enemyTargetColumnCount: 0 },
  },
], {
  globalPriorWeight: 0,
  heroPriorWeight: 0,
  rowPriorWeight: 100,
  slotPriorWeight: 0,
  featurePriorWeight: 0,
  maxFeatureAdjustment: 20,
});
const stackedColumn = scoreMediumAI2StartingValue(featureModel, {
  hero: { id: 'lancerID' },
  slotType: 'main',
  slotIndex: 1,
}, {
  side: 'player2',
  features: { enemyTargetColumnCount: 2 },
});
assert(stackedColumn.featureAdjustment > 0,
  'learn a positive residual for a feature associated with higher observed worth');
assert(stackedColumn.adjustments.some((adjustment) => adjustment.key === 'enemyTargetColumnCount:2'),
  'report the positional feature adjustment used by the score');

for (const [side, slot, matching, opposite] of [
  ['player1', 0, 0, 6],
  ['player1', 3, 3, 0],
  ['player1', 6, 6, 0],
  ['player2', 2, 2, 8],
  ['player2', 5, 5, 2],
  ['player2', 8, 8, 2],
]) {
  const context = {
    heroId: 'huntressID', side, startingSlot: `main:${slot}`,
    allies: [`huntressID@m${slot}`],
  };
  const aligned = extractMediumAI2PositionFeatures({ ...context, enemies: [`warriorID@m${matching}`] });
  const unaligned = extractMediumAI2PositionFeatures({ ...context, enemies: [`warriorID@m${opposite}`] });
  assert.equal(aligned.enemyTargetColumnCount, 1, `${side} counts the mirrored opposing lane`);
  assert.equal(unaligned.enemyTargetColumnCount, 0, `${side} excludes the opposite outer lane`);
  assert.equal(aligned.firstTurnProjectileTargetAvailable, 1, `${side} projectile finds an aligned enemy`);
  assert.equal(unaligned.firstTurnProjectileTargetAvailable, 0, `${side} projectile cannot hit the opposite lane`);
}

const notReady = extractMediumAI2PositionFeatures({
  heroId: 'huntressID', side: 'player2', startingSlot: 'main:4',
  allies: ['huntressID@m4'], enemies: ['warriorID@m3'],
});
assert.equal(notReady.firstTurnCastable, 0);
assert(!('firstTurnProjectileTargetAvailable' in notReady),
  'do not classify a projectile that cannot cast on turn one as a missed opening');

for (const [side, slot] of [['player1', 4], ['player2', 4]]) {
  const lance = (enemies) => extractMediumAI2PositionFeatures({
    heroId: 'lancerID', side, startingSlot: `main:${slot}`,
    allies: [`lancerID@m${slot}`], enemies,
  })['openingAoeEnemyTargets:pierce:ready'];
  assert.equal(lance(['warriorID@m0']), 0, `${side} column attack misses other lanes`);
  assert.equal(lance(['warriorID@m3']), 1);
  assert.equal(lance(['warriorID@m3', 'clericID@m4', 'warriorID@m5']), 3);
}

const bomb = (enemies) => extractMediumAI2PositionFeatures({
  heroId: 'alchemistID', side: 'player2', startingSlot: 'main:5',
  allies: ['alchemistID@m5'], enemies,
})['openingAoeEnemyTargets:bombToss:ready'];
assert.equal(bomb(['warriorID@m0']), 0);
assert.equal(bomb(['warriorID@m5', 'clericID@m3']), 1,
  'projectile+1 cannot hit a second enemy across a gap');
assert.equal(bomb(['warriorID@m5', 'clericID@m4']), 2,
  'projectile+1 hits the immediately adjacent enemy behind its target');

const mixedArea = extractMediumAI2PositionFeatures({
  heroId: 'nephilimID', side: 'player2', startingSlot: 'main:5',
  allies: ['nephilimID@m5', 'warriorID@m3', 'clericID@m4'],
  enemies: ['warriorID@m3', 'clericID@m4', 'warriorID@m0'],
});
assert.equal(mixedArea['openingAoeEnemyTargets:lightAndDark:notReady'], 2);
assert.equal(mixedArea['openingAoeAllyTargets:lightAndDark:notReady'], 3,
  'track allied and enemy area targets separately, even before the spell is ready');

const anchoredArea = extractMediumAI2PositionFeatures({
  heroId: 'fireMageID', side: 'player2', startingSlot: 'main:3',
  allies: ['fireMageID@m3'], enemies: ['warriorID@m5', 'clericID@m4', 'warriorID@m2'],
});
assert.equal(anchoredArea['openingAoeEnemyTargets:fireBomb:notReady'], 3,
  'resolve the complete descriptor sequence so adjacent targets keep their anchor');

const rowArea = extractMediumAI2PositionFeatures({
  heroId: 'warriorID', side: 'player2', startingSlot: 'main:4',
  allies: ['warriorID@m4'], enemies: ['warriorID@m2', 'clericID@m5', 'warriorID@m4'],
});
assert.equal(rowArea['openingAoeEnemyTargets:cleave:ready'], 2,
  'count the occupied enemies in the resolved row');

const gridArea = extractMediumAI2PositionFeatures({
  heroId: 'gryphonID', side: 'player2', startingSlot: 'main:1',
  allies: ['gryphonID@m1'], enemies: ['warriorID@m0', 'clericID@m1', 'warriorID@m3', 'clericID@m8'],
});
assert.equal(gridArea['openingAoeEnemyTargets:flyingSlam:notReady'], 3,
  'count enemies in the selected grid rather than on the whole board');

const nearestArea = extractMediumAI2PositionFeatures({
  heroId: 'lightningMageID', side: 'player2', startingSlot: 'main:0',
  allies: ['lightningMageID@m0'],
  enemies: ['warriorID@m0', 'clericID@m2', 'warriorID@m5', 'clericID@m8'],
});
assert.equal(nearestArea['openingAoeEnemyTargets:forkedLightning:notReady'], 3,
  'respect the spell’s maximum number of targets');

const fullBoard = extractMediumAI2PositionFeatures({
  heroId: 'fireMageID', side: 'player2', startingSlot: 'main:5',
  allies: ['fireMageID@m5'], enemies: ['warriorID@m3'],
});
assert(!Object.keys(fullBoard).some((key) => key.startsWith('openingAoe')),
  'do not add area-target features for full-board spells');

const areaContext = {
  heroId: 'lancerID', side: 'player2', startingSlot: 'main:4', allies: ['lancerID@m4'],
};
const areaModel = buildMediumAI2StartingValueModel([
  { ...areaContext, enemies: ['warriorID@m3', 'clericID@m4'], totalWorth: 20 },
  { ...areaContext, enemies: ['warriorID@m0'], totalWorth: 0 },
], {
  globalPriorWeight: 0, heroPriorWeight: 0, rowPriorWeight: 0,
  featurePriorWeight: 0, maxFeatureAdjustment: 20,
});
const scoreAreaCount = (value) => scoreMediumAI2StartingValue(areaModel, {
  hero: { id: 'lancerID' }, slotType: 'main', slotIndex: 4,
}, { side: 'player2', features: { 'openingAoeEnemyTargets:pierce:ready': value } });
assert(scoreAreaCount(2).meanWorth > scoreAreaCount(0).meanWorth,
  'learn an area-target trend from the hero’s recorded outcomes');
assert.equal(scoreAreaCount(2).adjustments[0].samples, 2);
assert.equal(scoreAreaCount(3).meanWorth - scoreAreaCount(2).meanWorth,
  scoreAreaCount(2).meanWorth - scoreAreaCount(1).meanWorth,
  'extrapolate the per-target trend to an unseen target count');
const sameCountModel = buildMediumAI2StartingValueModel([
  { ...areaContext, enemies: ['warriorID@m3'], totalWorth: 10 },
  { ...areaContext, enemies: ['warriorID@m3'], totalWorth: 30 },
]);
assert.equal(sameCountModel.areaTargetScores.size, 0,
  'a trend cannot be inferred without variation in target count');
assert.equal(areaModel.areaTargetScores.has('lancerID|openingAoeEnemyTargets:pierce:notReady'), false,
  'do not reuse ready-cast observations for spells that are not ready');
assert.equal(areaModel.areaTargetScores.has('lancerID|openingAoeAllyTargets:pierce:ready'), false,
  'do not reuse enemy-target observations for allied targets');

const huntressContext = {
  side: 'player2', startingSlot: 'main:5', allies: ['huntressID@m5'],
};
const huntressRecords = [
  { ...huntressContext, heroId: 'huntressID', enemies: ['warriorID@m3'], totalWorth: 20 },
  { ...huntressContext, heroId: 'huntressID', enemies: ['warriorID@m0'], totalWorth: 0 },
];
const independentRecords = [
  { heroId: 'otherID', side: 'player2', startingSlot: 'main:5', totalWorth: 0,
    features: { firstTurnProjectileTargetAvailable: 1 } },
  { heroId: 'otherID', side: 'player2', startingSlot: 'main:5', totalWorth: 20,
    features: { firstTurnProjectileTargetAvailable: 0 } },
];
const learned = buildMediumAI2StartingValueModel([...huntressRecords, ...independentRecords], {
  globalPriorWeight: 0, heroPriorWeight: 0, rowPriorWeight: 0,
  featurePriorWeight: 0, maxFeatureAdjustment: 20,
});
const scoreProjectile = (heroId, available) => scoreMediumAI2StartingValue(learned, {
  hero: { id: heroId }, slotType: 'main', slotIndex: 5,
}, { side: 'player2', features: { firstTurnProjectileTargetAvailable: available } });
assert(scoreProjectile('huntressID', 1).meanWorth > scoreProjectile('huntressID', 0).meanWorth,
  'learn Huntress target availability from her observed outcomes');
assert(scoreProjectile('otherID', 1).meanWorth < scoreProjectile('otherID', 0).meanWorth,
  'formation effects can differ between heroes');
assert.equal(scoreProjectile('unseenID', 0).featureAdjustment, 0,
  'do not apply another hero’s formation adjustment to an unseen hero');
const huntressChoice = { hero: { id: 'huntressID' }, slotType: 'main', slotIndex: 5 };
const scoreRoster = (enemies) => scoreMediumAI2StartingValue(learned, huntressChoice, {
  side: 'player2', allies: ['huntressID@m5'], enemies,
}).meanWorth;
assert(scoreRoster(['warriorID@m3']) > scoreRoster(['warriorID@m0']),
  'score actual draft rosters using the learned opening projectile opportunity');

const staleRecord = { ...huntressRecords[0], features: { firstTurnProjectileTargetAvailable: 0 } };
const refreshed = buildMediumAI2StartingValueModel([staleRecord, huntressRecords[1]], {
  globalPriorWeight: 0, heroPriorWeight: 0, rowPriorWeight: 0,
  featurePriorWeight: 0, maxFeatureAdjustment: 20,
});
assert(refreshed.featureScores.has('huntressID|firstTurnProjectileTargetAvailable:1'),
  'recompute old stored features from the starting rosters');

const subject = HEROES.find((entry) => entry.id === 'huntressID');
const teammates = HEROES.filter((entry) => entry.id !== subject.id && entry.draftable !== false)
  .sort((left, right) => getMediumAI2HeroEcv(left) - getMediumAI2HeroEcv(right));
const makeRoster = (heroes) => [
  `${subject.id}@m0`,
  ...heroes.map((entry, index) => `${entry.id}@${index < 4 ? `m${index + 1}` : `r${index - 4}`}`),
];
const lowRoster = makeRoster(teammates.slice(0, 6));
const highRoster = makeRoster(teammates.slice(-6));
const lowEcv = getMediumAI2RosterEcv(lowRoster.slice(1));
const highEcv = getMediumAI2RosterEcv(highRoster.slice(1));
const trainingRecord = (allies, totalWorth) => ({
  heroId: subject.id, side: 'player2', startingSlot: 'main:0', allies, enemies: [], totalWorth,
});
const ecvModel = buildMediumAI2StartingValueModel([
  trainingRecord(lowRoster, 10), trainingRecord(lowRoster, 10),
  trainingRecord(highRoster, 50), trainingRecord(highRoster, 50),
], { ecvPriorWeight: 0, maxEcvAdjustment: 100 });
const ecvChoice = { hero: subject, slotType: 'main', slotIndex: 0 };
const ecvScore = (alliedEcv, alliedCount, availableEcvMean) => scoreMediumAI2StartingValue(
  ecvModel, ecvChoice, { alliedEcv, alliedCount, availableEcvMean },
);
assert(ecvScore(lowEcv, 6).ecvAdjustment < 0);
assert(ecvScore(highEcv, 6).ecvAdjustment > 0,
  'learn whether a hero performs better with stronger teammates');
const inverseModel = buildMediumAI2StartingValueModel([
  trainingRecord(lowRoster, 50), trainingRecord(highRoster, 10),
], { ecvPriorWeight: 0, maxEcvAdjustment: 100 });
assert(scoreMediumAI2StartingValue(inverseModel, ecvChoice, {
  alliedEcv: highEcv, alliedCount: 6,
}).ecvAdjustment < 0, 'allow a learned negative relationship rather than assuming high ECV is beneficial');
const center = ecvModel.teammateEcvScores.get(subject.id).meanEcv / 6;
assert.equal(ecvScore(0, 0).ecvAdjustment, 0, 'unknown future picks default to the observed average');
const poolOnly = ecvScore(0, 0, center + 2).ecvAdjustment;
const draftedOnly = ecvScore(center + 2, 1, center).ecvAdjustment;
assert(poolOnly > 0 && poolOnly < draftedOnly * 6,
  'potential future teammates affect the score less than drafted teammates');
const shrunkEcvModel = buildMediumAI2StartingValueModel([
  trainingRecord(lowRoster, 10), trainingRecord(highRoster, 50),
], { ecvPriorWeight: 30 });
assert(Math.abs(shrunkEcvModel.teammateEcvScores.get(subject.id).slope)
  < Math.abs(ecvModel.teammateEcvScores.get(subject.id).slope),
'shrink sparse ECV relationships toward zero');
assert(Math.abs(scoreMediumAI2StartingValue(shrunkEcvModel, ecvChoice, {
  alliedEcv: highEcv + 10000, alliedCount: 6,
}).ecvAdjustment) <= 8, 'cap extreme ECV adjustments');
assert.throws(() => buildMediumAI2StartingValueModel([
  trainingRecord(lowRoster.map((entry, index) => index === 1 ? 'unknownID@m1' : entry), 10),
]), /Unknown MediumAI2 roster entry/, 'do not silently train on incomplete hero data');

console.log('MediumAI2 starting-value scorer tests passed');

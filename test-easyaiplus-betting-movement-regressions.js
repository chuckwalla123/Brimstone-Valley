import assert from 'node:assert/strict';

import { evaluateHeroPointsWithOptions } from './src/ai/easyAI.js';
import {
  buildEasyAIPlusMovementCandidates,
  EASY_AI_PLUS_EVALUATION_OPTIONS,
  evaluateEasyAIPlusSetupScore,
} from './src/ai/training/easyAIPlusTeacher.js';
import { HEROES } from './src/heroes.js';
import { deepClone } from './shared/gameLogic.js';

const emptyMain = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null,
  effects: [],
  boardName: `${side}Board`,
  index,
}));

const emptyReserve = (side) => Array.from({ length: 2 }, (_, index) => ({
  hero: null,
  effects: [],
  boardName: `${side}Reserve`,
  index,
}));

const placeHero = (board, index, heroId, overrides = {}) => {
  const hero = deepClone(HEROES.find((entry) => entry.id === heroId));
  assert(hero, `Missing hero fixture: ${heroId}`);
  board[index] = {
    ...board[index],
    hero,
    currentHealth: Number(overrides.currentHealth ?? hero.health ?? 0),
    currentArmor: Number(overrides.currentArmor ?? hero.armor ?? 0),
    currentEnergy: Number(overrides.currentEnergy ?? hero.energy ?? 0),
    currentSpeed: Number(overrides.currentSpeed ?? hero.speed ?? 0),
    currentSpellPower: Number(overrides.currentSpellPower ?? hero.spellPower ?? 0),
    effects: overrides.effects || [],
    _dead: !!overrides.dead,
    _freshCorpse: !!overrides.freshCorpse,
    _castsRemaining: overrides.castsRemaining,
  };
};

const scoreNecromancerRow = (index, { allyCorpse = false, enemyCorpse = false, castsRemaining } = {}) => {
  const p2Main = emptyMain('p2');
  const p2Reserve = emptyReserve('p2');
  const p1Main = emptyMain('p1');
  placeHero(p2Main, index, 'necromancerID', { castsRemaining });
  if (allyCorpse) placeHero(p2Main, 8, 'warriorID', { dead: true, freshCorpse: true });
  if (enemyCorpse) placeHero(p1Main, 8, 'warriorID', { dead: true });
  return evaluateEasyAIPlusSetupScore(p2Main, p2Reserve, p1Main, emptyReserve('p1'));
};

const noCorpseFront = scoreNecromancerRow(0);
const noCorpseMiddle = scoreNecromancerRow(4);
const noCorpseBack = scoreNecromancerRow(2);
assert.equal(noCorpseFront, 0, 'Corpse Explosion should have no setup value without a corpse');
assert.equal(noCorpseMiddle, 0, 'Raise Dead should have no setup value without a corpse');
assert(scoreNecromancerRow(4, { allyCorpse: true }) >= noCorpseMiddle);
assert(scoreNecromancerRow(0, { enemyCorpse: true }) >= noCorpseFront);
assert.equal(
  scoreNecromancerRow(4, { castsRemaining: { middle: 0 } }),
  0,
  'An exhausted Raise Dead cast should not incur a no-corpse setup penalty',
);

const p2Main = emptyMain('p2');
const p2Reserve = emptyReserve('p2');
const p1Main = emptyMain('p1');
const p1Reserve = emptyReserve('p1');
placeHero(p2Main, 0, 'rogueID');
placeHero(p2Main, 1, 'warriorID');
placeHero(p2Main, 3, 'warriorID');
placeHero(p2Main, 4, 'warriorID');
placeHero(p2Reserve, 0, 'warriorID');
const rogueCandidates = buildEasyAIPlusMovementCandidates(p2Main, p2Reserve, p1Main, p1Reserve);
assert(
  rogueCandidates.some((candidate) => candidate.sourceId === 'p2Reserve:0' && candidate.destinationId.startsWith('p2:')),
  'The reserve hero should still be eligible to fill an open main-board slot',
);
const rogueValues = [0, 1, 2].map((index) => evaluateHeroPointsWithOptions(
  HEROES.find((hero) => hero.id === 'rogueID'),
  index,
  true,
  p1Main,
  p1Reserve,
  p2Main,
  p2Reserve,
  p2Main[0],
  EASY_AI_PLUS_EVALUATION_OPTIONS,
));
assert(rogueValues.every(Number.isFinite), 'Rogue row spell evaluations should produce finite values');
assert(rogueValues.some((value) => value > 0), 'Rogue should receive value from at least one active spell row');

const axemanMain = emptyMain('p2');
const axemanReserve = emptyReserve('p2');
const enemyMain = emptyMain('p1');
placeHero(axemanMain, 2, 'axemanID', {
  currentSpellPower: 2,
  effects: [{ name: 'Power', kind: 'buff', modifiers: { spellPower: 2 } }],
});
placeHero(enemyMain, 0, 'warriorID');
const axemanMoves = buildEasyAIPlusMovementCandidates(
  axemanMain,
  axemanReserve,
  enemyMain,
  emptyReserve('p1'),
);
const axemanAttackMove = axemanMoves.find((candidate) =>
  candidate.sourceId === 'p2:2' && candidate.destinationId === 'p2:1'
);
assert(
  axemanAttackMove,
  'Axeman should still consider moving from Sharpen Axe to an attack row',
);
const unbuffedAxeman = deepClone(axemanMain[2]);
unbuffedAxeman.effects = [];
unbuffedAxeman.currentSpellPower = 0;
const buffedAxemanValue = evaluateHeroPointsWithOptions(
  axemanMain[2].hero,
  0,
  true,
  enemyMain,
  [],
  axemanMain,
  [],
  axemanMain[2],
  EASY_AI_PLUS_EVALUATION_OPTIONS,
);
const unbuffedAxemanValue = evaluateHeroPointsWithOptions(
  unbuffedAxeman.hero,
  0,
  true,
  enemyMain,
  [],
  axemanMain,
  [],
  unbuffedAxeman,
  EASY_AI_PLUS_EVALUATION_OPTIONS,
);
assert(buffedAxemanValue > unbuffedAxemanValue, 'Axeman tile value should include Power in attack calculations');

const reserveTestHero = { health: 10, armor: 0, speed: 1 };
const reserveTestTile = { hero: reserveTestHero, currentHealth: 10, currentArmor: 0, effects: [] };
const boardValue = evaluateHeroPointsWithOptions(
  reserveTestHero, 0, true, [], [], [], [], reserveTestTile, EASY_AI_PLUS_EVALUATION_OPTIONS,
);
const reserveValue = evaluateHeroPointsWithOptions(
  reserveTestHero, -1, true, [], [], [], [], reserveTestTile, EASY_AI_PLUS_EVALUATION_OPTIONS,
);
assert.equal(boardValue - reserveValue, 75, 'EasyAIPlus should apply the increased 75-point reserve penalty');

const threatBoard = emptyMain('p2');
placeHero(threatBoard, 0, 'warriorID');
placeHero(threatBoard, 4, 'warriorID', { dead: true });
const necromancerThreatBoard = emptyMain('p1');
placeHero(necromancerThreatBoard, 2, 'necromancerID', {
  castsRemaining: { front: 3 },
});
const target = threatBoard[0];
const targetScoreWithCorpseExplosionCasts = evaluateHeroPointsWithOptions(
  target.hero,
  0,
  true,
  necromancerThreatBoard,
  [],
  threatBoard,
  [],
  target,
  EASY_AI_PLUS_EVALUATION_OPTIONS,
);
necromancerThreatBoard[2]._castsRemaining.front = 0;
const targetScoreWithoutCorpseExplosionCasts = evaluateHeroPointsWithOptions(
  target.hero,
  0,
  true,
  necromancerThreatBoard,
  [],
  threatBoard,
  [],
  target,
  EASY_AI_PLUS_EVALUATION_OPTIONS,
);
assert(
  targetScoreWithCorpseExplosionCasts < targetScoreWithoutCorpseExplosionCasts,
  'Incoming-threat evaluation should honor the Necromancer cast table',
);

console.log('EasyAIPlus betting movement regressions passed');

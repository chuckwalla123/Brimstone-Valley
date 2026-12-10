import test from 'node:test';
import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { EFFECTS } from './src/effects.js';
import { tileNumberToIndex } from './src/targeting.js';
import { evaluateHeroPointsWithOptions, evaluateTileValue } from './src/ai/easyAI.js';
import { evaluateDiseaseOnBoard, evaluateEffectValue } from './src/ai/effectValue.js';
import { makePickDecision } from './src/ai/easyAIPlusAI.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS, evaluateEasyAIPlusBoardAdvantage } from './src/ai/training/easyAIPlusTeacher.js';

const gryphon = HEROES.find(hero => hero.id === 'gryphonID');
const zombie = HEROES.find(hero => hero.id === 'zombieID');
const dummy = { id: 'target', name: 'Target', health: 20, armor: 0, speed: 1, spells: {} };
const empty = () => Array(9).fill(null);
const tile = (hero, overrides = {}) => ({
  hero: { ...hero }, effects: [], currentHealth: hero.health, currentArmor: hero.armor,
  currentSpeed: hero.speed, currentEnergy: hero.energy || 0, ...overrides
});
const evaluate = (hero, index, side, own, enemies) => evaluateTileValue(
  hero, index, side === 'p2', enemies, [], own, [], own[index], EASY_AI_PLUS_EVALUATION_OPTIONS,
);
const approx = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

for (const side of ['p1', 'p2']) {
  const enemySide = side === 'p1' ? 'p2' : 'p1';
  const front = side === 'p1' ? 2 : 0;
  const middle = 4;
  const back = side === 'p1' ? 0 : 2;
  const enemyIndex = number => tileNumberToIndex(number, enemySide);

  test(`${side}: Gryphon evaluates nearest, densest grid and slowest back-row targets`, () => {
    const own = empty(), enemies = empty();
    own[front] = tile(gryphon);
    enemies[enemyIndex(1)] = tile(dummy, { currentArmor: 1 });
    approx(evaluate(gryphon, front, side, own, enemies), 1 + 2 + 6);

    own[front] = null;
    own[middle] = tile(gryphon);
    for (const number of [1, 4, 5, 6, 8, 9]) enemies[enemyIndex(number)] = tile(dummy, { currentArmor: 1 });
    approx(evaluate(gryphon, middle, side, own, enemies), 1 + 16 * 4 / 5);

    own[middle] = null;
    own[back] = tile(gryphon);
    enemies[enemyIndex(7)] = tile(dummy, { currentSpeed: 3 });
    enemies[enemyIndex(8)] = tile(dummy, { currentSpeed: 1, currentArmor: 2 });
    enemies[enemyIndex(9)] = tile(dummy, { currentSpeed: 2 });
    approx(evaluate(gryphon, back, side, own, enemies), 1 + 5 * 4 / 7);
    enemies[enemyIndex(8)]._dead = true;
    approx(evaluate(gryphon, back, side, own, enemies), 1 + 7 * 4 / 7);
  });

  test(`${side}: Zombie scores Clobber and Eat Brains using the actual selected enemies`, () => {
    const own = empty(), enemies = empty();
    own[front] = tile(zombie);
    enemies[enemyIndex(1)] = tile(dummy, { currentSpeed: 3, currentArmor: 0 });
    enemies[enemyIndex(2)] = tile(dummy, { currentSpeed: 1, currentArmor: 2 });
    approx(evaluate(zombie, front, side, own, enemies), 1 + 3);
    own[front] = null;
    own[middle] = tile(zombie);
    enemies.fill(null);
    enemies[3] = tile(dummy);
    enemies[4] = tile(dummy);
    const single = evaluate(zombie, middle, side, own, enemies);
    enemies[5] = tile(dummy);
    const withExtra = evaluate(zombie, middle, side, own, enemies);
    assert.ok(withExtra > single, 'additional target in the affected column increases energy-drain value');
  });

  test(`${side}: Gryphon grid threat applies only to actual selected heroes`, () => {
    const own = empty(), enemies = empty();
    own[middle] = tile(gryphon);
    for (const number of [1, 4, 5, 6, 8, 9]) enemies[enemyIndex(number)] = tile(dummy);
    const score = (number, threatMultiplier) => {
      const index = enemyIndex(number);
      return evaluateHeroPointsWithOptions(
        dummy, index, enemySide === 'p2', own, [], enemies, [], enemies[index],
        { ...EASY_AI_PLUS_EVALUATION_OPTIONS, threatMultiplier },
      );
    };
    assert.ok(score(5, 1) < score(5, 0));
    assert.equal(score(1, 1), score(1, 0));
  });

  test(`${side}: Disease scores selected enemies, their health and current board`, () => {
    const own = empty(), enemies = empty();
    own[back] = tile(zombie);
    const boards = side === 'p1' ? { p1Board: own, p2Board: enemies } : { p1Board: enemies, p2Board: own };
    const owner = { board: side, index: back, tile: own[back] };
    assert.equal(evaluateDiseaseOnBoard(EFFECTS.Disease, owner, boards), 0);
    approx(evaluate(zombie, back, side, own, enemies), 1);
    enemies[enemyIndex(1)] = tile(dummy, { currentArmor: 50, currentHealth: 2 });
    assert.equal(evaluateDiseaseOnBoard(EFFECTS.Disease, owner, boards), 2);
    approx(evaluate(zombie, back, side, own, enemies), 3);
    enemies[enemyIndex(2)] = tile(dummy);
    assert.equal(evaluateDiseaseOnBoard(EFFECTS.Disease, owner, boards), 8);
    approx(evaluate(zombie, back, side, own, enemies), 9);
    enemies[enemyIndex(3)] = tile(dummy, { currentHealth: 1 });
    assert.equal(evaluateDiseaseOnBoard(EFFECTS.Disease, owner, boards), side === 'p1' ? 7 : 8);
  });
}

test('Disease formula respects duration, target health and known empty target lists', () => {
  assert.equal(evaluateEffectValue(EFFECTS.Disease, { useOverrides: false }), 12);
  assert.equal(evaluateEffectValue(EFFECTS.Disease, { useOverrides: false, targetHealths: [2, 20], targetTurns: 3 }), 5);
  assert.equal(evaluateEffectValue(EFFECTS.Disease, { useOverrides: false, targetHealths: [] }), 0);
});

test('EasyAIPlus draft uses its advanced Disease scoring', () => {
  const p1 = empty(), p2 = empty();
  for (let i = 0; i < p2.length; i++) p2[i] = { hero: dummy, _dead: true, effects: [] };
  p2[2] = { hero: null, effects: [] };
  p1[0] = tile(dummy);
  p1[3] = tile(dummy);
  const choice = makePickDecision([zombie], { p1Main: p1, p1Reserve: [], p2Main: p2, p2Reserve: [] });
  assert.equal(choice.slotIndex, 2);
  const advanced = evaluateHeroPointsWithOptions(zombie, 2, true, p1, [], p2, [], null, EASY_AI_PLUS_EVALUATION_OPTIONS);
  const basic = evaluateHeroPointsWithOptions(zombie, 2, true, p1, [], p2, []);
  approx(choice.points, advanced);
  assert.ok(choice.points > basic);
});

test('active Disease contributes to movement scoring on either side, but not in reserve', () => {
  const p1 = empty(), p2 = empty();
  p1[0] = tile(dummy);
  p1[3] = tile(dummy);
  p2[2] = tile(zombie, { _castsRemaining: { back: 0 } });
  const baseline = evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []);
  p2[2].effects.push(EFFECTS.Disease);
  assert.equal(evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []) - baseline, 12);
  const reserve = [p2[2]];
  p2[2] = null;
  const withReserve = evaluateEasyAIPlusBoardAdvantage(p2, reserve, p1, []);
  reserve[0] = { ...reserve[0], effects: [] };
  assert.equal(evaluateEasyAIPlusBoardAdvantage(p2, reserve, p1, []), withReserve);
});

test('Cannibalize scores main-board corpses once and does not credit both sides', () => {
  const p1 = empty(), p2 = empty();
  p2[2] = tile(zombie);
  p1[0] = tile(dummy, { _dead: true, currentHealth: 0 });
  p2[0] = tile(dummy, { _dead: true, currentHealth: 0 });
  const withCorpses = evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []);
  p1[0] = null; p2[0] = null;
  assert.equal(withCorpses - evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []), 2);
  p1[0] = tile(zombie);
  p2[0] = tile(dummy, { _dead: true, currentHealth: 0 });
  const both = evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []);
  p2[0] = null;
  assert.equal(both, evaluateEasyAIPlusBoardAdvantage(p2, [], p1, []));
});

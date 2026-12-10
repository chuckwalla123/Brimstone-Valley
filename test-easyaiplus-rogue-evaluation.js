import assert from 'node:assert/strict';

import { evaluateHeroPointsWithOptions, evaluateTileValue } from './src/ai/easyAI.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS } from './src/ai/training/easyAIPlusTeacher.js';
import { HEROES } from './src/heroes.js';
import { EFFECTS } from './src/effects.js';
import { deepClone } from './shared/gameLogic.js';

const emptyMain = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], boardName: `${side}Board`, index,
}));

const place = (board, index, hero, overrides = {}) => {
  const tile = {
    ...board[index],
    hero: deepClone(hero),
    currentHealth: overrides.health ?? hero.health,
    currentArmor: overrides.armor ?? hero.armor ?? 0,
    currentSpeed: hero.speed ?? 0,
    currentEnergy: overrides.energy ?? hero.energy ?? 0,
    currentSpellPower: overrides.spellPower ?? hero.spellPower ?? 0,
    effects: overrides.effects ?? [],
    _passives: overrides.passives ?? [],
    _castsRemaining: overrides.casts,
    _dead: false,
  };
  board[index] = tile;
  return tile;
};

const rogue = HEROES.find(hero => hero.id === 'rogueID');
assert(rogue, 'Missing Rogue');
const dummy = { id: 'target', health: 20, armor: 0, speed: 0, spells: {} };

const comboValue = (health, armor = 0, options = {}) => {
  const own = emptyMain('p2');
  const enemies = emptyMain('p1');
  const caster = place(own, 2, rogue, { effects: options.effects, casts: options.casts });
  place(enemies, 0, dummy, { health, armor, passives: options.passives });
  place(enemies, 4, dummy, { health: 20, armor: options.secondaryArmor ?? 0 });
  return evaluateTileValue(
    caster.hero, 2, true, enemies, [], own, [], caster, EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
};

assert.equal(comboValue(7), 7, 'Combo should score both 3-damage hits plus its basic-attack baseline');
assert.equal(comboValue(6), 12, 'Two hits totaling lethal damage should add the 5-damage finisher');
assert.equal(comboValue(3), 12, 'A first-hit kill should also trigger exactly one finisher');
assert.equal(comboValue(6, 1), 5, 'Armor should be applied to each hit before checking for lethal damage');
assert.equal(comboValue(4, 1), 10, 'Two armor-reduced hits that kill should trigger the finisher');
assert.equal(comboValue(6, 0, { secondaryArmor: 2 }), 10, 'Finisher damage should account for its target armor');
assert.equal(comboValue(6, 0, { passives: [{ name: 'Undying Rage' }] }), 7,
  'An unused death-prevention passive should prevent the finisher');
assert.equal(comboValue(6, 0, { casts: { back: 0 } }), 1,
  'Combo should contribute no spell damage after its casts are exhausted');
assert.equal(comboValue(8, 0, { effects: [EFFECTS.Fade] }), 15,
  'Fade spell power should boost both Combo hits and its finisher');
assert.equal(comboValue(9, 0, { effects: [EFFECTS.Fade] }), 9,
  'A target surviving both boosted hits should not trigger the finisher');

const threatScore = (primaryHealth, targetIndex, targetArmor = 0, casts = 3, passives = []) => {
  const allies = emptyMain('p2');
  const enemies = emptyMain('p1');
  place(enemies, 0, rogue, { casts: { back: casts } });
  place(allies, 0, dummy, { health: primaryHealth, armor: targetIndex === 0 ? targetArmor : 0, passives });
  if (targetIndex !== 0) place(allies, targetIndex, dummy, { health: 20, armor: targetArmor });
  const tile = allies[targetIndex];
  return evaluateHeroPointsWithOptions(
    tile.hero, targetIndex, true, enemies, [], allies, [], tile, EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
};

const noThreat = threatScore(20, 0, 2, 0);
const doubleHitThreat = threatScore(20, 0, 2);
const ecv = Math.sqrt(20 * (20 + 2 * 6));
assert(Math.abs(noThreat - doubleHitThreat - ecv * 0.75 / 2) < 1e-9,
  'Threat scoring should count both armor-reduced Combo hits with the EasyAIPlus threat multiplier');
assert(threatScore(6, 4) < threatScore(7, 4),
  'The highest-health target should see the finisher threat when the primary target can be killed');
assert.equal(threatScore(6, 4, 0, 3, [{ name: 'Undying Rage' }]), threatScore(7, 4),
  'Death prevention on the primary target should remove the finisher threat');
assert.equal(threatScore(6, 4, 0, 0), threatScore(7, 4, 0, 0),
  'An exhausted Combo should not create finisher threat');

const fadeOwn = emptyMain('p2');
const fadeEnemies = emptyMain('p1');
const fadeRogue = place(fadeOwn, 1, rogue);
place(fadeEnemies, 4, dummy);
const fadeValue = evaluateTileValue(
  fadeRogue.hero, 1, true, fadeEnemies, [], fadeOwn, [], fadeRogue, EASY_AI_PLUS_EVALUATION_OPTIONS,
);
fadeRogue._castsRemaining = { middle: 0 };
const exhaustedFadeValue = evaluateTileValue(
  fadeRogue.hero, 1, true, fadeEnemies, [], fadeOwn, [], fadeRogue, EASY_AI_PLUS_EVALUATION_OPTIONS,
);
assert(fadeValue > exhaustedFadeValue, 'Fade should have a positive effect value while casts remain');

const shadowOwn = emptyMain('p2');
const shadowEnemies = emptyMain('p1');
const shadowRogue = place(shadowOwn, 0, rogue);
place(shadowEnemies, 4, dummy, { armor: 2 });
assert.equal(evaluateTileValue(
  shadowRogue.hero, 0, true, shadowEnemies, [], shadowOwn, [], shadowRogue, EASY_AI_PLUS_EVALUATION_OPTIONS,
), 6, 'Shadow Strike should score its 7 attack power after armor plus its basic-attack baseline');
shadowRogue.effects = [EFFECTS.Fade];
assert.equal(evaluateTileValue(
  shadowRogue.hero, 0, true, shadowEnemies, [], shadowOwn, [], shadowRogue, EASY_AI_PLUS_EVALUATION_OPTIONS,
), 7, 'Fade spell power should increase Shadow Strike damage');

console.log('EasyAIPlus Rogue evaluation regressions passed');

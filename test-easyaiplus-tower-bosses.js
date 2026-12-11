import assert from 'node:assert/strict';

import { evaluateTileValue } from './src/ai/easyAI.js';
import { makeMovementDecision } from './src/ai/easyAIPlusAI.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS, evaluateEasyAIPlusSetupScore } from './src/ai/training/easyAIPlusTeacher.js';
import { executeRound } from './src/battleEngine.js';
import { EFFECTS } from './src/effects.js';
import { buildPayloadFromSpec } from './src/spell.js';
import { SPELLS } from './src/spells.js';
import { AUGMENTS } from './src/tower/augments.js';
import { BOSSES, BOSS_SPELLS } from './src/tower/towerLevels.js';

Object.assign(SPELLS, BOSS_SPELLS);

const board = side => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], boardName: `${side}Board`, index,
}));
const boss = (level, name) => {
  const config = BOSSES[level].find(entry => entry.name === name);
  assert.ok(config);
  return { id: config.id, name, ...config.stats, spells: structuredClone(config.spells), isBoss: true };
};
const place = (tiles, index, hero, overrides = {}) => {
  tiles[index] = {
    ...tiles[index], hero, currentHealth: hero.health, currentArmor: hero.armor,
    currentSpeed: hero.speed, currentEnergy: hero.energy, currentSpellPower: hero.spellPower,
    ...overrides,
  };
  return tiles[index];
};
const dummy = () => ({ id: 'dummy', health: 50, armor: 2, speed: 3, energy: 0, spellPower: 0, spells: {} });
const value = (hero, index, enemies, allies, tile) => evaluateTileValue(
  hero, index, true, enemies, [], allies, [], tile, EASY_AI_PLUS_EVALUATION_OPTIONS,
);

{
  const shadow = boss('level5', 'Shadow Blade');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 1, shadow);
  const target = place(enemies, 4, dummy(), { effects: [EFFECTS.Strength, EFFECTS.Power] });
  const spell = SPELLS[shadow.spells.middle.id];
  const payload = buildPayloadFromSpec(spell.spec, { boardName: 'p2Board', index: 1, tile: caster }, {
    p1Board: enemies, p2Board: allies,
  });
  assert.equal(payload.targets[0].index, 4);
  assert.equal(payload.perTargetPayloads[0].value, 8 + shadow.spellPower + 6);
  const buffedValue = value(shadow, 1, enemies, allies, caster);
  target.effects = [];
  assert.ok(buffedValue > value(shadow, 1, enemies, allies, caster));
  assert.equal(shadow.spells.back.id, 'priorityTarget');
}

{
  const necromancer = boss('level30', 'Necromancer King');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 1, necromancer, { currentEnergy: 4 });
  for (const index of [0, 2, 4, 6, 8]) place(enemies, index, dummy());
  assert.equal(value(necromancer, 1, enemies, allies, caster), 1, 'No debuffs or missing health must not create healing or damage.');
  enemies[4].effects = [EFFECTS.Poison];
  assert.ok(value(necromancer, 1, enemies, allies, caster) > 1, 'Soul Harvest should value eligible damage.');
}

{
  const demon = boss('level5', 'Infernal Demon');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 0, demon, { currentEnergy: 4 });
  place(enemies, 4, dummy());
  const full = value(demon, 0, enemies, allies, caster);
  caster.currentHealth -= 5;
  assert.equal(value(demon, 0, enemies, allies, caster) - full, 5 * demon.speed / demon.spells.front.cost);
}

{
  const cleric = boss('level30', 'Sanctified Hierophant');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 0, cleric, { currentEnergy: 4 });
  const target = place(enemies, 4, dummy());
  const unaugmented = value(cleric, 0, enemies, allies, caster);
  target.hero._towerAugments = Array.from({ length: 5 }, (_, id) => ({ id }));
  assert.equal(value(cleric, 0, enemies, allies, caster) - unaugmented, 10);
}

{
  const golem = boss('level25', 'Blood Golem Alpha');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 2, golem, { currentEnergy: 2 });
  place(enemies, 4, dummy());
  const full = value(golem, 2, enemies, allies, caster);
  caster.currentHealth -= 7;
  assert.equal(value(golem, 2, enemies, allies, caster) - full, 14,
    'Soul Drain should value its spell-power-scaled self-heal only when the caster is injured.');
}

{
  const dragon = boss('level15', 'Dragon Elder');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 2, dragon, { currentEnergy: 3 });
  for (const index of [0, 2, 4, 6, 8]) place(enemies, index, dummy());
  const plain = value(dragon, 2, enemies, allies, caster);
  AUGMENTS.poisonSpellsAll.apply(dragon);
  const poisoned = value(dragon, 2, enemies, allies, caster);
  assert.ok(poisoned > plain, 'Gale must value its poison augment on each enemy.');
  assert.equal(dragon.spells.back.casts, 2);
  caster._castsRemaining = { front: 6, middle: 2, back: 0 };
  const choice = makeMovementDecision(allies, [], { movementPhase: { sequence: ['p2'], index: 0 } }, enemies, []);
  assert.notEqual(choice.destinationId, 'p2:2', 'The boss should leave Gale after its casts are exhausted.');
}

{
  const dragon = boss('level15', 'Dragon Elder');
  const allies = board('p2');
  const enemies = board('p1');
  place(allies, 1, dragon, { currentSpeed: 0, currentEnergy: 8 });
  for (const index of [0, 1]) place(enemies, index, { ...dummy(), speed: 0 });
  const casts = [];
  const result = await executeRound({
    p1Board: enemies, p2Board: allies, p1Reserve: [], p2Reserve: [], priorityPlayer: 'player1', roundNumber: 1,
  }, {
    castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0, quiet: true,
    skipAnimationDelays: true,
    onStep: step => {
      if (step.lastAction?.type === 'cast' && step.lastAction.spellId === 'poisonBreath') casts.push(step);
    },
  });
  assert.equal(casts.length, 2, 'Poison Breath must stop after two casts even with energy remaining.');
  assert.equal(result.p2Board[1]._castsRemaining.front, 6);
  assert.equal(result.p2Board[1]._castsRemaining.middle, 0);
  const choice = makeMovementDecision(result.p2Board, [], { movementPhase: { sequence: ['p2'], index: 0 } }, result.p1Board, []);
  assert.notEqual(choice.destinationId, 'p2:1', 'The boss should leave Poison Breath after its casts are exhausted.');
}

{
  const dragon = boss('level15', 'Dragon Elder');
  AUGMENTS.poisonSpellsAll.apply(dragon);
  const allies = board('p2');
  const enemies = board('p1');
  place(allies, 2, dragon, {
    currentSpeed: 0, currentEnergy: 3, _castsRemaining: { front: 0, middle: 0, back: 2 },
  });
  for (const index of [0, 4, 8]) place(enemies, index, { ...dummy(), speed: 0 }, { currentEnergy: 0 });
  const result = await executeRound({
    p1Board: enemies, p2Board: allies, p1Reserve: [], p2Reserve: [], priorityPlayer: 'player1', roundNumber: 1,
  }, { castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0, quiet: true, skipAnimationDelays: true });
  const poisoned = result.p1Board.filter(tile => tile?.hero && tile.effects?.some(effect => effect.name === 'Poison'));
  assert.equal(poisoned.length, 3, 'Gale must apply the poison augment to every targeted enemy.');
}

{
  const flame = boss('level5', 'Flame Lord');
  const allies = board('p2');
  const enemies = board('p1');
  place(allies, 2, flame);
  place(enemies, 4, dummy());
  const withoutAugment = evaluateEasyAIPlusSetupScore(allies, [], enemies, []);
  AUGMENTS.burningSpellsAll.apply(flame);
  assert.ok(evaluateEasyAIPlusSetupScore(allies, [], enemies, []) > withoutAugment,
    'Setup scoring must recognize Burn produced by the active spell augment, even after a profile was cached.');
}

{
  const elemental = boss('level20', 'Elemental Fury');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 0, elemental, { currentEnergy: 2 });
  const target = place(enemies, 4, dummy(), { currentArmor: 1 });
  const lowArmor = value(elemental, 0, enemies, allies, caster);
  target.currentArmor = 2;
  assert.ok(value(elemental, 0, enemies, allies, caster) > lowArmor, 'Roots should value its armor-triggered Spores.');
}

{
  const storm = boss('level10', 'Storm Queen');
  const allies = board('p2');
  const enemies = board('p1');
  const caster = place(allies, 2, storm, { currentEnergy: 2 });
  for (const index of [0, 2, 4, 6, 8]) place(enemies, index, dummy());
  const saving = value(storm, 2, enemies, allies, caster);
  caster.currentEnergy = 8;
  assert.ok(value(storm, 2, enemies, allies, caster) > saving, 'An affordable ultimate must outrank the same spell when it requires saving.');
}

console.log('EasyAIPlus tower boss spell regressions passed');

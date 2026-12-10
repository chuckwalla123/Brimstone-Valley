import assert from 'node:assert/strict';

import { evaluateHeroPointsWithOptions, evaluateTileValue } from './src/ai/easyAI.js';
import { EFFECTS } from './src/effects.js';
import { HEROES } from './src/heroes.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS } from './src/ai/training/easyAIPlusTeacher.js';
import { deepClone } from './shared/gameLogic.js';

const emptyBoard = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null,
  effects: [],
  boardName: `${side}Board`,
  index,
}));

const createTile = (hero, overrides = {}) => ({
  hero: deepClone(hero),
  currentHealth: Number(overrides.currentHealth ?? hero.health ?? 0),
  currentArmor: Number(overrides.currentArmor ?? hero.armor ?? 0),
  currentSpeed: Number(overrides.currentSpeed ?? hero.speed ?? 0),
  currentEnergy: Number(overrides.currentEnergy ?? hero.energy ?? 0),
  currentSpellPower: Number(overrides.currentSpellPower ?? hero.spellPower ?? 0),
  effects: overrides.effects ?? [],
  _castsRemaining: overrides.casts,
  _dead: false,
});

const heroById = (id) => {
  const hero = HEROES.find((entry) => entry.id === id);
  assert(hero, `Missing hero fixture: ${id}`);
  return hero;
};

const druid = heroById('druidID');
const warrior = heroById('warriorID');
const dummy = { id: 'dummy', health: 20, armor: 0, speed: 0, energy: 0, spells: {} };

const druidTileValue = (currentSpeed) => {
  const allies = emptyBoard('p2');
  const enemies = emptyBoard('p1');
  const druidTile = createTile(druid, { currentHealth: 2, currentSpeed, currentEnergy: 0 });
  allies[4] = druidTile;
  enemies[4] = createTile(dummy);
  return evaluateTileValue(
    druidTile.hero,
    4,
    true,
    enemies,
    [],
    allies,
    [],
    druidTile,
    EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
};

assert(
  druidTileValue(1) < druidTileValue(2),
  'A slowed Druid must have lower per-turn spell value than an otherwise identical live Druid',
);

const warriorTileValue = (currentEnergy) => {
  const allies = emptyBoard('p2');
  const enemies = emptyBoard('p1');
  const warriorTile = createTile(warrior, { currentEnergy, currentSpeed: 3 });
  allies[0] = warriorTile;
  enemies[2] = createTile(dummy);
  return evaluateTileValue(
    warriorTile.hero,
    0,
    true,
    enemies,
    [],
    allies,
    [],
    warriorTile,
    EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
};

assert(
  warriorTileValue(1) > warriorTileValue(0),
  'Additional live energy must increase a hero’s available spell throughput when it enables another cast',
);

const heroScoreWithEffects = (effects) => {
  const allies = emptyBoard('p2');
  const tile = createTile(warrior, { currentHealth: 10, currentArmor: 0, effects });
  allies[2] = tile;
  return evaluateHeroPointsWithOptions(
    tile.hero,
    2,
    true,
    [],
    [],
    allies,
    [],
    tile,
    EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
};

const noEffectScore = heroScoreWithEffects([]);
const bleedScore = heroScoreWithEffects([EFFECTS.Bleed]);
const regenScore = heroScoreWithEffects([EFFECTS.Regen]);

assert.equal(
  noEffectScore - bleedScore,
  2,
  'Bleed must subtract its equation-based target projection from the afflicted hero',
);
assert.equal(
  regenScore - noEffectScore,
  2,
  'Regen must add its equation-based target projection to the affected hero',
);

console.log('EasyAIPlus live-state evaluation regressions passed');

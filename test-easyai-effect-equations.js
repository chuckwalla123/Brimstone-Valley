import assert from 'node:assert/strict';

import { EFFECTS } from './src/effects.js';
import { HEROES } from './src/heroes.js';
import { evaluateHeroPoints } from './src/ai/easyAI.js';
import { evaluateEffectValue } from './src/ai/effectValue.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS } from './src/ai/training/easyAIPlusTeacher.js';
import { deepClone } from './shared/gameLogic.js';

const hero = (id) => {
  const found = HEROES.find((entry) => entry.id === id);
  assert(found, `Missing hero ${id}`);
  return deepClone(found);
};

const board = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], index, boardName: side,
}));

const place = (tiles, index, id, effects = []) => {
  const entry = hero(id);
  tiles[index] = {
    ...tiles[index],
    hero: entry,
    effects,
    currentHealth: entry.health,
    currentArmor: entry.armor,
    currentEnergy: entry.energy,
    currentSpeed: entry.speed,
    currentSpellPower: entry.spellPower || 0,
  };
};

assert.equal(
  evaluateEffectValue(EFFECTS.IronForge, {
    useOverrides: false,
    useEquations: true,
    targetExpectedTurns: 3,
    targetCurrentEcv: 10,
    targetEcvAfterBuff: 15,
    targetTileValueBefore: 2,
    targetTileValueAfterBuff: 4,
  }),
  8,
  'Expected EasyAI+ equation mode to use Iron Forge ECV and tile-value deltas',
);

const enemyWithoutBuff = board('p1Board');
const enemyWithBuff = board('p1Board');
const allies = board('p2Board');
place(enemyWithoutBuff, 4, 'warriorID');
place(enemyWithBuff, 4, 'warriorID', [EFFECTS.IronForge]);

const scorePilfer = (enemyBoard) => evaluateHeroPoints(
  hero('thiefID'),
  4,
  true,
  enemyBoard,
  [],
  allies,
  [],
  null,
  EASY_AI_PLUS_EVALUATION_OPTIONS,
);

assert(
  scorePilfer(enemyWithBuff) > scorePilfer(enemyWithoutBuff),
  'Expected Pilfer to gain value when it can remove and steal an enemy buff',
);

console.log('EasyAI+ effect equation evaluation tests passed');

import assert from 'node:assert/strict';

import { evaluateHeroPointsWithOptions } from './src/ai/easyAI.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS } from './src/ai/training/easyAIPlusTeacher.js';
import { evaluateEffectValue } from './src/ai/effectValue.js';
import { EFFECTS } from './src/effects.js';

const emptyMain = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], boardName: `${side}Board`, index,
}));

const makeScore = ({ spellId, armor = 0, targetSide = 'p2', multiplier, advanced = true }) => {
  const own = emptyMain(targetSide);
  const enemySide = targetSide === 'p2' ? 'p1' : 'p2';
  const enemies = emptyMain(enemySide);
  const targetIndex = 4;
  const attackerIndex = targetSide === 'p2' ? 2 : 0;
  const targetHero = { id: 'target', health: 20, armor, speed: 2 };
  const attacker = {
    id: 'attacker',
    health: 20,
    armor: 0,
    speed: 2,
    spells: { front: { id: spellId, cost: 1, casts: 1 } },
  };
  own[targetIndex] = { ...own[targetIndex], hero: targetHero, currentHealth: 20, currentArmor: armor };
  enemies[attackerIndex] = {
    ...enemies[attackerIndex],
    hero: attacker,
    currentHealth: 20,
    currentArmor: 0,
    currentSpellPower: 0,
  };
  const options = advanced
    ? { ...EASY_AI_PLUS_EVALUATION_OPTIONS }
    : { advancedSpellEvaluation: false };
  if (multiplier !== undefined) options.threatMultiplier = multiplier;
  return evaluateHeroPointsWithOptions(
    targetHero, targetIndex, targetSide === 'p2', enemies, [], own, [], own[targetIndex], options,
  );
};

assert.equal(EASY_AI_PLUS_EVALUATION_OPTIONS.threatMultiplier, 0.75);
for (const targetSide of ['p1', 'p2']) {
  const unthreatened = makeScore({ spellId: 'shadowStrike', armor: 4, targetSide, multiplier: 0 });
  const fullThreat = makeScore({ spellId: 'shadowStrike', armor: 4, targetSide, multiplier: 1 });
  const reducedThreat = makeScore({ spellId: 'shadowStrike', armor: 4, targetSide });
  assert(Math.abs((unthreatened - reducedThreat) - 0.75 * (unthreatened - fullThreat)) < 1e-9,
    `Damage threat should be weighted by 0.75 for ${targetSide}`);

  const effectFree = makeScore({ spellId: 'timeWarp', targetSide, multiplier: 0 });
  const effectWeighted = makeScore({ spellId: 'timeWarp', targetSide });
  assert(Math.abs(effectFree - effectWeighted - 0.75 * evaluateEffectValue(EFFECTS.TimeWarp)) < 1e-9,
    `Effect threat should be weighted by 0.75 for ${targetSide}`);

  const highThreat = makeScore({ spellId: 'shadowStrike', targetSide });
  assert(Math.abs(highThreat) < 1e-9,
    `Weighted lethal threat should still use the existing survival cap for ${targetSide}`);
}

assert.equal(
  makeScore({ spellId: 'shadowStrike', armor: 4, multiplier: 0, advanced: false }),
  makeScore({ spellId: 'shadowStrike', armor: 4, multiplier: 1, advanced: false }),
  'Regular EasyAI scoring should not use the EasyAIPlus threat multiplier',
);

console.log('EasyAIPlus threat weighting regressions passed');

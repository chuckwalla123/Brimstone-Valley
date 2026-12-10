import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { EFFECTS } from './src/effects.js';
import { evaluateEffectValue } from './src/ai/effectValue.js';
import { buildEasyAIPlusMovementCandidates } from './src/ai/training/easyAIPlusTeacher.js';
import { deepClone } from './shared/gameLogic.js';

const board = side => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], boardName: `${side}Board`, index,
}));
const place = (tiles, index, id, armor) => {
  const hero = deepClone(HEROES.find(entry => entry.id === id));
  assert.ok(hero);
  tiles[index] = {
    ...tiles[index], hero, currentHealth: hero.health, currentArmor: armor ?? hero.armor,
    currentEnergy: 0, currentSpeed: hero.speed, currentSpellPower: 0, effects: [], _dead: false,
  };
};
const scores = (armor, behindArmor = null) => {
  const p1 = board('p1');
  const p2 = board('p2');
  place(p2, 0, 'darkKnightID');
  place(p1, 2, 'warriorID', armor);
  if (behindArmor !== null) place(p1, 0, 'warriorID', behindArmor);
  const candidates = buildEasyAIPlusMovementCandidates(p2, [], p1, []);
  const front = candidates.find(c => c.destinationId === 'p2:0');
  const back = candidates.find(c => c.destinationId === 'p2:2');
  assert.ok(front && back);
  return { front: front.totalScore, back: back.totalScore };
};

assert.equal(evaluateEffectValue(EFFECTS.Treachery, { useOverrides: false, targetArmor: 0 }), 0);
for (const armor of [0, 1]) {
  const result = scores(armor);
  assert.ok(result.front > result.back, `Dark Slash should beat Treachery at ${armor} armor: ${JSON.stringify(result)}`);
}
const shieldedTarget = scores(1, 8);
assert.ok(shieldedTarget.front > shieldedTarget.back,
  `Treachery should evaluate the actual low-armor projectile target, not the armored hero behind it: ${JSON.stringify(shieldedTarget)}`);
const highArmor = scores(5);
assert.ok(highArmor.back > highArmor.front, `Treachery should remain valuable against high armor: ${JSON.stringify(highArmor)}`);
console.log('EasyAIPlus Treachery movement regression tests passed');

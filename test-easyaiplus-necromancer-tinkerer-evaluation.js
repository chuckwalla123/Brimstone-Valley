import assert from 'node:assert/strict';

import { evaluateHeroPointsWithOptions, evaluateTileValue } from './src/ai/easyAI.js';
import {
  EASY_AI_PLUS_EVALUATION_OPTIONS,
  evaluateEasyAIPlusSetupScore,
} from './src/ai/training/easyAIPlusTeacher.js';
import { HEROES } from './src/heroes.js';
import { deepClone } from './shared/gameLogic.js';

const emptyMain = (side) => Array.from({ length: 9 }, (_, index) => ({
  hero: null, effects: [], boardName: `${side}Board`, index,
}));

const heroById = (id) => {
  const hero = HEROES.find(entry => entry.id === id);
  assert(hero, `Missing hero ${id}`);
  return deepClone(hero);
};

const place = (board, index, hero, options = {}) => {
  const tile = {
    ...board[index],
    hero,
    currentHealth: options.dead ? 0 : (options.health ?? hero.health),
    currentArmor: options.armor ?? hero.armor ?? 0,
    currentEnergy: hero.energy ?? 0,
    currentSpeed: hero.speed ?? 0,
    currentSpellPower: hero.spellPower ?? 0,
    effects: [],
    _dead: !!options.dead,
    _freshCorpse: !!options.freshCorpse,
    _castsRemaining: options.casts,
  };
  board[index] = tile;
  return tile;
};

const dummy = { id: 'target', health: 20, armor: 2, speed: 2 };
for (const side of ['p1', 'p2']) {
  const enemySide = side === 'p1' ? 'p2' : 'p1';
  const isP2 = side === 'p2';
  const front = isP2 ? 0 : 2;
  const back = isP2 ? 2 : 0;
  const own = emptyMain(side);
  const enemies = emptyMain(enemySide);
  const necromancer = place(own, front, heroById('necromancerID'));
  const livingEnemy = place(enemies, 4, dummy);
  const evaluateNecromancer = (index = front) => evaluateTileValue(
    necromancer.hero, index, isP2, enemies, [], own, [], necromancer, EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
  const evaluateEnemy = () => evaluateHeroPointsWithOptions(
    livingEnemy.hero, 4, !isP2, own, [], enemies, [], livingEnemy, EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
  assert.equal(evaluateNecromancer(), 1, `${side}: Corpse Explosion has no spell impact without a corpse`);
  assert.equal(evaluateNecromancer(4), 1, `${side}: Raise Dead has no spell impact without an ally corpse`);
  assert(evaluateNecromancer(back) > 1, `${side}: Soul Drain should have value against a living enemy`);
  const noCorpseThreat = evaluateEnemy();
  necromancer._castsRemaining = { front: 0 };
  assert.equal(evaluateEnemy(), noCorpseThreat, `${side}: Corpse Explosion should not threaten living targets without a corpse`);
  if (!isP2) {
    assert.equal(evaluateEasyAIPlusSetupScore(enemies, [], own, []), 0,
      'An opposing Corpse Explosion should not add setup threat without a corpse');
  }
  necromancer._castsRemaining = undefined;

  place(enemies, 8, heroById('warriorID'), { dead: true });
  assert.equal(evaluateNecromancer(), 5,
    `${side}: Corpse Explosion should deal 6 attack power minus 2 armor to its living target`);
  necromancer._castsRemaining = { front: 0 };
  assert.equal(evaluateNecromancer(), 1, `${side}: exhausted Corpse Explosion should have no spell impact`);
  necromancer._castsRemaining = undefined;

  const livingThreatened = evaluateEnemy();
  necromancer._castsRemaining = { front: 0 };
  const livingSafe = evaluateEnemy();
  assert(livingThreatened < livingSafe, `${side}: Corpse Explosion should be counted as incoming threat`);

  place(own, 8, heroById('warriorID'), { dead: true, freshCorpse: true });
  assert(evaluateNecromancer(4) > 1, `${side}: Raise Dead should value a fresh ally corpse`);

  const tinkererBoard = emptyMain(side);
  const turretEnemies = emptyMain(enemySide);
  const tinkerer = place(tinkererBoard, 4, heroById('tinkererID'));
  const turretValue = () => evaluateTileValue(
    tinkerer.hero, 4, isP2, turretEnemies, [], tinkererBoard, [], tinkerer, EASY_AI_PLUS_EVALUATION_OPTIONS,
  );
  assert.equal(turretValue(), 1, `${side}: Turret should not predict damage without a target`);
  const turretTarget = place(turretEnemies, 4, dummy);
  assert.equal(turretValue(), 19,
    `${side}: Turret should value 3 armor-adjusted damage over six rounds, plus the basic-attack baseline`);
  place(turretEnemies, 7, dummy, { health: 10, armor: 0 });
  turretTarget.currentArmor = 5;
  assert.equal(turretValue(), 1,
    `${side}: Turret should target the highest-health enemy even if another enemy has less armor`);
  turretTarget.currentArmor = 2;
  tinkerer._castsRemaining = { middle: 0 };
  assert.equal(turretValue(), 1, `${side}: exhausted Build Turret should have no spell impact`);
}

console.log('EasyAIPlus Necromancer and Tinkerer evaluation regressions passed');

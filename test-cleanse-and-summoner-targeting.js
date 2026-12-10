import assert from 'node:assert/strict';
import { executeRound } from './src/battleEngine.js';
import { EFFECTS } from './src/effects.js';
import { resolveTargets } from './src/targeting.js';

function makeTile(hero, currentHealth = hero.health) {
  return {
    hero: { ...hero },
    currentHealth,
    currentArmor: Number(hero.armor || 0),
    currentSpeed: Number(hero.speed || 0),
    currentEnergy: Number(hero.energy || 0),
    currentSpellPower: Number(hero.spellPower || 0),
    effects: [],
    spellCasts: []
  };
}

function makeHero(id, name, spellId, energy = 0, speed = 0) {
  return {
    id,
    name,
    health: 20,
    armor: 0,
    speed,
    energy,
    spellPower: 0,
    spells: {
      front: { id: spellId, cost: 2, casts: 1 },
      middle: { id: 'basicAttack', cost: 99, casts: 0 },
      back: { id: 'basicAttack', cost: 99, casts: 0 }
    }
  };
}

async function executeBoards(p1Board, p2Board) {
  return executeRound(
    {
      p1Board,
      p2Board,
      p1Reserve: [],
      p2Reserve: [],
      priorityPlayer: 'player1',
      roundNumber: 1,
      phase: 'battle'
    },
    {
      quiet: true,
      castDelayMs: 0,
      reactionDelayMs: 0,
      postCastDelayMs: 0,
      postEffectDelayMs: 0,
      speedMultiplier: 100
    }
  );
}

async function verifyExorcismDoesNotDamageFriendlyEffectOwner() {
  const p1Board = Array(9).fill(null);
  const p2Board = Array(9).fill(null);
  p1Board[0] = makeTile(makeHero('monkID', 'Monk', 'exorcism', 2, 5));
  p1Board[1] = makeTile(makeHero('allyID', 'Ally', 'basicAttack'));
  p1Board[2] = makeTile(makeHero('pyroID', 'Pyro', 'basicAttack'));
  p2Board[0] = makeTile(makeHero('enemyID', 'Enemy', 'basicAttack'));
  p1Board[1].effects = [{
    ...EFFECTS.Burn,
    appliedBy: { boardName: 'p1Board', index: 2, heroId: 'pyroID' }
  }];

  const result = await executeBoards(p1Board, p2Board);
  assert.equal(result.p1Board[2].currentHealth, 20, 'Exorcism must not damage a friendly Pyro that shares an enemy Pyro ID.');
}

function verifySupportMinionOnlyHealsMinionTargets() {
  const p1Board = Array(9).fill(null);
  p1Board[0] = makeTile(makeHero('summonerID', 'Summoner', 'summonerSupportMinion', 2, 5));
  p1Board[1] = makeTile(makeHero('fallenAngelID', 'Fallen Angel', 'basicAttack'), 4);
  p1Board[2] = makeTile(makeHero('minionAllyID', 'Minion Ally', 'basicAttack'), 4);
  p1Board[1].effects = [{ ...EFFECTS.Retribution }];
  p1Board[2].effects = [{ ...EFFECTS.Minion }];

  const targets = resolveTargets(
    [{ type: 'nearestWithEffect', side: 'ally', effectName: 'Minion', max: 2, excludeSelf: true }],
    { boardName: 'p1Board', index: 0 },
    { p1Board, p2Board: [], p3Board: [] }
  );
  assert.deepEqual(targets, [{ board: 'p1', index: 2 }], 'Support Minion must target only allies with Minion.');
}

await verifyExorcismDoesNotDamageFriendlyEffectOwner();
verifySupportMinionOnlyHealsMinionTargets();
console.log('Cleanse ownership and Summoner targeting regressions PASSED');

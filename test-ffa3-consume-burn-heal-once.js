import assert from 'node:assert/strict';
import { executeRound } from './src/battleEngine.js';
import { EFFECTS } from './src/effects.js';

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

function makeDummyEnemy() {
  return {
    id: 'dummyID',
    name: 'Dummy',
    health: 20,
    armor: 0,
    speed: 0,
    energy: 0,
    spellPower: 0,
    spells: {
      front: { id: 'basicAttack', cost: 99, casts: 0 },
      middle: { id: 'basicAttack', cost: 99, casts: 0 },
      back: { id: 'basicAttack', cost: 99, casts: 0 }
    }
  };
}

const fireGolem = {
  id: 'fireGolemID',
  name: 'Fire Golem',
  health: 16,
  armor: 0,
  speed: 5,
  energy: 2,
  spellPower: 0,
  spells: {
    front: { id: 'basicAttack', cost: 99, casts: 0 },
    middle: { id: 'basicAttack', cost: 99, casts: 0 },
    back: { id: 'consumeBurn', cost: 2, casts: 1 }
  }
};

async function run() {
  const logs = [];
  const p1Board = Array(9).fill(null);
  const p2Board = Array(9).fill(null);
  const p3Board = Array(9).fill(null);
  p1Board[0] = makeTile(fireGolem, 5);
  p2Board[0] = makeTile(makeDummyEnemy());
  p3Board[0] = makeTile(makeDummyEnemy());
  p2Board[0].effects = [{ ...EFFECTS.Burn }];
  p3Board[0].effects = [{ ...EFFECTS.Burn }];

  await executeRound(
    {
      p1Board,
      p2Board,
      p3Board,
      p1Reserve: [],
      p2Reserve: [],
      p3Reserve: [],
      priorityPlayer: 'player1',
      roundNumber: 1,
      phase: 'battle',
      gameMode: 'ffa3',
      addLog: (line) => logs.push(String(line || ''))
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

  const casterHealLogs = logs.filter((line) => line.includes('Applied deferred health change 4 to p1Board[0]'));
  const firstTargetDamageLogs = logs.filter((line) => line.includes('Applied deferred health change -4 to p2Board[0]'));
  const secondTargetDamageLogs = logs.filter((line) => line.includes('Applied deferred health change -4 to p3Board[0]'));
  assert.equal(casterHealLogs.length, 1, `Consume Burn should heal the caster once across FFA opponents. Logs: ${logs.join('\n')}`);
  assert.equal(firstTargetDamageLogs.length, 1, 'Consume Burn should damage the first affected opponent.');
  assert.equal(secondTargetDamageLogs.length, 1, 'Consume Burn should damage the second affected opponent.');
  console.log('FFA3 Consume Burn self-heal regression PASSED');
}

run().catch((error) => {
  console.error('FFA3 Consume Burn self-heal regression FAILED:', error);
  process.exit(1);
});

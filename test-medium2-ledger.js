import assert from 'node:assert/strict';

import { getEffectByName } from './src/effects.js';
import { executeRound } from './src/battleEngine.js';
import { applyEffectsToTile } from './src/spell.js';
import {
  assignMediumAI2InstanceIds,
  createMediumAI2ContributionLedger,
  finalizeMediumAI2ContributionLedger,
  observeMediumAI2BattleStep,
  observeMediumAI2EffectRemoval,
} from './src/ai/mediumAI2Ledger.js';

const board = (hero = null) => [{ hero, currentHealth: hero?.health || 0, currentArmor: hero?.armor || 0, effects: [] }];
const hero = (id, name, health, armor = 0) => ({ id, name, health, armor });

const cleanse = { ...hero('clericID', 'Cleric', 8), _instanceId: 'battle-cleric' };
const ally = hero('warriorID', 'Warrior', 10, 2);
const enemy = { ...hero('poisonMageID', 'Poison Mage', 8), _instanceId: 'battle-poison-mage' };
const state = {
  p1Board: board(cleanse),
  p1Reserve: board(ally),
  p2Board: board(enemy),
  p2Reserve: board(),
};

assignMediumAI2InstanceIds(state);
const burn = {
  ...getEffectByName('Burn'),
  appliedByHeroInstanceId: state.p2Board[0].hero._instanceId,
};
state.p1Reserve[0].effects = [burn];

const ledger = createMediumAI2ContributionLedger(state);
const afterCleanse = {
  ...state,
  p1Board: [{ ...state.p1Board[0] }],
  p1Reserve: [{ ...state.p1Reserve[0], effects: [] }],
  p2Board: [{ ...state.p2Board[0] }],
  p2Reserve: [...state.p2Reserve],
};
observeMediumAI2BattleStep(ledger, {
  ...afterCleanse,
  lastAction: {
    type: 'cast',
    caster: { boardName: 'p1Board', index: 0 },
    results: [],
  },
});
observeMediumAI2EffectRemoval(ledger, {
  caster: state.p1Board[0],
  target: state.p1Reserve[0],
  targetBoardName: 'p1Reserve',
  effects: [burn],
});

const afterDamage = {
  ...afterCleanse,
  p2Board: [{ ...afterCleanse.p2Board[0], currentHealth: 5 }],
};
observeMediumAI2BattleStep(ledger, {
  ...afterDamage,
  lastAction: {
    type: 'cast',
    caster: { boardName: 'p1Board', index: 0 },
    results: [{
      target: { boardName: 'p2Board', index: 0 },
      applied: { type: 'damage', amount: 3 },
    }],
  },
});

observeMediumAI2BattleStep(ledger, {
  ...afterDamage,
  lastAction: {
    type: 'cast',
    isBattleCast: true,
    caster: { boardName: 'p1Board', index: 0 },
    results: [{
      target: { boardName: 'p2Board', index: 0 },
      applied: null,
    }],
  },
});

const afterDeferredDamage = {
  ...afterDamage,
  p2Board: [{ ...afterDamage.p2Board[0], currentHealth: 3 }],
};
observeMediumAI2BattleStep(ledger, {
  ...afterDeferredDamage,
  lastAction: { type: 'castApplied' },
});

const entries = finalizeMediumAI2ContributionLedger(ledger, afterDeferredDamage);
const cleric = entries.find((entry) => entry.heroId === 'clericID');
const poisonMage = entries.find((entry) => entry.heroId === 'poisonMageID');

assert(cleric.debuffRemovalValue > 0, 'credit the cleanser with Burn’s remaining dynamic value');
assert.equal(cleric.damage, 5, 'credit direct and deferred cast damage to the caster');
assert.equal(poisonMage.debuffRemovalValue, 0, 'do not credit the original debuff owner for its removal');
assert.equal(cleric.startingEcv, 8);
assert.equal(cleric.totalWorth, cleric.startingEcv + cleric.damage + cleric.healing
  + cleric.debuffRemovalValue + cleric.buffRemovalValue + cleric.unresolvedEffectValue);
assert.equal(entries.find((entry) => entry.heroId === 'warriorID').startingEcv, Math.sqrt(10 * 22));

const deadState = {
  ...afterDeferredDamage,
  p1Reserve: [{ ...afterDeferredDamage.p1Reserve[0], currentHealth: 0, _dead: true }],
};
const deadWarrior = finalizeMediumAI2ContributionLedger(ledger, deadState)
  .find((entry) => entry.heroId === 'warriorID');
assert.equal(deadWarrior.terminalEcv, 0);
assert.equal(deadWarrior.totalWorth, Math.sqrt(10 * 22), 'death does not erase starting ECV');

const makeBattleTile = (id, spellId, energy = 0) => {
  const fighter = {
    ...hero(id, id, 30, 0), speed: 0, energy, spellPower: 0,
    spells: {
      front: { id: spellId, cost: 2, casts: 1 },
      middle: { id: spellId, cost: 2, casts: 1 },
      back: { id: spellId, cost: 2, casts: 1 },
    },
  };
  return { ...board(fighter)[0], currentEnergy: energy, currentSpeed: 0, spellCasts: [] };
};

const runRealRound = async (p1Tile, p2Tile, setup = () => {}) => {
  const p1Board = Array(9).fill(null);
  const p2Board = Array(9).fill(null);
  p1Board[0] = p1Tile;
  p2Board[0] = p2Tile;
  const initial = { p1Board, p2Board, p1Reserve: [], p2Reserve: [] };
  assignMediumAI2InstanceIds(initial);
  const battleLedger = createMediumAI2ContributionLedger(initial);
  setup(initial);
  const result = await executeRound({ ...initial, priorityPlayer: 'player1', roundNumber: 1 }, {
    quiet: true, castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
    postCastDelayMs: 0, skipAnimationDelays: true,
    onStep: (step) => observeMediumAI2BattleStep(battleLedger, step),
    onEffectRemoval: (event) => observeMediumAI2EffectRemoval(battleLedger, event),
  });
  return { result, battleLedger, entries: finalizeMediumAI2ContributionLedger(battleLedger, result) };
};

const cleanseBattle = await runRealRound(
  makeBattleTile('monk', 'exorcism', 2),
  makeBattleTile('source', 'basicAttack'),
  ({ p1Board, p2Board }) => applyEffectsToTile(p1Board[0], [getEffectByName('Burn')], null, {
    boardName: 'p2Board', index: 0, tile: p2Board[0],
  }),
);
assert(cleanseBattle.entries.find((entry) => entry.heroId === 'monk').debuffRemovalValue > 0,
  'real deferred cleanse credits the caster even when the owner ID was assigned after ledger creation');

const dispelBattle = await runRealRound(
  makeBattleTile('dispel', 'demoralizingBlow', 2),
  makeBattleTile('buffed', 'basicAttack'),
  ({ p2Board }) => applyEffectsToTile(p2Board[0], [getEffectByName('Strength')], null, {
    boardName: 'p2Board', index: 0, tile: p2Board[0],
  }),
);
assert(dispelBattle.entries.find((entry) => entry.heroId === 'dispel').buffRemovalValue > 0,
  'real dispel credits removal of an enemy-applied buff');

const effectBattle = await runRealRound(
  makeBattleTile('burner', 'acidPool', 2),
  makeBattleTile('target', 'basicAttack'),
);
const burner = effectBattle.entries.find((entry) => entry.heroId === 'burner');
assert.equal(burner.unresolvedEffectValue, 6, 'remaining Burn is valued at the six-turn effect horizon');
assert.equal(burner.totalWorth, burner.startingEcv + burner.damage + burner.healing
  + burner.debuffRemovalValue + burner.buffRemovalValue + burner.unresolvedEffectValue);
assert.equal(finalizeMediumAI2ContributionLedger(effectBattle.battleLedger, effectBattle.result)
  .find((entry) => entry.heroId === 'burner').unresolvedEffectValue, 6, 'finalization is repeatable');

const buffBattle = await runRealRound(
  makeBattleTile('buffer', 'armorBearer', 2),
  makeBattleTile('opponent', 'basicAttack'),
);
assert(buffBattle.entries.find((entry) => entry.heroId === 'buffer').unresolvedEffectValue > 0,
  'a friendly buff remaining at battle end credits its caster');

const expiringBuffBattle = await runRealRound(
  makeBattleTile('expired-buffer', 'basicAttack'),
  makeBattleTile('opponent', 'basicAttack'),
  ({ p1Board }) => applyEffectsToTile(p1Board[0], [{ ...getEffectByName('Shielded'), duration: 1 }], null, {
    boardName: 'p1Board', index: 0, tile: p1Board[0],
  }),
);
const expiredBuffer = expiringBuffBattle.entries.find((entry) => entry.heroId === 'expired-buffer');
assert.equal(expiredBuffer.unresolvedEffectValue, 0, 'naturally expired effects have no terminal value');
assert.equal(expiredBuffer.buffRemovalValue, 0, 'natural expiration is not a dispel');

const burnOnSummon = {
  ...effectBattle.result,
  p1Board: effectBattle.result.p1Board.map((tile) => tile?.hero
    ? { ...tile, _dead: true, currentHealth: 0 }
    : tile),
  p2Board: effectBattle.result.p2Board.map((tile) => tile?.hero
    ? { ...tile, hero: { ...tile.hero, _mediumAI2InstanceId: undefined } }
    : tile),
};
assert.equal(finalizeMediumAI2ContributionLedger(effectBattle.battleLedger, burnOnSummon)
  .find((entry) => entry.heroId === 'burner').unresolvedEffectValue, 6,
'a dead owner retains credit for effects on living summoned units');

const removalLedger = createMediumAI2ContributionLedger(state);
observeMediumAI2EffectRemoval(removalLedger, {
  caster: state.p1Board[0],
  target: { ...state.p1Reserve[0], hero: { ...state.p1Reserve[0].hero, _mediumAI2InstanceId: undefined } },
  targetBoardName: 'p1Reserve',
  effects: [burn, burn, getEffectByName('Strength')],
});
const removalEntry = removalLedger.entries.get(cleanse._mediumAI2InstanceId);
assert.equal(removalEntry.debuffRemovalValue, 12, 'each removed stack is credited, including on summoned allies');
assert.equal(removalEntry.buffRemovalValue, 0, 'removing a friendly buff is not a beneficial dispel');

const expired = {
  ...effectBattle.result,
  p2Board: effectBattle.result.p2Board.map((tile) => tile?.hero ? { ...tile, effects: [] } : tile),
};
assert.equal(finalizeMediumAI2ContributionLedger(effectBattle.battleLedger, expired)
  .find((entry) => entry.heroId === 'burner').unresolvedEffectValue, 0, 'removed effects have no terminal value');
const deadTarget = {
  ...effectBattle.result,
  p2Board: effectBattle.result.p2Board.map((tile) => tile?.hero ? { ...tile, _dead: true, currentHealth: 0 } : tile),
};
assert.equal(finalizeMediumAI2ContributionLedger(effectBattle.battleLedger, deadTarget)
  .find((entry) => entry.heroId === 'burner').unresolvedEffectValue, 0, 'effects on dead targets have no terminal value');

const runLedgerRound = async (initial, setup = () => {}, stopAfterRoundStart = false) => {
  assignMediumAI2InstanceIds(initial);
  const battleLedger = createMediumAI2ContributionLedger(initial);
  setup(initial);
  const result = await executeRound({ ...initial, priorityPlayer: 'player1', roundNumber: 1 }, {
    quiet: true, castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
    postCastDelayMs: 0, skipAnimationDelays: true, stopAfterRoundStart,
    onStep: (step) => observeMediumAI2BattleStep(battleLedger, step),
    onEffectRemoval: (event) => observeMediumAI2EffectRemoval(battleLedger, event),
  });
  return { result, battleLedger, entries: finalizeMediumAI2ContributionLedger(battleLedger, result) };
};

const makeState = (p1Tiles, p2Tiles) => ({
  p1Board: Array.from({ length: 9 }, (_, index) => p1Tiles[index] || null),
  p2Board: Array.from({ length: 9 }, (_, index) => p2Tiles[index] || null),
  p1Reserve: [],
  p2Reserve: [],
});

const tollOwner = makeBattleTile('toll-owner', 'basicAttack', 2);
const tollTarget = makeBattleTile('toll-target', 'basicAttack', 2);
tollOwner.hero.health = tollTarget.hero.health = 10;
tollOwner.currentHealth = tollTarget.currentHealth = 10;
tollOwner.effects = [getEffectByName('Pay The Toll')];
tollTarget.hero._movedThisMovementPhase = true;
const tollBattle = await runLedgerRound(makeState([tollOwner], [tollTarget]));
assert.equal(tollBattle.entries.find((entry) => entry.heroId === 'toll-owner').damage,
  10 - Math.max(0, tollBattle.result.p2Board[0].currentHealth),
  'an animated Pay The Toll trigger is not queued as a deferred cast or counted twice');
assert.equal(tollBattle.battleLedger.pendingDeferredCasts.length, 0, 'all real casts resolve their own targets');

for (const location of ['dead', 'reserve']) {
  const owner = makeBattleTile(`poison-${location}`, 'basicAttack');
  owner.hero._instanceId = `poison-${location}-battle`;
  const survivor = makeBattleTile('survivor', 'basicAttack');
  const target = makeBattleTile('poison-target', 'basicAttack');
  target.hero.health = target.currentHealth = 10;
  const battle = await runLedgerRound(makeState([owner, survivor], [target]), (initial) => {
    applyEffectsToTile(initial.p2Board[0], [getEffectByName('Poison')], null, {
      boardName: 'p1Board', index: 0, tile: initial.p1Board[0],
    });
    if (location === 'dead') {
      initial.p1Board[0]._dead = true;
      initial.p1Board[0].currentHealth = 0;
    } else {
      initial.p1Reserve[0] = initial.p1Board[0];
      initial.p1Board[0] = null;
    }
  }, true);
  assert.equal(battle.entries.find((entry) => entry.heroId === `poison-${location}`).damage, 2,
    `credit Poison to its owner in ${location}`);
}

const minionOwner = makeBattleTile('minion-owner', 'basicAttack');
minionOwner.hero._instanceId = 'minion-owner-battle';
const minionHost = makeBattleTile('minion-host', 'basicAttack');
const minionTarget = makeBattleTile('minion-target', 'basicAttack');
minionTarget.hero.health = minionTarget.currentHealth = 10;
const minionBattle = await runLedgerRound(makeState([minionOwner, minionHost], [minionTarget]), (initial) => {
  applyEffectsToTile(initial.p1Board[1], [getEffectByName('Minion')], null, {
    boardName: 'p1Board', index: 0, tile: initial.p1Board[0],
  });
  initial.p1Board[0]._dead = true;
  initial.p1Board[0].currentHealth = 0;
}, true);
assert.equal(minionBattle.entries.find((entry) => entry.heroId === 'minion-owner').damage, 2,
  'credit an animated round-start effect to its original owner after their death');
assert.equal(minionBattle.battleLedger.pendingDeferredCasts.length, 0,
  'an animated round-start effect does not leave a deferred cast');

const sporeOwner = makeBattleTile('spore-owner', 'basicAttack');
sporeOwner.hero._instanceId = 'spore-owner-battle';
sporeOwner.hero.health = sporeOwner.currentHealth = 10;
const sporeTarget = makeBattleTile('spore-target', 'basicAttack');
sporeTarget.hero.health = sporeTarget.currentHealth = 10;
sporeTarget.hero._instanceId = 'spore-target-battle';
const sporeBattle = await runLedgerRound(makeState([sporeOwner], [sporeTarget]), (initial) => {
  applyEffectsToTile(initial.p2Board[0], [getEffectByName('Spores')], null, {
    boardName: 'p1Board', index: 0, tile: initial.p1Board[0],
  });
  applyEffectsToTile(initial.p1Board[0], [getEffectByName('Spores')], null, {
    boardName: 'p2Board', index: 0, tile: initial.p2Board[0],
  });
}, true);
assert.equal(sporeBattle.entries.find((entry) => entry.heroId === 'spore-owner').damage, 1);
assert.equal(sporeBattle.entries.find((entry) => entry.heroId === 'spore-owner').healing, 1,
  'credit Spores healing to the applier, not the afflicted enemy');
assert.equal(sporeBattle.entries.find((entry) => entry.heroId === 'spore-target').healing, 1,
  'distinguish the effect host when both heroes have Spores');

const regenOwner = makeBattleTile('regen-owner', 'basicAttack');
regenOwner.hero._instanceId = 'regen-owner-battle';
regenOwner.hero.health = regenOwner.currentHealth = 15;
const regenTarget = makeBattleTile('regen-target', 'basicAttack');
const regenBattle = await runLedgerRound(makeState([regenOwner], [regenTarget]), (initial) => {
  applyEffectsToTile(initial.p1Board[0], [getEffectByName('Regen')], null, {
    boardName: 'p1Board', index: 0, tile: initial.p1Board[0],
  });
}, true);
assert.equal(regenBattle.entries.find((entry) => entry.heroId === 'regen-owner').healing, 0,
  'do not credit Regen that is blocked by the health cap');

const reactionState = {
  p1Board: board({ ...hero('prayer-host', 'Prayer host', 10), _instanceId: 'prayer-host-battle' }),
  p1Reserve: board({ ...hero('prayer-caster', 'Prayer caster', 10), _instanceId: 'prayer-caster-battle' }),
  p2Board: board(hero('reaction-enemy', 'Enemy', 10)),
  p2Reserve: [],
};
assignMediumAI2InstanceIds(reactionState);
const reactionLedger = createMediumAI2ContributionLedger(reactionState);
reactionState.p1Board[0].effects = [{
  ...getEffectByName('Prayer'),
  appliedByHeroInstanceId: 'prayer-caster-battle',
}];
observeMediumAI2BattleStep(reactionLedger, {
  ...reactionState,
  lastAction: {
    type: 'effectPulse',
    target: { boardName: 'p1Reserve', index: 0 },
    ownerBoardName: 'p1Board',
    ownerIndex: 0,
    effectIndex: 0,
    effectName: 'Prayer',
    action: 'heal',
    amount: 1,
  },
});
assert.equal(reactionLedger.entries.get(reactionState.p1Reserve[0].hero._mediumAI2InstanceId).healing, 1,
  'credit reactive healing to the effect applier when the event has no source token');

const attacker = makeBattleTile('attacker', 'basicAttack', 2);
const replaced = makeBattleTile('replaced', 'basicAttack');
attacker.hero.health = attacker.currentHealth = 10;
replaced.hero.health = replaced.currentHealth = 10;
const summonedBattle = await runLedgerRound(makeState([attacker], [replaced]), (initial) => {
  initial.p2Board[0] = makeBattleTile('summoned-enemy', 'basicAttack');
  initial.p2Board[0].hero.health = initial.p2Board[0].currentHealth = 10;
});
assert.equal(summonedBattle.entries.find((entry) => entry.heroId === 'attacker').damage,
  10 - Math.max(0, summonedBattle.result.p2Board[0].currentHealth),
  'credit damage dealt to a unit that was not present when the ledger was created');
assert(summonedBattle.entries.find((entry) => entry.heroId === 'attacker').damage > 0);

const summoner = makeBattleTile('summoner', 'basicAttack');
const summonEnemy = makeBattleTile('summon-enemy', 'basicAttack');
summoner.hero.health = summoner.currentHealth = 10;
summonEnemy.hero.health = summonEnemy.currentHealth = 10;
const summonedAttacker = await runLedgerRound(makeState([summoner], [summonEnemy]), (initial) => {
  const summon = makeBattleTile('summon', 'basicAttack', 2);
  summon.hero._mediumAI2SummonerId = initial.p1Board[0].hero._mediumAI2InstanceId;
  initial.p1Board[1] = summon;
});
assert.equal(summonedAttacker.entries.find((entry) => entry.heroId === 'summoner').damage,
  10 - Math.max(0, summonedAttacker.result.p2Board[0].currentHealth),
  'credit a summoned unit’s attacks to its summoner');
assert(summonedAttacker.entries.find((entry) => entry.heroId === 'summoner').damage > 0);

const necromancer = makeBattleTile('necromancer', 'raiseDead', 2);
necromancer.hero.health = necromancer.currentHealth = 10;
const corpse = makeBattleTile('corpse', 'basicAttack');
corpse._dead = true;
corpse._freshCorpse = true;
corpse.currentHealth = 0;
const raisedEnemy = makeBattleTile('raised-enemy', 'basicAttack', 2);
raisedEnemy.hero.health = raisedEnemy.currentHealth = 10;
const raiseState = makeState([corpse, null, null, necromancer], [raisedEnemy]);
const raisedBattle = await runLedgerRound(raiseState);
assert.equal(raisedBattle.result.p1Board[0].hero.id, 'skeletonID', 'Raise Dead creates a skeleton');
assert.equal(raisedBattle.result.p1Board[0].hero._mediumAI2SummonerId, necromancer.hero._mediumAI2InstanceId,
  'Raise Dead preserves its summoner for ledger attribution');
let skeletonCast = false;
const nextRound = await executeRound({ ...raisedBattle.result, roundNumber: 2 }, {
  quiet: true, castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
  postCastDelayMs: 0, skipAnimationDelays: true,
  onStep: (step) => {
    if (step.lastAction?.type === 'cast' && step.lastAction.caster?.boardName === 'p1Board'
      && step.lastAction.caster.index === 0) skeletonCast = true;
    observeMediumAI2BattleStep(raisedBattle.battleLedger, step);
  },
  onEffectRemoval: (event) => observeMediumAI2EffectRemoval(raisedBattle.battleLedger, event),
});
assert(skeletonCast, 'the raised skeleton attacks in the following round');
assert.equal(finalizeMediumAI2ContributionLedger(raisedBattle.battleLedger, nextRound)
  .find((entry) => entry.heroId === 'necromancer').damage,
10 - Math.max(0, nextRound.p2Board[0].currentHealth),
'credit the real skeleton’s attacks to the necromancer');

console.log('MediumAI2 contribution ledger tests passed');

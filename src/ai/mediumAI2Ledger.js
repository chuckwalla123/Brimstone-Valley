import { evaluateEffectValue } from './effectValue.js';

const BOARD_KEYS = ['p1Board', 'p1Reserve', 'p2Board', 'p2Reserve'];

const getBoardSide = (boardName) => String(boardName || '').startsWith('p1') ? 'player1' : 'player2';

const getTileHealth = (tile) => Math.max(0, Number(
  tile?.currentHealth ?? tile?.hero?.currentHealth ?? tile?.hero?.health ?? 0,
));

const getTileArmor = (tile) => Math.max(0, Number(
  tile?.currentArmor ?? tile?.hero?.currentArmor ?? tile?.hero?.armor ?? 0,
));

const isAlive = (tile) => !!tile?.hero && !tile._dead && getTileHealth(tile) > 0;

const getInstanceId = (tile) => tile?.hero?._mediumAI2InstanceId || null;
const getCreditId = (tile) => getInstanceId(tile) || tile?.hero?._mediumAI2SummonerId || null;

const cloneSnapshot = (snapshot) => Object.fromEntries(BOARD_KEYS.map((key) => [
  key,
  (snapshot?.[key] || []).map((tile) => tile ? {
    ...tile,
    hero: tile.hero ? { ...tile.hero } : null,
    effects: Array.isArray(tile.effects) ? tile.effects.map((effect) => ({ ...effect })) : [],
  } : tile),
]));

const findTile = (snapshot, token) => {
  if (!token?.boardName || !Number.isInteger(token.index)) return null;
  return snapshot?.[token.boardName]?.[token.index] || null;
};

const getEffectOwnerId = (ledger, effect) => {
  const instanceId = effect?.appliedByHeroInstanceId;
  if (!instanceId) return null;
  if (ledger.entries.has(instanceId)) return instanceId;
  return ledger.ownerIdByBattleInstanceId.get(instanceId) || null;
};

const rememberBattleInstanceIds = (ledger, snapshot) => {
  BOARD_KEYS.forEach((boardName) => {
    (snapshot?.[boardName] || []).forEach((tile) => {
      const instanceId = getCreditId(tile);
      if (instanceId && ledger.entries.has(instanceId) && tile.hero._instanceId) {
        ledger.ownerIdByBattleInstanceId.set(tile.hero._instanceId, instanceId);
      }
    });
  });
};

const getEffectValueAtRemoval = (effect, target) => evaluateEffectValue(effect, {
  useOverrides: false,
  targetHealth: getTileHealth(target),
  targetArmor: getTileArmor(target),
  targetTurns: effect?.duration,
});

const addValue = (entries, instanceId, field, amount) => {
  if (!instanceId || !(amount > 0)) return;
  const entry = entries.get(instanceId);
  if (!entry) return;
  entry[field] += amount;
};

const getDeferredCastTargets = (snapshot, action) => {
  const targets = new Map();
  (action?.results || []).forEach((result) => {
    if (result?.applied != null) return;
    const tile = findTile(snapshot, result?.target);
    if (!tile?.hero || !BOARD_KEYS.includes(result.target.boardName)) return;
    const key = `${result.target.boardName}:${result.target.index}`;
    if (targets.has(key)) return;
    targets.set(key, {
      targetId: tile.hero._instanceId || getInstanceId(tile),
      targetSide: getBoardSide(result.target.boardName),
      health: getTileHealth(tile),
      token: result.target,
    });
  });
  return [...targets.values()];
};

const resolveDeferredCast = (ledger, snapshot) => {
  const pending = ledger.pendingDeferredCasts.shift();
  if (!pending) return;
  pending.targets.forEach(({ targetId, targetSide, health, token }) => {
    let currentTile = findTile(snapshot, token);
    if (targetId && (currentTile?.hero?._instanceId || getInstanceId(currentTile)) !== targetId) {
      currentTile = BOARD_KEYS.flatMap((key) => snapshot[key] || []).find((tile) => (
        (tile?.hero?._instanceId || getInstanceId(tile)) === targetId
      ));
      if (!currentTile) return;
    }
    const currentHealth = getTileHealth(currentTile);
    if (pending.casterSide !== targetSide) {
      addValue(ledger.entries, pending.casterId, 'damage', Math.max(0, health - currentHealth));
    } else {
      addValue(ledger.entries, pending.casterId, 'healing', Math.max(0, currentHealth - health));
    }
  });
};

export const observeMediumAI2EffectRemoval = (ledger, { caster, target, targetBoardName, effects }) => {
  const casterId = getCreditId(caster);
  const casterEntry = ledger.entries.get(casterId);
  if (!casterEntry || !BOARD_KEYS.includes(targetBoardName)) return;
  const targetSide = getBoardSide(targetBoardName);
  effects.forEach((effect) => {
    const value = getEffectValueAtRemoval(effect, target);
    if (effect.kind === 'debuff' && casterEntry.side === targetSide) {
      addValue(ledger.entries, casterId, 'debuffRemovalValue', value);
    } else if (effect.kind === 'buff' && casterEntry.side !== targetSide) {
      addValue(ledger.entries, casterId, 'buffRemovalValue', value);
    }
  });
};

const getPulseEffect = (snapshot, action) => {
  const owner = action.ownerBoardName && Number.isInteger(action.ownerIndex)
    ? { boardName: action.ownerBoardName, index: action.ownerIndex }
    : null;
  const tokens = action.effectHost ? [action.effectHost] : [owner, action.target, action.source];
  for (const token of tokens) {
    const tile = findTile(snapshot, token);
    const effect = Number.isInteger(action.effectIndex) ? tile?.effects?.[action.effectIndex] : null;
    if (effect?.name === action.effectName) return effect;
    if (token === owner) {
      const namedEffect = tile?.effects?.find((entry) => entry?.name === action.effectName);
      if (namedEffect) return namedEffect;
    }
  }
  return null;
};

const getEffectivePulseAmount = (tile, action, effect) => {
  const amount = Math.max(0, Number(action.amount || 0));
  if (!effect || !tile?.hero) return amount;
  const health = getTileHealth(tile);
  if (action.action === 'damage') return Math.min(amount, health);
  const rawHealth = Number(tile.currentHealth ?? tile.hero.currentHealth ?? tile.hero.health ?? 0);
  const healedHealth = tile.hero.monster || tile.hero.towerNoHealthCap
    ? rawHealth + amount
    : Math.min(15, rawHealth + amount);
  return Math.max(0, Math.max(0, healedHealth) - health);
};

const observeAction = (ledger, snapshot, action) => {
  if (!action) return null;
  const { entries } = ledger;
  const casterId = getCreditId(findTile(snapshot, action.caster));
  if (action.type === 'cast') {
    (action.results || []).forEach((result) => {
      const target = findTile(snapshot, result.target);
      const applied = result?.applied;
      if (!casterId || !target?.hero || !BOARD_KEYS.includes(result.target.boardName) || !applied) return;
      const caster = entries.get(casterId);
      const targetSide = getBoardSide(result.target.boardName);
      const amount = Math.max(0, Number(applied.amount || 0));
      if (applied.type === 'damage' && caster?.side !== targetSide) addValue(entries, casterId, 'damage', amount);
      if (applied.type === 'heal' && caster?.side === targetSide) addValue(entries, casterId, 'healing', amount);
    });
  }

  if (action.type === 'effectPulse' && ['damage', 'heal'].includes(action.action)) {
    const effect = getPulseEffect(snapshot, action);
    const owner = action.ownerBoardName && Number.isInteger(action.ownerIndex)
      ? { boardName: action.ownerBoardName, index: action.ownerIndex }
      : null;
    const sourceId = getEffectOwnerId(ledger, effect)
      || getCreditId(findTile(snapshot, owner || action.source));
    const source = entries.get(sourceId);
    const target = findTile(snapshot, action.target);
    if (!source || !target?.hero || !BOARD_KEYS.includes(action.target.boardName)) return casterId;
    const targetSide = getBoardSide(action.target.boardName);
    const amount = getEffectivePulseAmount(target, action, effect);
    if (action.action === 'damage' && source.side !== targetSide) addValue(entries, sourceId, 'damage', amount);
    if (action.action === 'heal' && source.side === targetSide) addValue(entries, sourceId, 'healing', amount);
  }
  return casterId;
};

const getTerminalEcv = (tile) => {
  if (!isAlive(tile)) return 0;
  const health = getTileHealth(tile);
  const armor = getTileArmor(tile);
  return Math.sqrt(Math.max(0, health * (health + armor * 6)));
};

export const assignMediumAI2InstanceIds = (state) => {
  let nextId = 0;
  BOARD_KEYS.forEach((boardName) => {
    const stateBoardName = boardName === 'p1Board'
      ? (state?.p1Board ? 'p1Board' : 'p1Main')
      : boardName === 'p2Board'
        ? (state?.p2Board ? 'p2Board' : 'p2Main')
        : boardName;
    (state?.[stateBoardName] || []).forEach((tile, index) => {
      if (!tile?.hero) return;
      tile.hero._mediumAI2InstanceId = `medium2-${nextId}`;
      tile.hero._mediumAI2StartingBoard = stateBoardName;
      tile.hero._mediumAI2StartingIndex = index;
      nextId += 1;
    });
  });
  return state;
};

export const createMediumAI2ContributionLedger = (initialState) => {
  const entries = new Map();
  const ownerIdByBattleInstanceId = new Map();
  BOARD_KEYS.forEach((boardName) => {
    (initialState?.[boardName] || []).forEach((tile, index) => {
      const instanceId = getInstanceId(tile);
      if (!instanceId) return;
      entries.set(instanceId, {
        instanceId,
        heroId: tile.hero.id,
        heroName: tile.hero.name,
        side: getBoardSide(boardName),
        startingBoard: boardName,
        startingIndex: index,
        startingHealth: getTileHealth(tile),
        startingEcv: getTerminalEcv(tile),
        damage: 0,
        healing: 0,
        debuffRemovalValue: 0,
        buffRemovalValue: 0,
        unresolvedEffectValue: 0,
        terminalEcv: 0,
        totalWorth: 0,
      });
      if (tile.hero._instanceId) {
        ownerIdByBattleInstanceId.set(tile.hero._instanceId, instanceId);
      }
    });
  });
  return {
    entries,
    ownerIdByBattleInstanceId,
    pendingDeferredCasts: [],
  };
};

export const observeMediumAI2BattleStep = (ledger, step) => {
  const current = cloneSnapshot(step);
  rememberBattleInstanceIds(ledger, current);
  const casterId = observeAction(ledger, current, step?.lastAction);
  if (step?.lastAction?.type === 'cast' && step.lastAction.isBattleCast && casterId) {
    const targets = getDeferredCastTargets(current, step.lastAction);
    if (targets.length > 0) {
      ledger.pendingDeferredCasts.push({
        casterId,
        casterSide: ledger.entries.get(casterId)?.side || null,
        targets,
      });
    }
  } else if (step?.lastAction?.type === 'castApplied') {
    resolveDeferredCast(ledger, current);
  }
};

export const finalizeMediumAI2ContributionLedger = (ledger, finalState) => {
  const finalSnapshot = cloneSnapshot(finalState);
  rememberBattleInstanceIds(ledger, finalSnapshot);
  ledger.entries.forEach((entry) => {
    entry.terminalEcv = 0;
    entry.unresolvedEffectValue = 0;
  });
  BOARD_KEYS.forEach((boardName) => {
    (finalSnapshot[boardName] || []).forEach((tile) => {
      const entry = ledger.entries.get(getInstanceId(tile));
      if (entry) entry.terminalEcv = getTerminalEcv(tile);
      if (!isAlive(tile)) return;
      (tile.effects || []).forEach((effect) => {
        const ownerId = getEffectOwnerId(ledger, effect);
        const owner = ledger.entries.get(ownerId);
        const targetSide = getBoardSide(boardName);
        if (!owner || !((effect.kind === 'buff' && owner.side === targetSide)
          || (effect.kind === 'debuff' && owner.side !== targetSide))) return;
        addValue(ledger.entries, ownerId, 'unresolvedEffectValue', getEffectValueAtRemoval(effect, tile));
      });
    });
  });
  return [...ledger.entries.values()].map((entry) => ({
    ...entry,
    totalWorth: entry.damage
      + entry.healing
      + entry.debuffRemovalValue
      + entry.buffRemovalValue
      + entry.unresolvedEffectValue
      + entry.startingEcv,
  }));
};

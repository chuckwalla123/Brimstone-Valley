import { HEROES } from '../src/heroes.js';

const HERO_BY_ID = new Map(HEROES.map((hero) => [hero.id, hero]));
const BATTLE_BOARD_KEYS = ['p1Main', 'p2Main', 'p3Main', 'p1Reserve', 'p2Reserve', 'p3Reserve'];

function valuesMatch(left, right) {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch (error) {
    console.error('[BattleWire] Could not compare values:', error);
    return false;
  }
}

export function toSocketSafe(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  const type = typeof value;
  if (type === 'number' || type === 'string' || type === 'boolean') return value;
  if (type !== 'object') return undefined;
  if (depth > 14 || seen.has(value)) return null;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => toSocketSafe(entry, depth + 1, seen));
    }
    const output = {};
    Object.keys(value).forEach((key) => {
      const safeValue = toSocketSafe(value[key], depth + 1, seen);
      if (safeValue !== undefined) output[key] = safeValue;
    });
    return output;
  } finally {
    seen.delete(value);
  }
}

function toBattleWireHero(hero) {
  if (!hero || typeof hero !== 'object') return null;
  const baseHero = HERO_BY_ID.get(hero.id);
  const wireHero = { id: hero.id };
  Object.entries(hero).forEach(([key, value]) => {
    if (key === 'id') return;
    if (!baseHero || !Object.prototype.hasOwnProperty.call(baseHero, key) || !valuesMatch(value, baseHero[key])) {
      wireHero[key] = toSocketSafe(value);
    }
  });
  return wireHero;
}

function toBattleWireTile(tile) {
  if (!tile || typeof tile !== 'object') return null;
  if (!tile.hero) {
    return tile._tileState ? { id: tile.id, _tileState: toSocketSafe(tile._tileState) } : null;
  }
  return {
    id: tile.id,
    hero: toBattleWireHero(tile.hero),
    currentHealth: tile.currentHealth,
    currentArmor: tile.currentArmor,
    currentSpeed: tile.currentSpeed,
    currentEnergy: tile.currentEnergy,
    currentSpellPower: tile.currentSpellPower,
    _castsRemaining: toSocketSafe(tile._castsRemaining),
    _dead: !!tile._dead,
    effects: toSocketSafe(tile.effects || [])
  };
}

function toBattleWireBoard(board) {
  return Array.isArray(board) ? board.map((tile) => toBattleWireTile(tile)) : [];
}

export function toBattleWireState(state) {
  if (!state || typeof state !== 'object') return null;
  const output = {
    priorityPlayer: state.priorityPlayer || 'player1',
    phase: state.phase || 'battle',
    roundNumber: Number(state.roundNumber || 0)
  };
  BATTLE_BOARD_KEYS.forEach((boardKey) => {
    if (Array.isArray(state[boardKey])) output[boardKey] = toBattleWireBoard(state[boardKey]);
  });
  if (state.movementPhase) output.movementPhase = toSocketSafe(state.movementPhase);
  return output;
}

export function toBattleWireStateDelta(previousState, nextState) {
  const delta = { boards: {} };
  BATTLE_BOARD_KEYS.forEach((boardKey) => {
    const previousBoard = Array.isArray(previousState?.[boardKey]) ? previousState[boardKey] : [];
    const nextBoard = Array.isArray(nextState?.[boardKey]) ? nextState[boardKey] : [];
    const changes = [];
    const length = Math.max(previousBoard.length, nextBoard.length);
    for (let index = 0; index < length; index += 1) {
      if (!valuesMatch(previousBoard[index], nextBoard[index])) {
        changes.push([index, nextBoard[index] ?? null]);
      }
    }
    if (changes.length > 0) delta.boards[boardKey] = changes;
  });
  ['priorityPlayer', 'phase', 'roundNumber'].forEach((key) => {
    if (!valuesMatch(previousState?.[key], nextState?.[key])) {
      delta[key] = nextState?.[key] ?? null;
    }
  });
  if (!valuesMatch(previousState?.movementPhase, nextState?.movementPhase)) {
    delta.movementPhase = nextState?.movementPhase ?? null;
  }
  return delta;
}

function removeEmbeddedTiles(value) {
  if (Array.isArray(value)) return value.map((entry) => removeEmbeddedTiles(entry));
  if (!value || typeof value !== 'object') return value;
  const output = {};
  Object.entries(value).forEach(([key, entry]) => {
    if (key !== 'tile') output[key] = removeEmbeddedTiles(entry);
  });
  return output;
}

export function toBattleWireStep(step) {
  if (!step || typeof step !== 'object') return step;
  const { state, ...action } = step;
  const output = removeEmbeddedTiles(toSocketSafe(action));
  if (state && typeof state === 'object') output.state = toBattleWireState(state);
  return output;
}

function hydrateBattleWireHero(hero) {
  if (!hero || typeof hero !== 'object') return hero;
  const baseHero = HERO_BY_ID.get(hero.id);
  return baseHero ? { ...baseHero, ...hero } : hero;
}

function hydrateBattleWireBoard(board) {
  if (!Array.isArray(board)) return [];
  return board.map((tile) => (
    tile && tile.hero ? { ...tile, hero: hydrateBattleWireHero(tile.hero) } : tile
  ));
}

export function hydrateBattleWireState(state) {
  if (!state || typeof state !== 'object') return state;
  const output = { ...state };
  BATTLE_BOARD_KEYS.forEach((boardKey) => {
    if (Array.isArray(state[boardKey])) output[boardKey] = hydrateBattleWireBoard(state[boardKey]);
  });
  return output;
}

export function hydrateBattleWireStep(step, previousState) {
  if (!step || typeof step !== 'object') return step;
  if (step.state) return { ...step, state: hydrateBattleWireState(step.state) };
  if (!step.stateDelta || !previousState) return null;

  const state = { ...previousState };
  const boardChanges = step.stateDelta.boards && typeof step.stateDelta.boards === 'object'
    ? step.stateDelta.boards
    : {};
  Object.entries(boardChanges).forEach(([boardKey, changes]) => {
    if (!Array.isArray(changes)) return;
    const board = Array.isArray(state[boardKey]) ? [...state[boardKey]] : [];
    changes.forEach(([index, tile]) => {
      if (Number.isInteger(index) && index >= 0) {
        board[index] = tile && tile.hero
          ? { ...tile, hero: hydrateBattleWireHero(tile.hero) }
          : tile;
      }
    });
    state[boardKey] = board;
  });
  ['priorityPlayer', 'phase', 'roundNumber'].forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(step.stateDelta, key)) {
      state[key] = step.stateDelta[key];
    }
  });
  if (Object.prototype.hasOwnProperty.call(step.stateDelta, 'movementPhase')) {
    if (step.stateDelta.movementPhase == null) delete state.movementPhase;
    else state.movementPhase = step.stateDelta.movementPhase;
  }
  return { ...step, state };
}

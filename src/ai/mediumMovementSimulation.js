import { executeRound } from '../battleEngine.js';
import { indexToRow } from '../targeting.js';
import { deepClone } from '../../shared/gameLogic.js';
import { buildEasyAIPlusMovementCandidates, compareMovesDeterministically } from './training/easyAIPlusTeacher.js';
import { getMovementSequence } from './training/environment.js';

const isAlive = (tile) => !!tile?.hero && !tile._dead;
const isLocked = (tile, lockedHeroIds) => !!tile?.hero && lockedHeroIds.includes(tile.hero.id);
const isImmobile = (tile) => (tile?.effects || tile?.hero?.effects || []).some((effect) => effect?.preventMovement);
const parseToken = (token) => {
  const match = /^(p[12])(Reserve)?:([0-9]+)$/.exec(token || '');
  if (!match) throw new Error(`Invalid movement token: ${token}`);
  return { side: match[1], reserve: !!match[2], index: Number(match[3]) };
};
const boardFor = (state, token) => state[`${token.side}${token.reserve ? 'Reserve' : 'Main'}`];
const mirror = (board) => [...board].reverse();
const remapP1Token = (token) => {
  const parsed = parseToken(token);
  return parsed.reserve ? `p1Reserve:${parsed.index}` : `p1:${8 - parsed.index}`;
};

const activeSpell = (hero, destination) => {
  const token = parseToken(destination);
  if (token.reserve) return null;
  const row = indexToRow(token.index, 'p2');
  const spell = hero.spells?.[['front', 'middle', 'back'][row]];
  return spell?.spell || spell?.id || null;
};

const candidateIsAllowed = (state, candidate, lockedHeroIds) => {
  const source = parseToken(candidate.sourceId);
  const destination = parseToken(candidate.destinationId);
  const sourceTile = boardFor(state, source)[source.index];
  const destinationTile = boardFor(state, destination)[destination.index];
  return candidate.sourceId === candidate.destinationId
    || (!isLocked(sourceTile, lockedHeroIds) && !isLocked(destinationTile, lockedHeroIds));
};

export const selectMediumMovementCandidates = (state, phase, lockedHeroIds = []) => {
  const opponentHasLastMove = phase.sequence[phase.sequence.length - 1] === 'p1'
    && phase.index < phase.sequence.length - 1;
  const ranked = buildEasyAIPlusMovementCandidates(
    state.p2Main, state.p2Reserve, state.p1Main, state.p1Reserve, { opponentHasLastMove },
  );
  const base = ranked.find((move) => move.sourceId === move.destinationId);
  const byHero = new Map();
  for (const [board, prefix] of [[state.p2Main, 'p2'], [state.p2Reserve, 'p2Reserve']]) {
    board.forEach((tile, index) => {
      if (!isAlive(tile) || isImmobile(tile) || isLocked(tile, lockedHeroIds)) return;
      const sourceId = `${prefix}:${index}`;
      const moves = ranked.filter((move) => move.sourceId === sourceId
        && move.sourceId !== move.destinationId
        && candidateIsAllowed(state, move, lockedHeroIds));
      if (base) moves.push({ ...base, sourceId, destinationId: sourceId });
      moves.sort(compareMovesDeterministically);
      if (!moves.length) return;
      const first = moves[0];
      const firstSpell = activeSpell(tile.hero, first.destinationId);
      const second = moves.find((move) => activeSpell(tile.hero, move.destinationId) !== firstSpell);
      byHero.set(sourceId, second ? [first, second] : [first]);
    });
  }
  return [...byHero.values()];
};

export const hasPotentialRoundStartEffectDeath = (state, lockedHeroIds = []) => (
  state.p2Reserve.some((tile) => isAlive(tile) && !isImmobile(tile) && !isLocked(tile, lockedHeroIds))
  && state.p2Main.some((tile) => isAlive(tile) && !tile.hero.isBoss && !isImmobile(tile) && !isLocked(tile, lockedHeroIds)
    && (tile.effects || tile.hero.effects || []).some((effect) => effect?.pulse?.type === 'damage'))
);

export const predictRoundStartEffectDeaths = async (state, lockedHeroIds = []) => {
  if (!hasPotentialRoundStartEffectDeath(state, lockedHeroIds)) return [];
  const snapshot = deepClone(state);
  const result = await executeRound({
    p1Board: snapshot.p1Main, p1Reserve: snapshot.p1Reserve,
    p2Board: snapshot.p2Main, p2Reserve: snapshot.p2Reserve,
    priorityPlayer: state.priorityPlayer === 'player1' ? 'player2' : 'player1',
    roundNumber: state.roundNumber, lastCastActionBySide: state.lastCastActionBySide,
    gameMode: state.gameMode,
  }, {
    castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0,
    onStep: null, quiet: true, skipAnimationDelays: true, stopAfterRoundStart: true,
  });
  return state.p2Main.flatMap((tile, index) => (
    isAlive(tile) && !tile.hero.isBoss && !isImmobile(tile) && !isLocked(tile, lockedHeroIds)
    && (tile.effects || tile.hero.effects || []).some((effect) => effect?.pulse?.type === 'damage')
    && !isAlive(result.p2Board[index]) ? [index] : []
  ));
};

const applyMove = (state, move) => {
  const source = parseToken(move.sourceId);
  const destination = parseToken(move.destinationId);
  if (source.side !== destination.side) throw new Error('Movement crosses sides');
  const sourceBoard = boardFor(state, source);
  const destinationBoard = boardFor(state, destination);
  const sourceTile = sourceBoard[source.index];
  const destinationTile = destinationBoard[destination.index];
  if (!sourceTile) throw new Error(`Invalid movement ${move.sourceId} -> ${move.destinationId}`);
  const sourceTileState = sourceTile._tileState || null;
  const sourceMine = sourceTile._mine ? { ...sourceTile._mine } : null;
  const destinationTileState = destinationTile?._tileState || null;
  const destinationMine = destinationTile?._mine ? { ...destinationTile._mine } : null;
  sourceBoard[source.index] = destinationTile;
  destinationBoard[destination.index] = sourceTile;
  if (sourceBoard[source.index]) {
    sourceBoard[source.index]._tileState = sourceTileState;
    sourceBoard[source.index]._mine = sourceMine;
  }
  destinationBoard[destination.index]._tileState = destinationTileState;
  destinationBoard[destination.index]._mine = destinationMine;
  if (sourceBoard[source.index]?.hero) sourceBoard[source.index].hero._movedThisMovementPhase = true;
  if (destinationBoard[destination.index].hero) destinationBoard[destination.index].hero._movedThisMovementPhase = true;
};

const getEasyMoves = (state, side, phase, lockedHeroIds) => {
  const p1 = side === 'p1';
  const ownMain = p1 ? mirror(state.p1Main) : state.p2Main;
  const ownReserve = p1 ? state.p1Reserve : state.p2Reserve;
  const enemyMain = p1 ? mirror(state.p2Main) : state.p1Main;
  const enemyReserve = p1 ? state.p2Reserve : state.p1Reserve;
  const opponentHasLastMove = phase.sequence[phase.sequence.length - 1] !== side
    && phase.index < phase.sequence.length - 1;
  const ranked = buildEasyAIPlusMovementCandidates(ownMain, ownReserve, enemyMain, enemyReserve, { opponentHasLastMove });
  const mapped = ranked.map((move) => p1
    ? { ...move, sourceId: remapP1Token(move.sourceId), destinationId: remapP1Token(move.destinationId) }
    : move);
  const allowed = mapped.filter((move) => candidateIsAllowed(state, move, side === 'p2' ? lockedHeroIds : []));
  const noop = [state[`${side}Main`], state[`${side}Reserve`]]
    .flatMap((board, reserve) => board.map((tile, index) => ({ tile, token: `${side}${reserve ? 'Reserve' : ''}:${index}` })))
    .find(({ tile }) => isAlive(tile) && !isImmobile(tile) && !isLocked(tile, side === 'p2' ? lockedHeroIds : []));
  if (!noop) return [];
  const best = allowed[0];
  if (!best || best.delta <= 0) return [{ sourceId: noop.token, destinationId: noop.token }];
  return allowed;
};

const easyMove = (state, side, phase, lockedHeroIds) => getEasyMoves(state, side, phase, lockedHeroIds)[0] || null;

export const evaluateMediumEcv = (state) => {
  const value = (board) => board.reduce((sum, tile) => {
    if (!isAlive(tile)) return sum;
    const health = Math.max(0, Number(tile.currentHealth ?? tile.hero.currentHealth ?? tile.hero.health ?? 0));
    const armor = Number(tile.currentArmor ?? tile.hero.currentArmor ?? tile.hero.armor ?? 0);
    return sum + Math.sqrt(Math.max(0, health * (health + armor * 6)));
  }, 0);
  return value(state.p2Main) + value(state.p2Reserve) - value(state.p1Main) - value(state.p1Reserve);
};

const simulateMediumMovementLine = async (initialState, phase, candidate, lockedHeroIds, responseIndex, {
  executeBattle = executeRound,
  decideMove = easyMove,
}) => {
  const state = deepClone(initialState);
  let sequence = [...phase.sequence];
  let index = phase.index;
  let responseSelected = false;
  applyMove(state, candidate);
  index += 1;

  for (let round = 0; round < 4; round += 1) {
    while (index < sequence.length) {
      const side = sequence[index];
      if (side !== 'p1' && side !== 'p2') throw new Error(`Unsupported movement side: ${side}`);
      let move;
      if (side === 'p1' && !responseSelected) {
        const responses = getEasyMoves(state, side, { sequence, index }, []);
        move = responses[Math.min(responseIndex, responses.length - 1)] || null;
        responseSelected = true;
      } else {
        move = decideMove(state, side, { sequence, index }, round === 0 ? lockedHeroIds : []);
      }
      if (move) applyMove(state, move);
      index += 1;
    }

    state.priorityPlayer = state.priorityPlayer === 'player1' ? 'player2' : 'player1';
    const result = await executeBattle({
      p1Board: state.p1Main, p1Reserve: state.p1Reserve,
      p2Board: state.p2Main, p2Reserve: state.p2Reserve,
      priorityPlayer: state.priorityPlayer, roundNumber: state.roundNumber,
      lastCastActionBySide: state.lastCastActionBySide, gameMode: state.gameMode,
    }, {
      castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
      postCastDelayMs: 0, onStep: null, quiet: true, skipAnimationDelays: true,
    });
    state.p1Main = result.p1Board;
    state.p1Reserve = result.p1Reserve;
    state.p2Main = result.p2Board;
    state.p2Reserve = result.p2Reserve;
    state.priorityPlayer = result.priorityPlayer;
    state.lastCastActionBySide = result.lastCastActionBySide;
    state.roundNumber += 1;
    if (result.winner) {
      const ecv = evaluateMediumEcv(state);
      const normalized = ecv / (1 + Math.abs(ecv));
      if (result.winner === 'player2') return 2 + normalized;
      if (result.winner === 'player1') return -2 + normalized;
      if (result.winner === 'draw') return 0;
      throw new Error(`Unexpected movement simulation winner: ${result.winner}`);
    }
    sequence = getMovementSequence(state.priorityPlayer);
    index = 0;
  }
  const ecv = evaluateMediumEcv(state);
  return ecv / (1 + Math.abs(ecv));
};

export const simulateMediumMovement = async (initialState, phase, candidate, lockedHeroIds = [], options = {}) => {
  const hasOpponentResponse = phase.sequence.slice(phase.index + 1).includes('p1');
  const branchCount = hasOpponentResponse ? 3 : 1;
  let worstScore = Infinity;
  for (let responseIndex = 0; responseIndex < branchCount; responseIndex += 1) {
    worstScore = Math.min(
      worstScore,
      await simulateMediumMovementLine(initialState, phase, candidate, lockedHeroIds, responseIndex, options),
    );
  }
  return worstScore;
};

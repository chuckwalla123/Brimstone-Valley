import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';

import * as medium from '../src/ai/mediumAI.js';
import * as medium2 from '../src/ai/mediumAI2.js';
import * as easyPlus from '../src/ai/easyAIPlusAI.js';
import { executeRound } from '../src/battleEngine.js';
import { HEROES } from '../src/heroes.js';
import LocalGameEngine from '../src/offline/LocalGameEngine.js';
import { isLegalMovementAction } from '../src/ai/training/environment.js';
import { deepClone, makeEmptyMain, makeReserve, processMove } from '../shared/gameLogic.js';

const PICK_ORDER = [
  'player1', 'player2', 'player2', 'player1', 'player1', 'player2', 'player2',
  'player1', 'player1', 'player2', 'player2', 'player1', 'player1', 'player2',
];
const POOL_SIZE = 30;

export function parseOptions(args) {
  const options = { games: 10, seed: 20261107, maxRounds: 60, out: null };
  const keys = { games: 'games', seed: 'seed', 'max-rounds': 'maxRounds', out: 'out', opponent: 'opponent' };
  for (let index = 0; index < args.length; index += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[index]);
    if (!match || !keys[match[1]]) throw new Error(`Unknown argument: ${args[index]}`);
    const value = match[2] === undefined ? args[++index] : match[2];
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`Missing value for --${match[1]}`);
    const key = keys[match[1]];
    if (key === 'out') {
      options.out = value;
      continue;
    }
    if (key === 'opponent') {
      if (!['easyPlus', 'medium2'].includes(value)) throw new Error(`Invalid opponent: ${value}`);
      options.opponent = value;
      continue;
    }
    if (!/^\d+$/.test(value)) throw new Error(`--${match[1]} must be a non-negative integer`);
    const number = Number(value);
    if (!Number.isSafeInteger(number) || (key !== 'seed' && number < 1) || (key === 'seed' && number > 0xffffffff)) {
      throw new Error(`Invalid value for --${match[1]}: ${value}`);
    }
    options[key] = number;
  }
  return options;
}

const randomFromSeed = (initialSeed) => {
  let state = initialSeed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const withRandom = async (seed, callback) => {
  const original = Math.random;
  Math.random = randomFromSeed(seed);
  try {
    return await callback();
  } finally {
    Math.random = original;
  }
};

export class BrowserWorkerForNode {
  constructor(url) {
    this.worker = new NodeWorker(new URL('./medium-match-worker.mjs', import.meta.url), {
      workerData: { moduleUrl: url.href, seed: Math.floor(Math.random() * 0x100000000) },
    });
    this.worker.on('message', (data) => this.onmessage?.({ data }));
    this.worker.on('error', (error) => this.onerror?.({ message: error.message }));
    this.worker.on('messageerror', () => this.onmessageerror?.());
    this.worker.on('exit', (code) => {
      if (code !== 0 && !this.terminated) this.onerror?.({ message: `Worker exited with code ${code}` });
    });
  }
  postMessage(message) { this.worker.postMessage(message); }
  terminate() {
    this.terminated = true;
    return this.worker.terminate();
  }
}

export const draftQueue = () => PICK_ORDER.flatMap((player) => [
  { type: 'ban', player: player === 'player1' ? 'player2' : 'player1' },
  { type: 'pick', player },
]);

const mirrorMain = (board) => [...board].reverse();
const mirrorBoardName = (name) => {
  if (typeof name !== 'string' || !/^p[12](Board|Reserve)?$/.test(name)) return name;
  return `${name.startsWith('p1') ? 'p2' : 'p1'}${name.slice(2)}`;
};
export const player1Perspective = (state, mirrorReferences = false) => {
  const boards = {
    p2Main: mirrorMain(state.p1Main),
    p2Reserve: state.p1Reserve,
    p1Main: mirrorMain(state.p2Main),
    p1Reserve: state.p2Reserve,
  };
  if (!mirrorReferences) return boards;
  const snapshot = deepClone(boards);
  const seen = new WeakSet();
  const visit = (value) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const mirroredIndexes = new Set();
    for (const [boardKey, indexKey] of [
      ['boardName', 'index'], ['board', 'index'], ['appliedByBoardName', 'appliedByIndex'],
      ['ownerBoardName', 'ownerIndex'], ['attackerBoard', 'attackerIndex'],
    ]) {
      const originalBoard = value[boardKey];
      const mirroredBoard = mirrorBoardName(originalBoard);
      if (originalBoard === mirroredBoard) continue;
      value[boardKey] = mirroredBoard;
      if (!originalBoard.endsWith('Reserve') && Number.isInteger(value[indexKey]) && !mirroredIndexes.has(indexKey)) {
        value[indexKey] = 8 - value[indexKey];
        mirroredIndexes.add(indexKey);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(snapshot);
  for (const [key, boardName, player] of [
    ['p1Main', 'p1Board', 'player1'], ['p1Reserve', 'p1Reserve', 'player1'],
    ['p2Main', 'p2Board', 'player2'], ['p2Reserve', 'p2Reserve', 'player2'],
  ]) {
    snapshot[key].forEach((tile, index) => {
      if (!tile) return;
      tile.boardName = boardName;
      tile.index = index;
      tile.player = player;
    });
  }
  return snapshot;
};
const player2Perspective = (state) => ({
  p2Main: state.p2Main,
  p2Reserve: state.p2Reserve,
  p1Main: state.p1Main,
  p1Reserve: state.p1Reserve,
});

export function createGame(seed) {
  const random = randomFromSeed(seed);
  const pool = HEROES.filter((hero) => hero && hero.draftable !== false).map((hero) => deepClone(hero));
  if (pool.length < POOL_SIZE) throw new Error(`Expected at least ${POOL_SIZE} draftable heroes`);
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [pool[index], pool[other]] = [pool[other], pool[index]];
  }
  return {
    phase: 'draft', step: 0, roundNumber: 0, gameMode: 'classic', priorityPlayer: 'player1',
    availableHeroes: pool.slice(0, POOL_SIZE), bans: [],
    p1Main: makeEmptyMain('player1'), p1Reserve: makeReserve('player1'),
    p2Main: makeEmptyMain('player2'), p2Reserve: makeReserve('player2'),
    lastCastActionBySide: null,
  };
}

const decisionSeed = (seed, phase, index) => (seed ^ Math.imul(phase + 1, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0;

const swapPlayer = (player) => player === 'player1' ? 'player2' : 'player1';
const perspectiveActions = (actions, isPlayer2) => isPlayer2
  ? actions : actions.map((action) => ({ ...action, player: swapPlayer(action.player) }));

export async function runDraft(initialState, seed, players = { player1: 'easyPlus', player2: 'medium' }, bots = { medium, medium2, easyPlus }, onProgress = null) {
  let state = initialState;
  const actions = draftQueue();
  const picks = { [players.player1]: [], [players.player2]: [] };
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const isPlayer2 = action.player === 'player2';
    const aiName = players[action.player];
    const ai = bots[aiName];
    const boards = isPlayer2 ? player2Perspective(state) : player1Perspective(state, Object.values(players).includes('medium2'));
    const futureActions = perspectiveActions(actions.slice(index + 1), isPlayer2);
    const before = state.availableHeroes.length;
    if (action.type === 'ban') {
      const hero = await withRandom(decisionSeed(seed, 1, index), () => ai.makeBanDecision(
        state.availableHeroes,
        boards,
        { gameMode: 'classic', draftActions: futureActions },
      ));
      if (!hero || !state.availableHeroes.some((entry) => entry.id === hero.id)) {
        throw new Error(`${action.player} returned an invalid ban at draft step ${index}`);
      }
      state = await processMove(state, { type: 'banHero', hero });
    } else {
      const choice = await withRandom(decisionSeed(seed, 1, index), () => ai.makePickDecision(
        state.availableHeroes, boards, { gameMode: 'classic', draftActions: futureActions },
      ));
      if (!choice?.hero || !state.availableHeroes.some((entry) => entry.id === choice.hero.id)
        || !['main', 'reserve'].includes(choice.slotType) || !Number.isInteger(choice.slotIndex)) {
        throw new Error(`${action.player} returned an invalid pick at draft step ${index}`);
      }
      const slotIndex = !isPlayer2 && choice.slotType === 'main' ? 8 - choice.slotIndex : choice.slotIndex;
      const board = state[`${isPlayer2 ? 'p2' : 'p1'}${choice.slotType === 'main' ? 'Main' : 'Reserve'}`];
      if (slotIndex < 0 || slotIndex >= board.length || board[slotIndex]?.hero) {
        throw new Error(`${action.player} selected an occupied or invalid draft slot`);
      }
      state = await processMove(state, {
        type: 'draftHero', hero: choice.hero, player: action.player, tileIndex: slotIndex, tileType: choice.slotType,
      });
      picks[aiName].push({ hero: choice.hero.id, slotType: choice.slotType, slotIndex });
    }
    if (state.availableHeroes.length !== before - 1) throw new Error(`Draft failed to remove one hero at step ${index}`);
    if (onProgress) onProgress({ phase: 'draft', step: index + 1, total: actions.length, player: action.player, ai: aiName, action: action.type });
  }
  return { state: await processMove(state, { type: 'startBattle' }), picks };
}

const toPlayer1Token = (token) => {
  const match = /^p2(Reserve)?:([0-9]+)$/.exec(token || '');
  if (!match) throw new Error(`Invalid mirrored AI token: ${token}`);
  return match[1] ? `p1Reserve:${match[2]}` : `p1:${8 - Number(match[2])}`;
};

const mirrorLastCast = (lastCast) => {
  if (!lastCast) return null;
  const mirrorAction = (action) => {
    if (!action?.caster) return action;
    const { boardName, index } = action.caster;
    const mirroredBoard = mirrorBoardName(boardName);
    return {
      ...action,
      caster: { ...action.caster, boardName: mirroredBoard, index: /Reserve$/.test(boardName) ? index : 8 - index },
    };
  };
  return { ...lastCast, p1: mirrorAction(lastCast.p2), p2: mirrorAction(lastCast.p1) };
};

async function playMovement(engine, seed, round, stats, players, bots) {
  engine._startMovementPhase();
  while (engine.gameState.movementPhase) {
    const state = engine.gameState;
    const phase = state.movementPhase;
    const side = phase.sequence[phase.index];
    const isPlayer2 = side === 'p2';
    const boards = isPlayer2 ? player2Perspective(state) : player1Perspective(state, Object.values(players).includes('medium2'));
    const sequence = isPlayer2 ? phase.sequence : phase.sequence.map((entry) => entry === 'p1' ? 'p2' : 'p1');
    const decision = await withRandom(decisionSeed(seed, round + 2, phase.index), () => (
      bots[players[isPlayer2 ? 'player2' : 'player1']]
    ).makeMovementDecision(
      boards.p2Main, boards.p2Reserve, { movementPhase: { sequence, index: phase.index } },
      boards.p1Main, boards.p1Reserve, {
        priorityPlayer: isPlayer2 ? state.priorityPlayer : swapPlayer(state.priorityPlayer),
        roundNumber: state.roundNumber + 1,
        lastCastActionBySide: isPlayer2 ? state.lastCastActionBySide : mirrorLastCast(state.lastCastActionBySide),
        gameMode: 'classic',
      },
    ));
    if (!decision?.sourceId || !decision?.destinationId) throw new Error(`${side} returned an invalid movement decision`);
    const move = isPlayer2 ? decision : {
      sourceId: toPlayer1Token(decision.sourceId),
      destinationId: toPlayer1Token(decision.destinationId),
    };
    const legal = isLegalMovementAction({ ...state, movementIndex: phase.index }, { ...move, type: 'move' });
    if (!legal) {
      const main = isPlayer2 ? state.p2Main : state.p1Main;
      const reserve = isPlayer2 ? state.p2Reserve : state.p1Reserve;
      const canMove = [...main, ...reserve].some((tile) => tile?.hero && !tile._dead
        && !(tile.effects || tile.hero.effects || []).some((effect) => effect?.preventMovement));
      if (move.sourceId !== move.destinationId || canMove) {
        throw new Error(`${side} returned an illegal move: ${move.sourceId} -> ${move.destinationId}`);
      }
      stats.forcedSkips += 1;
      engine._advanceMovementPhase();
      continue;
    }
    const previousIndex = phase.index;
    engine._handleMovementMove({ sourceId: move.sourceId, targetId: move.destinationId });
    if (engine.gameState.movementPhase?.index === previousIndex) throw new Error('Movement phase did not advance');
    stats.moves += 1;
  }
}

export async function playGame({ seed, maxRounds, players = { player1: 'easyPlus', player2: 'medium' }, bots = { medium, medium2, easyPlus }, onProgress = null }) {
  const { state, picks } = await runDraft(createGame(seed), seed, players, bots, onProgress);
  return playBattle({ state, picks, seed, maxRounds, players, bots, onProgress });
}

export async function playBattle({ state, picks, seed, maxRounds, players, bots = { medium, medium2, easyPlus }, onProgress = null, battleOptions = {}, onRound = null, onComplete = null }) {
  const engine = new LocalGameEngine();
  engine.gameState = state;
  const stats = { moves: 0, forcedSkips: 0 };
  const gameRandom = randomFromSeed(decisionSeed(seed, 0, 0));
  for (let round = 1; round <= maxRounds; round += 1) {
    const current = engine.gameState;
    if (onRound) onRound(round);
    const originalRandom = Math.random;
    Math.random = gameRandom;
    let result;
    try {
      result = await executeRound({
        p1Board: current.p1Main, p1Reserve: current.p1Reserve,
        p2Board: current.p2Main, p2Reserve: current.p2Reserve,
        priorityPlayer: current.priorityPlayer, roundNumber: round,
        lastCastActionBySide: current.lastCastActionBySide, gameMode: 'classic',
      }, {
        castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
        postCastDelayMs: 0, onStep: null, quiet: true, skipAnimationDelays: true,
        ...battleOptions,
      });
    } finally {
      Math.random = originalRandom;
    }
    engine.gameState = {
      ...current, p1Main: result.p1Board, p1Reserve: result.p1Reserve,
      p2Main: result.p2Board, p2Reserve: result.p2Reserve,
      priorityPlayer: result.priorityPlayer, lastCastActionBySide: result.lastCastActionBySide,
      roundNumber: round,
    };
    if (onProgress && (round % 5 === 0 || result.winner)) onProgress({ phase: 'battle', round });
    if (result.winner) {
      const outcome = result.winner === 'player2' ? players.player2 : result.winner === 'player1' ? players.player1 : result.winner;
      if (![players.player1, players.player2, 'draw'].includes(outcome)) throw new Error(`Unexpected winner: ${result.winner}`);
      if (onComplete) onComplete(engine.gameState);
      return { seed, outcome, rounds: round, ...stats, picks };
    }
    if (round < maxRounds) await playMovement(engine, seed, round, stats, players, bots);
  }
  if (onComplete) onComplete(engine.gameState);
  return { seed, outcome: 'unfinished', rounds: maxRounds, ...stats, picks };
}

const buildReport = (options, games) => {
  const opponent = options.opponent || 'easyPlus';
  const summary = {
    games: games.length,
    mediumWins: games.filter((game) => game.outcome === 'medium').length,
    [`${opponent}Wins`]: games.filter((game) => game.outcome === opponent).length,
    draws: games.filter((game) => game.outcome === 'draw').length,
    unfinished: games.filter((game) => game.outcome === 'unfinished').length,
    averageRounds: games.length ? games.reduce((sum, game) => sum + game.rounds, 0) / games.length : 0,
  };
  if (opponent === 'medium2') {
    summary.mediumWinsAsPlayer1 = games.filter((game) => game.outcome === 'medium' && game.players.player1 === 'medium').length;
    summary.medium2WinsAsPlayer1 = games.filter((game) => game.outcome === 'medium2' && game.players.player1 === 'medium2').length;
    const mediumOnPlayer1 = games.filter((game) => game.players.player1 === 'medium').length;
    return { options, sideBalanced: mediumOnPlayer1 * 2 === games.length, summary, games };
  }
  return { options, mediumSide: 'player2', easyPlusSide: 'player1', summary, games };
};

export async function runMatchup(options, { playGame: gameRunner = playGame } = {}) {
  const originalWorker = globalThis.Worker;
  const originalLog = console.log;
  globalThis.Worker = BrowserWorkerForNode;
  console.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[LocalGameEngine] Movement ')) return;
    originalLog(...args);
  };
  const games = [];
  const opponent = options.opponent || 'easyPlus';
  try {
    if (opponent === 'medium2' && options.out) {
      await writeFile(options.out, `${JSON.stringify(buildReport(options, games), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    }
    for (let index = 0; index < options.games; index += 1) {
      const seed = (options.seed + (opponent === 'medium2' ? Math.floor(index / 2) : index)) >>> 0;
      const players = opponent === 'medium2' && index % 2 === 1
        ? { player1: 'medium', player2: opponent }
        : { player1: opponent, player2: 'medium' };
      if (opponent === 'medium2') console.log(`Starting game ${index + 1}/${options.games} (seed ${seed}, P1 ${players.player1}).`);
      const onProgress = opponent === 'medium2' ? (progress) => {
        if (progress.phase === 'draft') {
          console.log(`  Draft ${progress.step}/${progress.total}: ${progress.ai} ${progress.action}`);
        } else {
          console.log(`  Battle round ${progress.round}`);
        }
      } : null;
      const game = await gameRunner({ seed, maxRounds: options.maxRounds, players, onProgress });
      games.push(opponent === 'medium2' ? { ...game, players } : game);
      console.log(`Game ${index + 1}/${options.games}: ${game.outcome} in ${game.rounds} rounds (seed ${seed}${opponent === 'medium2' ? `, P1 ${players.player1}` : ''})`);
      if (opponent === 'medium2' && options.out) {
        const temporaryOutput = `${options.out}.${process.pid}.tmp`;
        await writeFile(temporaryOutput, `${JSON.stringify(buildReport(options, games), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        await rename(temporaryOutput, options.out);
      }
    }
  } finally {
    console.log = originalLog;
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  }
  return buildReport(options, games);
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const isMedium2 = options.opponent === 'medium2';
  console.log(`Running ${options.games} classic games: ${isMedium2 ? 'Medium vs MediumAI2, alternating sides' : 'Medium P2 vs EasyAI+ P1'} (seed ${options.seed}, max ${options.maxRounds} rounds).`);
  const report = await runMatchup(options);
  console.log(`\nMedium: ${report.summary.mediumWins} wins | ${isMedium2 ? `MediumAI2: ${report.summary.medium2Wins}` : `EasyAI+: ${report.summary.easyPlusWins}`} wins | draws: ${report.summary.draws} | unfinished: ${report.summary.unfinished}`);
  console.log(`Average rounds: ${report.summary.averageRounds.toFixed(1)}. ${isMedium2 ? 'Sides alternate using paired draft pools.' : 'No side swap; Player 1 uses mirrored EasyAI+ decisions.'}`);
  if (options.out) {
    if (!isMedium2) await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Results saved to ${path.resolve(options.out)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('Matchup failed:', error);
    process.exitCode = 1;
  });
}

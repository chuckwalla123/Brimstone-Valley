import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as mediumAI from '../src/ai/mediumAI.js';
import { executeRound } from '../src/battleEngine.js';
import { HEROES } from '../src/heroes.js';
import LocalGameEngine from '../src/offline/LocalGameEngine.js';
import { isLegalMovementAction } from '../src/ai/training/environment.js';
import {
  assignMediumAI2InstanceIds,
  createMediumAI2ContributionLedger,
  finalizeMediumAI2ContributionLedger,
  observeMediumAI2BattleStep,
  observeMediumAI2EffectRemoval,
} from '../src/ai/mediumAI2Ledger.js';
import { extractMediumAI2PositionFeatures } from '../src/ai/mediumAI2Features.js';
import { deepClone, makeEmptyMain, makeReserve, processMove } from '../shared/gameLogic.js';

const DRAFT_POOL_SIZE = 30;
const TEAM_SIZE = 7;
const MAIN_HEROES = 5;
const PICK_ORDER = [
  'player1', 'player2', 'player2', 'player1', 'player1', 'player2', 'player2',
  'player1', 'player1', 'player2', 'player2', 'player1', 'player1', 'player2',
];

const parseArgs = (args) => {
  const options = {
    games: 10,
    maxRounds: 40,
    source: 'mixed',
    out: 'medium2-data.json',
    checkpointEvery: 5,
    progressEvery: 1,
    append: false,
  };
  const keys = {
    games: 'games',
    'max-rounds': 'maxRounds',
    source: 'source',
    out: 'out',
    'checkpoint-every': 'checkpointEvery',
    'progress-every': 'progressEvery',
    append: 'append',
  };
  for (let index = 0; index < args.length; index += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[index]);
    if (!match || !keys[match[1]]) throw new Error(`Unknown argument: ${args[index]}`);
    const key = keys[match[1]];
    if (key === 'append') {
      if (match[2] !== undefined) throw new Error('--append does not take a value');
      options.append = true;
      continue;
    }
    const value = match[2] === undefined ? args[++index] : match[2];
    if (value === undefined || value === '') throw new Error(`Missing value for --${match[1]}`);
    if (key === 'source') {
      if (!['random', 'draft', 'mixed'].includes(value)) throw new Error('--source must be random, draft, or mixed');
      options.source = value;
    } else if (key === 'out') {
      options.out = value;
    } else {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 0 || (key !== 'checkpointEvery' && key !== 'progressEvery' && number < 1)) {
        throw new Error(`Invalid value for --${match[1]}`);
      }
      options[key] = number;
    }
  }
  return options;
};

const shuffle = (values) => {
  const shuffled = [...values];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  return shuffled;
};

const cloneHero = (hero) => {
  const cloned = deepClone(hero);
  cloned.currentHealth = Number(cloned.health || 0);
  cloned.currentArmor = Number(cloned.armor || 0);
  cloned.currentEnergy = Number(cloned.energy || 0);
  cloned.currentSpeed = Number(cloned.speed || 0);
  cloned.currentSpellPower = Number(cloned.spellPower || 0);
  return cloned;
};

const draftableHeroes = () => HEROES.filter((hero) => hero && hero.draftable !== false);

const createRandomTeam = (player, selectedHeroes) => {
  const heroes = selectedHeroes.map(cloneHero);
  const slots = shuffle([0, 1, 2, 3, 4, 5, 6, 7, 8]).slice(0, MAIN_HEROES);
  const main = makeEmptyMain(player);
  const reserve = makeReserve(player);
  slots.forEach((slot, index) => {
    main[slot] = { ...main[slot], hero: heroes[index] };
  });
  heroes.slice(MAIN_HEROES).forEach((hero, index) => {
    reserve[index] = { ...reserve[index], hero };
  });
  return { main, reserve };
};

export const createRandomState = () => {
  const uniqueHeroes = [...new Map(draftableHeroes().map((hero) => [hero.id, hero])).values()];
  if (uniqueHeroes.length < TEAM_SIZE * 2) {
    throw new Error('Random MediumAI2 games require at least 14 distinct draftable heroes');
  }
  const heroes = shuffle(uniqueHeroes);
  const p1 = createRandomTeam('player1', heroes.slice(0, TEAM_SIZE));
  const p2 = createRandomTeam('player2', heroes.slice(TEAM_SIZE, TEAM_SIZE * 2));
  return {
    gameMode: 'classic',
    priorityPlayer: 'player1',
    roundNumber: 0,
    p1Main: p1.main,
    p1Reserve: p1.reserve,
    p2Main: p2.main,
    p2Reserve: p2.reserve,
    lastCastActionBySide: null,
  };
};

const draftQueue = () => PICK_ORDER.flatMap((player) => [
  { type: 'ban', player: player === 'player1' ? 'player2' : 'player1' },
  { type: 'pick', player },
]);

const mirrorMain = (main) => [...main].reverse();
const player1Perspective = (state) => ({
  p2Main: mirrorMain(state.p1Main),
  p2Reserve: state.p1Reserve,
  p1Main: mirrorMain(state.p2Main),
  p1Reserve: state.p2Reserve,
});

const flipPlayer = (player) => player === 'player1' ? 'player2' : 'player1';
const player1Actions = (actions) => actions.map((action) => ({ ...action, player: flipPlayer(action.player) }));

const createDraftState = () => ({
  phase: 'draft',
  gameMode: 'classic',
  priorityPlayer: 'player1',
  roundNumber: 0,
  bans: [],
  availableHeroes: shuffle(draftableHeroes()).slice(0, DRAFT_POOL_SIZE).map(cloneHero),
  p1Main: makeEmptyMain('player1'),
  p1Reserve: makeReserve('player1'),
  p2Main: makeEmptyMain('player2'),
  p2Reserve: makeReserve('player2'),
  lastCastActionBySide: null,
});

const runMediumDraft = async () => {
  let state = createDraftState();
  const actions = draftQueue();
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const isP1 = action.player === 'player1';
    const perspective = isP1 ? player1Perspective(state) : {
      p2Main: state.p2Main, p2Reserve: state.p2Reserve, p1Main: state.p1Main, p1Reserve: state.p1Reserve,
    };
    const futureActions = isP1 ? player1Actions(actions.slice(index + 1)) : actions.slice(index + 1);
    if (action.type === 'ban') {
      const hero = await mediumAI.makeBanDecision(state.availableHeroes, perspective, { draftActions: futureActions });
      if (!hero) throw new Error(`MediumAI did not choose a ban at ${index}`);
      state = await processMove(state, { type: 'banHero', hero });
      continue;
    }
    const choice = await mediumAI.makePickDecision(state.availableHeroes, perspective, {
      gameMode: 'classic',
      draftActions: futureActions,
    });
    if (!choice?.hero) throw new Error(`MediumAI did not choose a pick at ${index}`);
    state = await processMove(state, {
      type: 'draftHero',
      hero: choice.hero,
      player: action.player,
      tileType: choice.slotType,
      tileIndex: isP1 && choice.slotType === 'main' ? 8 - choice.slotIndex : choice.slotIndex,
    });
  }
  return processMove(state, { type: 'startBattle' });
};

const isAlive = (tile) => !!tile?.hero && !tile._dead && Number(tile.currentHealth ?? tile.hero.health ?? 0) > 0;
const sequenceFor = (priorityPlayer) => priorityPlayer === 'player2' ? ['p2', 'p1', 'p1', 'p2'] : ['p1', 'p2', 'p2', 'p1'];

const remapP1Move = (move) => {
  const remap = (token) => {
    if (token.startsWith('p2Reserve:')) return token.replace('p2Reserve:', 'p1Reserve:');
    return `p1:${8 - Number(token.slice('p2:'.length))}`;
  };
  return { sourceId: remap(move.sourceId), destinationId: remap(move.destinationId) };
};

const mediumMove = async (state, side, sequence, index) => {
  if (side === 'p2') return mediumAI.makeMovementDecision(
    state.p2Main, state.p2Reserve, { movementPhase: { sequence, index } }, state.p1Main, state.p1Reserve,
  );
  const mirroredSequence = sequence.map((entry) => entry === 'p1' ? 'p2' : 'p1');
  const move = await mediumAI.makeMovementDecision(
    mirrorMain(state.p1Main), state.p1Reserve, { movementPhase: { sequence: mirroredSequence, index } },
    mirrorMain(state.p2Main), state.p2Reserve,
  );
  return remapP1Move(move);
};

const applyMediumMovement = async (state) => {
  const engine = new LocalGameEngine();
  engine.gameState = { ...state };
  const originalLog = console.log;
  console.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[LocalGameEngine] Movement ')) return;
    originalLog(...args);
  };
  try {
    engine._startMovementPhase();
    while (engine.gameState.movementPhase) {
      const phase = engine.gameState.movementPhase;
      const side = phase.sequence[phase.index];
      const move = await mediumMove(engine.gameState, side, phase.sequence, phase.index);
      if (!move || !isLegalMovementAction({ ...engine.gameState, movementIndex: phase.index }, { ...move, type: 'move' })) {
        engine._advanceMovementPhase();
      } else {
        engine._handleMovementMove({ sourceId: move.sourceId, targetId: move.destinationId });
      }
    }
  } finally {
    console.log = originalLog;
  }
  return engine.gameState;
};

const snapshot = (state) => ({
  p1Board: state.p1Main,
  p1Reserve: state.p1Reserve,
  p2Board: state.p2Main,
  p2Reserve: state.p2Reserve,
});

const getWinner = (state) => {
  const p1 = [...state.p1Main, ...state.p1Reserve].some(isAlive);
  const p2 = [...state.p2Main, ...state.p2Reserve].some(isAlive);
  if (p1 && p2) return null;
  if (!p1 && !p2) return 'draw';
  return p1 ? 'player1' : 'player2';
};

const startingContext = (state, entry) => {
  const ownPrefix = entry.side === 'player1' ? 'p1' : 'p2';
  const enemyPrefix = entry.side === 'player1' ? 'p2' : 'p1';
  const describe = (prefix) => [
    ...(state[`${prefix}Main`] || []).map((tile, index) => tile?.hero ? `${tile.hero.id}@m${index}` : null),
    ...(state[`${prefix}Reserve`] || []).map((tile, index) => tile?.hero ? `${tile.hero.id}@r${index}` : null),
  ].filter(Boolean);
  return {
    startingSlot: entry.startingBoard.endsWith('Reserve') ? `reserve:${entry.startingIndex}` : `main:${entry.startingIndex}`,
    allies: describe(ownPrefix),
    enemies: describe(enemyPrefix),
  };
};

const runBattle = async (initialState, maxRounds) => {
  assignMediumAI2InstanceIds(initialState);
  const start = deepClone(initialState);
  const ledger = createMediumAI2ContributionLedger(snapshot(initialState));
  let state = initialState;
  let winner = null;
  let rounds = 0;
  while (rounds < maxRounds && !winner) {
    rounds += 1;
    const result = await executeRound({
      p1Board: state.p1Main, p1Reserve: state.p1Reserve,
      p2Board: state.p2Main, p2Reserve: state.p2Reserve,
      priorityPlayer: state.priorityPlayer,
      roundNumber: rounds,
      lastCastActionBySide: state.lastCastActionBySide,
      gameMode: 'classic',
    }, {
      castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0,
      quiet: true, skipAnimationDelays: true,
      onStep: (step) => observeMediumAI2BattleStep(ledger, step),
      onEffectRemoval: (event) => observeMediumAI2EffectRemoval(ledger, event),
    });
    state = {
      ...state,
      p1Main: result.p1Board, p1Reserve: result.p1Reserve,
      p2Main: result.p2Board, p2Reserve: result.p2Reserve,
      priorityPlayer: result.priorityPlayer,
      lastCastActionBySide: result.lastCastActionBySide,
      roundNumber: rounds,
    };
    winner = result.winner || getWinner(state);
    if (!winner) state = await applyMediumMovement(state);
  }
  const entries = finalizeMediumAI2ContributionLedger(ledger, snapshot(state));
  return { winner: winner || 'draw', rounds, entries, startingState: start };
};

const aggregate = (records) => {
  const groups = new Map();
  records.forEach((record) => {
    const key = `${record.heroId}|${record.startingSlot}`;
    const group = groups.get(key) || { heroId: record.heroId, heroName: record.heroName, startingSlot: record.startingSlot, samples: 0, totalWorth: 0 };
    group.samples += 1;
    group.totalWorth += record.totalWorth;
    groups.set(key, group);
  });
  return [...groups.values()].map((group) => ({
    ...group,
    meanWorth: Number((group.totalWorth / group.samples).toFixed(4)),
  })).sort((left, right) => right.meanWorth - left.meanWorth);
};

const writeReport = async (report, outputPath) => {
  await writeFile(outputPath, `${JSON.stringify({ ...report, aggregate: aggregate(report.records) }, null, 2)}\n`, 'utf8');
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const report = options.append ? JSON.parse(await readFile(options.out, 'utf8')) : {
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    options,
    completedGames: 0,
    failedGames: 0,
    records: [],
  };
  if (report.schemaVersion !== 3) {
    throw new Error('Cannot append to a MediumAI2 report with an incompatible schema; generate a new report instead.');
  }
  report.generatedAt = new Date().toISOString();
  report.options = options;
  const startingGame = Number(report.completedGames || 0) + Number(report.failedGames || 0);
  for (let game = 0; game < options.games; game += 1) {
    const source = options.source === 'mixed' ? (game % 2 === 0 ? 'random' : 'draft') : options.source;
    try {
      const initialState = source === 'random' ? createRandomState() : await runMediumDraft();
      const result = await runBattle(initialState, options.maxRounds);
      result.entries.forEach((entry) => {
        const record = {
          source,
          game: startingGame + game + 1,
          winner: result.winner,
          rounds: result.rounds,
          ...entry,
          ...startingContext(result.startingState, entry),
        };
        report.records.push({ ...record, features: extractMediumAI2PositionFeatures(record) });
      });
      report.completedGames += 1;
    } catch (error) {
      report.failedGames += 1;
      console.error(`[medium2-data] Game ${game + 1} failed: ${error?.stack || error}`);
    }
    if (options.progressEvery > 0 && (game + 1) % options.progressEvery === 0) {
      console.log(`[medium2-data] Completed ${game + 1}/${options.games} games`);
    }
    if (options.checkpointEvery > 0 && (game + 1) % options.checkpointEvery === 0) {
      await writeReport(report, options.out);
    }
  }
  await writeReport(report, options.out);
  console.log(`[medium2-data] Wrote ${report.records.length} hero records to ${path.resolve(options.out)}`);
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('[medium2-data] Failed:', error?.stack || error);
    process.exitCode = 1;
  });
}

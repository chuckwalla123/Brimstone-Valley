import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeMovementDecision } from '../src/ai/easyAIPlusAI.js';
import { isLegalMovementAction } from '../src/ai/training/environment.js';
import { executeRound } from '../src/battleEngine.js';
import { HEROES } from '../src/heroes.js';
import LocalGameEngine from '../src/offline/LocalGameEngine.js';
import { SPELLS } from '../src/spells.js';
import { indexToRow } from '../src/targeting.js';
import { getRandomAugments } from '../src/tower/augments.js';
import { BOSSES, getHeroPoolForLevel } from '../src/tower/towerLevels.js';
import { generateBossLevel, getPlayerHeroesForBattle, registerBossSpells } from '../src/tower/towerState.js';
import { deepClone, makeEmptyMain, makeReserve, recomputeModifiers } from '../shared/gameLogic.js';
import { player1Perspective } from './simulate-medium-vs-easyplus.mjs';

const ROWS = ['front', 'middle', 'back'];
const LEVELS = [5, 10, 15, 20, 25, 30];

const seededRandom = seed => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const shuffle = values => {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

export function parseOptions(args) {
  const options = { games: 1, seed: 20261211, maxRounds: 30, level: null, boss: null, out: null };
  const keys = { games: 'games', seed: 'seed', 'max-rounds': 'maxRounds', level: 'level', boss: 'boss', out: 'out' };
  for (let i = 0; i < args.length; i += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match || !keys[match[1]]) throw new Error(`Unknown argument: ${args[i]}`);
    const input = match[2] ?? args[++i];
    if (!input || input.startsWith('--')) throw new Error(`Missing value for --${match[1]}`);
    const key = keys[match[1]];
    if (key === 'out' || key === 'boss') {
      options[key] = input;
    } else {
      if (!/^\d+$/.test(input)) throw new Error(`Invalid --${match[1]}: ${input}`);
      const number = Number(input);
      if (!Number.isSafeInteger(number) || (key !== 'seed' && number < 1) || (key === 'seed' && number > 0xffffffff)) {
        throw new Error(`Invalid --${match[1]}: ${input}`);
      }
      options[key] = number;
    }
  }
  if (options.level !== null && !LEVELS.includes(options.level)) throw new Error('Level must be 5, 10, 15, 20, 25, or 30');
  if (options.boss && !LEVELS.some(level => BOSSES[`level${level}`].some(boss => boss.id === options.boss)
    && (options.level === null || options.level === level))) {
    throw new Error(`Unknown boss for selected levels: ${options.boss}`);
  }
  return options;
}

const applyTowerEffects = tile => {
  const hero = tile.hero;
  tile.effects = (hero._startingEffects || []).map(effect => deepClone(effect));
  if (hero._towerEffects?.length) {
    tile._passives = (hero.passives || []).map(effect => deepClone(effect));
    for (const effect of hero._towerEffects) {
      if (effect.kind === 'passive') tile._passives.push(deepClone(effect));
      else tile.effects.push(deepClone(effect));
    }
  }
  recomputeModifiers(tile);
};

const createPlayerTeam = level => {
  const pool = getHeroPoolForLevel(level).filter(id => HEROES.some(hero => hero.id === id));
  if (pool.length < 5) throw new Error(`Insufficient player heroes for level ${level}`);
  const selectedHeroes = shuffle(pool).slice(0, 5).map(heroId => ({ heroId, augments: [] }));
  for (let rewardLevel = 1; rewardLevel < level; rewardLevel += 1) {
    const cap = 2 + Math.floor(rewardLevel / 5);
    const eligible = selectedHeroes.filter(entry => entry.augments.length < cap);
    if (!eligible.length) throw new Error(`No hero can receive the level ${rewardLevel} augment`);
    const entry = eligible[Math.floor(Math.random() * eligible.length)];
    const [augment] = getRandomAugments(rewardLevel, 1, entry.augments.map(owned => owned.augmentId));
    if (!augment) throw new Error(`No eligible augment at level ${rewardLevel}`);
    entry.augments.push({ augmentId: augment.id, rolledValue: augment.rolledValue });
  }
  return { entries: selectedHeroes, heroes: getPlayerHeroesForBattle({ selectedHeroes }) };
};

const createBoss = (level, bossIndex) => {
  const random = Math.random;
  let first = true;
  Math.random = () => {
    if (!first) return random();
    first = false;
    return (bossIndex + 0.5) / BOSSES[`level${level}`].length;
  };
  try {
    return generateBossLevel(level).boss;
  } finally {
    Math.random = random;
  }
};

const toPlayer1Token = token => {
  if (token.startsWith('p2Reserve:')) return token.replace('p2Reserve:', 'p1Reserve:');
  if (token.startsWith('p2:')) return `p1:${8 - Number(token.slice(3))}`;
  throw new Error(`Invalid AI movement token: ${token}`);
};

function playMovement(engine) {
  engine._startMovementPhase();
  while (engine.gameState.movementPhase) {
    const state = engine.gameState;
    const phase = state.movementPhase;
    const isP2 = phase.sequence[phase.index] === 'p2';
    const boards = isP2 ? {
      p2Main: state.p2Main, p2Reserve: state.p2Reserve, p1Main: state.p1Main, p1Reserve: state.p1Reserve,
    } : player1Perspective(state, true);
    const sequence = isP2 ? phase.sequence : phase.sequence.map(side => side === 'p1' ? 'p2' : 'p1');
    const choice = makeMovementDecision(
      boards.p2Main, boards.p2Reserve, { movementPhase: { sequence, index: phase.index } },
      boards.p1Main, boards.p1Reserve,
    );
    if (!choice?.sourceId || !choice?.destinationId) throw new Error('AI returned an invalid movement decision');
    const move = isP2 ? choice : {
      sourceId: toPlayer1Token(choice.sourceId), destinationId: toPlayer1Token(choice.destinationId),
    };
    if (!isLegalMovementAction({ ...state, movementIndex: phase.index }, { ...move, type: 'move' })) {
      const tiles = isP2 ? [...state.p2Main, ...state.p2Reserve] : [...state.p1Main, ...state.p1Reserve];
      const movable = tiles.some(tile => tile?.hero && !tile._dead
        && !(tile.effects || []).some(effect => effect?.preventMovement));
      if (movable || move.sourceId !== move.destinationId) throw new Error(`Illegal movement: ${JSON.stringify(move)}`);
      engine._advanceMovementPhase();
      continue;
    }
    const previousIndex = phase.index;
    engine._handleMovementMove({ sourceId: move.sourceId, targetId: move.destinationId });
    if (engine.gameState.movementPhase?.index === previousIndex) throw new Error('Movement phase did not advance');
  }
}

async function playBoss(level, bossIndex, seed, maxRounds) {
  const previousRandom = Math.random;
  Math.random = seededRandom(seed);
  try {
    const team = createPlayerTeam(level);
    const boss = createBoss(level, bossIndex);
    const p1Main = makeEmptyMain('p1');
    const p2Main = makeEmptyMain('p2');
    const p1Reserve = makeReserve('p1');
    const p2Reserve = makeReserve('p2');
    const positions = shuffle([...Array(9).keys()]);
    team.heroes.forEach((hero, index) => {
      const tile = p1Main[positions[index]];
      tile.hero = hero;
      applyTowerEffects(tile);
      const row = indexToRow(positions[index], 'p1');
      if (row === 0 && hero._towerFrontlineVanguard) hero._towerFrontlineVanguardActive = true;
      if (row === 2 && hero._towerRearguard) hero._towerRearguardActive = true;
    });
    const bossTile = p2Main[Math.floor(Math.random() * 9)];
    bossTile.hero = boss;
    applyTowerEffects(bossTile);
    const engine = new LocalGameEngine();
    engine.gameState = {
      phase: 'battle', gameMode: 'tower', priorityPlayer: 'player1', roundNumber: 0,
      p1Main, p1Reserve, p2Main, p2Reserve, lastCastActionBySide: null,
    };
    const spells = Object.fromEntries(ROWS.map(row => [row, {
      id: boss.spells[row].id, available: 0, affordable: 0, selected: 0, casts: 0,
    }]));
    let winner = null;
    let rounds = 0;
    for (let round = 1; round <= maxRounds; round += 1) {
      const state = engine.gameState;
      const bossIndexNow = state.p2Main.findIndex(tile => tile?.hero?.id === boss.id && !tile._dead);
      if (bossIndexNow < 0) break;
      const tile = state.p2Main[bossIndexNow];
      const selectedRow = ROWS[indexToRow(bossIndexNow, 'p2')];
      for (const row of ROWS) {
        const remaining = tile._castsRemaining?.[row] ?? boss.spells[row].casts;
        if (remaining > 0) {
          spells[row].available += 1;
          if (Number(tile.currentEnergy ?? tile.hero.energy ?? 0) + Number(tile.currentSpeed ?? tile.hero.speed ?? 0) >= boss.spells[row].cost) {
            spells[row].affordable += 1;
          }
        }
      }
      spells[selectedRow].selected += 1;
      const result = await executeRound({
        p1Board: state.p1Main, p1Reserve: state.p1Reserve, p2Board: state.p2Main, p2Reserve: state.p2Reserve,
        priorityPlayer: state.priorityPlayer, roundNumber: round, lastCastActionBySide: state.lastCastActionBySide, gameMode: 'tower',
      }, {
        castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0,
        quiet: true, skipAnimationDelays: true,
        onStep: snapshot => {
          const action = snapshot.lastAction;
          if (!action?.isBattleCast || action.caster?.boardName !== 'p2Board') return;
          const caster = snapshot.p2Board?.[action.caster.index];
          if (caster?.hero?.id !== boss.id) return;
          const row = ROWS.find(key => spells[key].id === action.spellId);
          if (row) spells[row].casts += 1;
        },
      });
      rounds = round;
      winner = result.winner || null;
      engine.gameState = {
        ...state, p1Main: result.p1Board, p1Reserve: result.p1Reserve,
        p2Main: result.p2Board, p2Reserve: result.p2Reserve,
        priorityPlayer: result.priorityPlayer, lastCastActionBySide: result.lastCastActionBySide, roundNumber: round,
      };
      if (winner) break;
      if (round < maxRounds) playMovement(engine);
    }
    return {
      seed, rounds, winner: winner || 'unfinished',
      playerHeroes: team.entries, bossAugments: boss._towerAugments || [], spells,
    };
  } finally {
    Math.random = previousRandom;
  }
}

export async function runBossSimulations(options) {
  registerBossSpells(SPELLS);
  const originalLog = console.log;
  console.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[LocalGameEngine] Movement ')) return;
    originalLog(...args);
  };
  try {
    const bosses = [];
    for (const level of (options.level ? [options.level] : LEVELS)) {
      for (const [bossIndex, config] of BOSSES[`level${level}`].entries()) {
        if (options.boss && config.id !== options.boss) continue;
        const games = [];
        for (let game = 0; game < options.games; game += 1) {
          const seed = (options.seed + Math.imul(level, 1000003) + Math.imul(bossIndex, 1009) + game) >>> 0;
          games.push(await playBoss(level, bossIndex, seed, options.maxRounds));
        }
        const spells = Object.fromEntries(ROWS.map(row => [row, {
          id: config.spells[row].id,
          ...Object.fromEntries(['available', 'affordable', 'selected', 'casts'].map(metric => [
            metric, games.reduce((sum, game) => sum + game.spells[row][metric], 0),
          ])),
        }]));
        bosses.push({ level, id: config.id, name: config.name, spells, games });
      }
    }
    return { options, bosses };
  } finally {
    console.log = originalLog;
  }
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const report = await runBossSimulations(options);
  const output = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) await writeFile(options.out, output, { encoding: 'utf8', flag: 'wx' });
  else process.stdout.write(output);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('Tower boss simulation failed:', error);
    process.exitCode = 1;
  });
}

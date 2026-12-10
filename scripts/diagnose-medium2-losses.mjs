import { writeFile } from 'node:fs/promises';
import {
  appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BrowserWorkerForNode, createGame, playBattle,
} from './simulate-medium-vs-easyplus.mjs';
import * as medium from '../src/ai/mediumAI.js';
import * as medium2 from '../src/ai/mediumAI2.js';
import { mediumAI2Model as modelData } from '../src/ai/mediumAI2Draft.js';
import { scoreMediumAI2Roster } from '../src/ai/mediumAI2RosterScore.js';
import { scoreMediumAI2StartingValue } from '../src/ai/mediumAI2Scorer.js';
import { getMediumAI2HeroEcv } from '../src/ai/mediumAI2Features.js';
import {
  assignMediumAI2InstanceIds, createMediumAI2ContributionLedger,
  finalizeMediumAI2ContributionLedger, observeMediumAI2BattleStep, observeMediumAI2EffectRemoval,
} from '../src/ai/mediumAI2Ledger.js';
import { processMove } from '../shared/gameLogic.js';

const BOARD_KEYS = ['p1Board', 'p1Reserve', 'p2Board', 'p2Reserve'];
const MAX_ROUNDS = 60;
const SAMPLED_ARRANGEMENTS = 600;

const childFlag = process.argv.indexOf('--child');
const childIndex = childFlag === -1 ? null : Number(process.argv[childFlag + 1]);

const parseArgs = (args) => {
  const options = {
    report: 'medium2-match-training.json', out: null, alternatives: 8, tolerance: 3,
    maxGames: Infinity, underperformRatio: 0.6, seed: 1, workers: 1,
  };
  const numeric = {
    alternatives: 'alternatives', tolerance: 'tolerance', 'max-games': 'maxGames',
    'underperform-ratio': 'underperformRatio', seed: 'seed', workers: 'workers',
  };
  for (let index = 0; index < args.length; index += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[index]);
    if (!match) throw new Error(`Unknown argument: ${args[index]}`);
    const value = match[2] === undefined ? args[++index] : match[2];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for --${match[1]}`);
    if (match[1] === 'report') options.report = value;
    else if (match[1] === 'out') options.out = value;
    else if (match[1] === 'child') options.child = Number(value);
    else if (match[1] === 'child-result') options.childResult = value;
    else if (numeric[match[1]]) {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) throw new Error(`Invalid value for --${match[1]}: ${value}`);
      options[numeric[match[1]]] = number;
    } else throw new Error(`Unknown argument: ${args[index]}`);
  }
  return options;
};

const randomFromSeed = (initialSeed) => {
  let state = initialSeed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
};

const sideOf = (boardName) => String(boardName).startsWith('p1') ? 'player1' : 'player2';

const buildStartState = async (seed, players, picksByAi) => {
  let state = createGame(seed);
  const order = [];
  for (const aiName of Object.values(players)) {
    const player = players.player1 === aiName ? 'player1' : 'player2';
    for (const pick of picksByAi[aiName]) order.push({ player, pick });
  }
  for (const { player, pick } of order) {
    const hero = state.availableHeroes.find((entry) => entry.id === pick.hero);
    if (!hero) throw new Error(`Hero ${pick.hero} missing from seed ${seed} pool`);
    state = await processMove(state, {
      type: 'draftHero', hero, player, tileIndex: pick.slotIndex, tileType: pick.slotType,
    });
  }
  return processMove(state, { type: 'startBattle' });
};

const expectedWorths = (state) => {
  const result = new Map();
  const sides = {
    player1: { main: state.p1Main, reserve: state.p1Reserve },
    player2: { main: state.p2Main, reserve: state.p2Reserve },
  };
  const rosterOf = (side) => [
    ...sides[side].main.flatMap((tile, index) => tile?.hero ? [`${tile.hero.id}@m${index}`] : []),
    ...sides[side].reserve.flatMap((tile, index) => tile?.hero ? [`${tile.hero.id}@r${index}`] : []),
  ];
  for (const side of ['player1', 'player2']) {
    const enemy = side === 'player1' ? 'player2' : 'player1';
    const heroes = [...sides[side].main, ...sides[side].reserve].flatMap((tile) => tile?.hero ? [tile.hero] : []);
    const totalEcv = heroes.reduce((sum, hero) => sum + getMediumAI2HeroEcv(hero), 0);
    [['main', sides[side].main], ['reserve', sides[side].reserve]].forEach(([slotType, board]) => {
      board.forEach((tile, slotIndex) => {
        if (!tile?.hero) return;
        result.set(`${side}|${tile.hero.id}`, scoreMediumAI2StartingValue(modelData, {
          hero: tile.hero, slotType, slotIndex,
        }, {
          side, allies: rosterOf(side), enemies: rosterOf(enemy),
          alliedEcv: totalEcv - getMediumAI2HeroEcv(tile.hero),
          alliedCount: heroes.length - 1,
        }).meanWorth);
      });
    });
  }
  return result;
};

const replay = async (seed, players, picksByAi, { observe = false } = {}) => {
  const state = await buildStartState(seed, players, picksByAi);
  const bots = { medium, medium2 };
  if (!observe) {
    const game = await playBattle({ state, picks: picksByAi, seed, maxRounds: MAX_ROUNDS, players, bots });
    return { game };
  }
  assignMediumAI2InstanceIds(state);
  const snapshot = (value) => ({
    p1Board: value.p1Main, p1Reserve: value.p1Reserve, p2Board: value.p2Main, p2Reserve: value.p2Reserve,
  });
  const ledger = createMediumAI2ContributionLedger(snapshot(state));
  const deathRound = new Map();
  const casts = new Map();
  const removals = [];
  let round = 0;
  let finalState = null;
  const game = await playBattle({
    state, picks: picksByAi, seed, maxRounds: MAX_ROUNDS, players, bots,
    onRound: (value) => { round = value; },
    onComplete: (value) => { finalState = value; },
    battleOptions: {
      onStep: (step) => {
        observeMediumAI2BattleStep(ledger, step);
        for (const key of BOARD_KEYS) {
          (step[key] || []).forEach((tile) => {
            const id = tile?.hero?._mediumAI2InstanceId;
            const health = Number(tile?.currentHealth ?? tile?.hero?.currentHealth ?? tile?.hero?.health ?? 0);
            if (id && (tile._dead || health <= 0) && !deathRound.has(id)) deathRound.set(id, round);
          });
        }
        const action = step.lastAction;
        if (action?.type === 'cast' && action.isBattleCast && action.caster) {
          const id = step[action.caster.boardName]?.[action.caster.index]?.hero?._mediumAI2InstanceId;
          if (id) casts.set(id, (casts.get(id) || 0) + 1);
        }
      },
      onEffectRemoval: (event) => {
        observeMediumAI2EffectRemoval(ledger, event);
        const removerId = event.caster?.hero?._mediumAI2InstanceId || event.caster?.hero?._mediumAI2SummonerId;
        for (const effect of event.effects || []) {
          const ownerId = ledger.ownerIdByBattleInstanceId.get(effect.appliedByHeroInstanceId)
            || (ledger.entries.has(effect.appliedByHeroInstanceId) ? effect.appliedByHeroInstanceId : null);
          removals.push({
            round, removerId, ownerId, effect: effect.name, kind: effect.kind,
            targetSide: sideOf(event.targetBoardName),
          });
        }
      },
    },
  });
  const entries = finalizeMediumAI2ContributionLedger(ledger, snapshot(finalState));
  return { game, entries, deathRound, casts, removals, startState: state };
};

const describeHeroes = (entries, mediumAi2Side, expected, deathRound, casts, removals, ratioLimit) => {
  const byId = new Map(entries.map((entry) => [entry.instanceId, entry]));
  return entries.filter((entry) => entry.side === mediumAi2Side).map((entry) => {
    const exp = expected.get(`${entry.side}|${entry.heroId}`) || 0;
    const removedByEnemy = removals.filter((removal) => removal.ownerId === entry.instanceId
      && byId.get(removal.removerId)?.side !== entry.side);
    return {
      hero: entry.heroName, slot: entry.startingBoard.includes('Reserve')
        ? `reserve:${entry.startingIndex}` : `main:${entry.startingIndex}`,
      actualWorth: Number(entry.totalWorth.toFixed(1)),
      expectedWorth: Number(exp.toFixed(1)),
      ratio: exp > 0 ? Number((entry.totalWorth / exp).toFixed(2)) : null,
      underperformed: exp > 0 && entry.totalWorth / exp < ratioLimit,
      diedRound: deathRound.get(entry.instanceId) ?? null,
      casts: casts.get(entry.instanceId) || 0,
      effectsRemovedByEnemy: removedByEnemy.map((removal) => ({
        effect: removal.effect, round: removal.round, by: byId.get(removal.removerId)?.heroName || '?',
      })),
    };
  });
};

const enemyRemovers = (entries, mediumAi2Side) => entries
  .filter((entry) => entry.side !== mediumAi2Side && (entry.debuffRemovalValue > 0 || entry.buffRemovalValue > 0))
  .map((entry) => ({
    hero: entry.heroName,
    debuffRemoval: Number(entry.debuffRemovalValue.toFixed(1)),
    buffRemoval: Number(entry.buffRemovalValue.toFixed(1)),
  }));

const pickKey = (picks) => picks.map((pick) => `${pick.hero}:${pick.slotType}:${pick.slotIndex}`).sort().join('|');

const randomArrangement = (picks, random) => {
  const heroes = [...picks.map((pick) => pick.hero)];
  for (let index = heroes.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [heroes[index], heroes[other]] = [heroes[other], heroes[index]];
  }
  const mainSlots = Array.from({ length: 9 }, (_, index) => index);
  for (let index = mainSlots.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [mainSlots[index], mainSlots[other]] = [mainSlots[other], mainSlots[index]];
  }
  const reserveSlots = random() < 0.5 ? [0, 1] : [1, 0];
  return heroes.map((hero, index) => index < 5
    ? { hero, slotType: 'main', slotIndex: mainSlots[index] }
    : { hero, slotType: 'reserve', slotIndex: reserveSlots[index - 5] });
};

const ownScore = (state, side) => {
  const score = scoreMediumAI2Roster(state, modelData);
  return side === 'player2' ? score : -score;
};

const diagnoseLoss = async (game, index, options) => {
  const { players, seed } = game;
  const mediumAi2Side = players.player1 === 'medium2' ? 'player1' : 'player2';
  const observed = await replay(seed, players, game.picks, { observe: true });
  const reproduced = observed.game.outcome === game.outcome && observed.game.rounds === game.rounds;
  const expected = expectedWorths(observed.startState);
  const heroes = describeHeroes(
    observed.entries, mediumAi2Side, expected, observed.deathRound, observed.casts, observed.removals,
    options.underperformRatio,
  );
  const result = {
    game: index + 1, seed, medium2Side: mediumAi2Side, rounds: game.rounds, reproduced,
    medium2Heroes: heroes, enemyRemovers: enemyRemovers(observed.entries, mediumAi2Side),
    formation: null, cause: 'unknown',
  };
  if (!reproduced) {
    result.cause = 'replay-mismatch';
    result.replayOutcome = { outcome: observed.game.outcome, rounds: observed.game.rounds };
    return result;
  }

  const baseState = await buildStartState(seed, players, game.picks);
  const baseScore = ownScore(baseState, mediumAi2Side);
  const random = randomFromSeed((options.seed ^ seed) >>> 0);
  const seen = new Set([pickKey(game.picks.medium2)]);
  const candidates = [];
  for (let tries = 0; tries < SAMPLED_ARRANGEMENTS; tries += 1) {
    const arrangement = randomArrangement(game.picks.medium2, random);
    const key = pickKey(arrangement);
    if (seen.has(key)) continue;
    seen.add(key);
    const state = await buildStartState(seed, players, { ...game.picks, medium2: arrangement });
    candidates.push({ arrangement, delta: ownScore(state, mediumAi2Side) - baseScore });
  }
  candidates.sort((left, right) => right.delta - left.delta);
  const alternatives = [];
  for (const { arrangement, delta } of candidates.slice(0, options.alternatives)) {
    const alt = (await replay(seed, players, { ...game.picks, medium2: arrangement })).game;
    alternatives.push({
      outcome: alt.outcome, rounds: alt.rounds, valueDelta: Number(delta.toFixed(2)),
      similarValue: delta >= -options.tolerance, arrangement,
    });
  }
  const similar = alternatives.filter((alt) => alt.similarValue);
  const wins = similar.filter((alt) => alt.outcome === 'medium2');
  result.formation = {
    sampled: candidates.length, tested: alternatives.length, testedSimilarValue: similar.length,
    winsAny: alternatives.filter((alt) => alt.outcome === 'medium2').length,
    wins: wins.length, draws: similar.filter((alt) => alt.outcome === 'draw').length,
    best: wins.sort((left, right) => left.rounds - right.rounds)[0] || null,
  };

  const underperformers = heroes.filter((hero) => hero.underperformed);
  if (similar.length && wins.length / similar.length >= 0.5) result.cause = 'formation';
  else if (wins.length) result.cause = 'formation-partial';
  else if (underperformers.some((hero) => hero.diedRound === 1)) result.cause = 'early-kill';
  else if (underperformers.some((hero) => hero.effectsRemovedByEnemy.length)) result.cause = 'effects-removed';
  else if (underperformers.length) result.cause = 'underperformance-other';
  else result.cause = 'other';
  return result;
};

const installWorkerShim = () => {
  globalThis.Worker = BrowserWorkerForNode;
  const originalLog = console.log;
  console.log = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[LocalGameEngine] Movement ')) return;
    originalLog(...args);
  };
};

const MAX_ATTEMPTS = 3;

// Each diagnosis patches Math.random globally and a native crash would take down the whole run,
// so every loss runs in its own child process and is retried if that process dies.
const runChild = (job, options) => new Promise((resolve) => {
  const resultPath = path.resolve(`${options.out}.child-${job.index + 1}.json`);
  const args = [
    fileURLToPath(import.meta.url), '--child', String(job.index), '--child-result', resultPath,
    '--report', options.report, '--alternatives', String(options.alternatives),
    '--tolerance', String(options.tolerance), '--underperform-ratio', String(options.underperformRatio),
    '--seed', String(options.seed),
  ];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  child.once('error', () => resolve({ error: 'spawn failed' }));
  child.once('exit', (code, signal) => {
    if (code === 0 && existsSync(resultPath)) {
      const diagnosis = JSON.parse(readFileSync(resultPath, 'utf8'));
      unlinkSync(resultPath);
      resolve({ diagnosis });
    } else {
      resolve({ error: `exit code ${code}${signal ? ` signal ${signal}` : ''}` });
    }
  });
});

const diagnoseInProcesses = async (losses, options, onDiagnosis, alreadyDone) => {
  const diagnoses = [...alreadyDone];
  const total = losses.length + alreadyDone.length;
  const queue = [...losses];
  const worker = async () => {
    while (queue.length) {
      const job = queue.shift();
      let outcome = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        outcome = await runChild(job, options);
        if (outcome.diagnosis) break;
        console.warn(`Game ${job.index + 1}: attempt ${attempt}/${MAX_ATTEMPTS} failed (${outcome.error}).`);
      }
      if (!outcome.diagnosis) {
        console.warn(`Game ${job.index + 1}: skipped after ${MAX_ATTEMPTS} failed attempts; rerun to retry it.`);
        continue;
      }
      const { diagnosis } = outcome;
      diagnoses.push(diagnosis);
      onDiagnosis(diagnosis);
      const formation = diagnosis.formation;
      console.log(`Game ${diagnosis.game} (seed ${diagnosis.seed}): ${diagnosis.cause}`
        + (formation ? ` | similar-value alternatives won ${formation.wins}/${formation.testedSimilarValue}` : '')
        + ` [${diagnoses.length}/${total}]`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, options.workers), losses.length) }, worker));
  return diagnoses;
};

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.out) options.out = 'medium2-loss-diagnostics.json';
  if (existsSync(options.out)) throw new Error(`Refusing to overwrite existing file: ${options.out}`);
  const partialPath = `${options.out}.partial.jsonl`;
  const alreadyDone = existsSync(partialPath)
    ? readFileSync(partialPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const doneGames = new Set(alreadyDone.map((diagnosis) => diagnosis.game));
  const report = JSON.parse(readFileSync(options.report, 'utf8'));
  const allLosses = report.games.map((game, index) => ({ game, index }))
    .filter(({ game }) => game.outcome === 'medium' && game.players && game.picks)
    .slice(0, options.maxGames);
  const losses = allLosses.filter(({ index }) => !doneGames.has(index + 1));
  console.log(`Diagnosing ${losses.length} MediumAI2 losses from ${options.report} (${options.alternatives} alternative formations each, value tolerance ${options.tolerance}, ${options.workers} parallel workers).`);
  if (alreadyDone.length) console.log(`Resuming: ${alreadyDone.length} losses already saved in ${partialPath}.`);

  const diagnoses = (await diagnoseInProcesses(
    losses, options,
    (diagnosis) => appendFileSync(partialPath, `${JSON.stringify(diagnosis)}\n`),
    alreadyDone,
  )).sort((left, right) => left.game - right.game);
  if (diagnoses.length < allLosses.length) {
    console.warn(`\n${allLosses.length - diagnoses.length} losses failed; no final file written. Rerun the same command to retry them.`);
    process.exitCode = 1;
    return;
  }

  const causes = {};
  const heroStats = new Map();
  for (const diagnosis of diagnoses) {
    causes[diagnosis.cause] = (causes[diagnosis.cause] || 0) + 1;
    for (const hero of diagnosis.medium2Heroes || []) {
      const stat = heroStats.get(hero.hero) || { hero: hero.hero, games: 0, underperformed: 0, diedRound1: 0, removedByEnemy: 0 };
      stat.games += 1;
      if (hero.underperformed) stat.underperformed += 1;
      if (hero.diedRound === 1) stat.diedRound1 += 1;
      if (hero.effectsRemovedByEnemy.length) stat.removedByEnemy += 1;
      heroStats.set(hero.hero, stat);
    }
  }
  const heroSummary = [...heroStats.values()]
    .filter((stat) => stat.underperformed)
    .sort((left, right) => right.underperformed - left.underperformed || right.games - left.games);
  const output = { options, losses: diagnoses.length, causes, heroSummary, diagnoses };
  await writeFile(options.out, `${JSON.stringify(output, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  console.log('\nCauses:', causes);
  console.log('Most frequently underperforming MediumAI2 heroes in losses:');
  heroSummary.slice(0, 10).forEach((stat) => console.log(
    `  ${stat.hero}: underperformed ${stat.underperformed}/${stat.games}, died round 1 in ${stat.diedRound1}, own effects removed by enemy in ${stat.removedByEnemy}`,
  ));
  console.log(`Saved ${path.resolve(options.out)}`);
}

if (childIndex === null) {
  main().catch((error) => {
    console.error('Diagnosis failed:', error);
    process.exitCode = 1;
  });
} else {
  installWorkerShim();
  const options = parseArgs(process.argv.slice(2));
  const game = JSON.parse(readFileSync(options.report, 'utf8')).games[childIndex];
  diagnoseLoss(game, childIndex, options)
    .then((diagnosis) => {
      writeFileSync(options.childResult, JSON.stringify(diagnosis));
      process.exit(0);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}

import {
  getDraftChoiceKey,
  getValidDraftSlots,
} from './mediumAI.js';
import { scoreMediumAI2StartingValue } from './mediumAI2Scorer.js';
import { getMediumAI2HeroEcv } from './mediumAI2Features.js';
import { boardsFor, roster, scoreMediumAI2Roster } from './mediumAI2RosterScore.js';
import { indexToRow } from '../targeting.js';
import modelData from './mediumAI2Model.js';

export const mediumAI2Model = {
  ...modelData,
  byHeroAndSlot: new Map(modelData.byHeroAndSlot),
  byHeroAndRow: new Map(modelData.byHeroAndRow),
  byHero: new Map(modelData.byHero),
  featureScores: new Map(modelData.featureScores),
  areaTargetScores: new Map(modelData.areaTargetScores),
  teammateEcvScores: new Map(modelData.teammateEcvScores),
  matchupScores: new Map(modelData.matchupScores),
  outcomeModel: modelData.outcomeModel
    ? { ...modelData.outcomeModel, weights: new Map(modelData.outcomeModel.weights) }
    : null,
};

const copyState = (state) => ({
  p1Main: [...state.p1Main],
  p1Reserve: [...state.p1Reserve],
  p2Main: [...state.p2Main],
  p2Reserve: [...state.p2Reserve],
});

const place = (state, player, choice) => {
  const [main, reserve] = boardsFor(state, player);
  const board = choice.slotType === 'main' ? main : reserve;
  board[choice.slotIndex] = { ...board[choice.slotIndex], hero: choice.hero };
};

export const scoreMediumAI2Draft = (state, model = mediumAI2Model, pool = []) => (
  scoreMediumAI2Roster(state, model, pool)
);

const ROOT_PICK_LIMIT = 100;
const ROOT_BAN_LIMIT = 100;
const SEARCH_BRANCH_LIMIT = 3;
export const MEDIUM_AI2_SEARCH_TIME_MS = 20000;
const SEARCH_MAX_DEPTH = 6;
const opponentOf = (player) => player === 'player1' ? 'player2' : 'player1';

const rankPicks = (state, pool, player, model, prune = false) => {
  const slots = getValidDraftSlots(state, player);
  let candidates = pool.flatMap((hero) => slots.map((slot) => ({
    hero, slotType: slot.type, slotIndex: slot.index,
  })));
  if (prune && candidates.length > pool.length + 10) {
    const allies = roster(state, player);
    const enemies = roster(state, opponentOf(player));
    const [main, reserve] = boardsFor(state, player);
    const alliedHeroes = [...main, ...reserve].flatMap((tile) => tile?.hero ? [tile.hero] : []);
    const alliedEcv = alliedHeroes.reduce((sum, hero) => sum + getMediumAI2HeroEcv(hero), 0);
    const poolEcv = pool.reduce((sum, hero) => sum + getMediumAI2HeroEcv(hero), 0);
    const screened = candidates.map((choice) => {
      const marker = choice.slotType === 'main' ? 'm' : 'r';
      const availableEcvMean = pool.length > 1
        ? (poolEcv - getMediumAI2HeroEcv(choice.hero)) / (pool.length - 1)
        : undefined;
      const score = scoreMediumAI2StartingValue(model, choice, {
        side: player, allies: [...allies, `${choice.hero.id}@${marker}${choice.slotIndex}`], enemies,
        alliedEcv, alliedCount: alliedHeroes.length, availableEcvMean,
      }).meanWorth;
      if (!Number.isFinite(score)) throw new Error('MediumAI2 draft produced an invalid ledger screening score');
      return { choice, score };
    }).sort((left, right) => right.score - left.score
      || left.choice.hero.id.localeCompare(right.choice.hero.id)
      || left.choice.slotType.localeCompare(right.choice.slotType)
      || left.choice.slotIndex - right.choice.slotIndex);
    const selected = [];
    const selectedHeroes = new Set();
    for (const entry of screened) {
      if (selectedHeroes.has(entry.choice.hero.id)) continue;
      selected.push(entry.choice);
      selectedHeroes.add(entry.choice.hero.id);
    }
    for (const entry of screened) {
      if (selected.length >= pool.length + 10) break;
      if (!selected.includes(entry.choice)) selected.push(entry.choice);
    }
    candidates = selected;
  }
  const choices = candidates.map((choice) => {
    const projected = copyState(state);
    place(projected, player, choice);
    const score = scoreMediumAI2Draft(projected, model, pool.filter((available) => available.id !== choice.hero.id))
      * (player === 'player2' ? 1 : -1);
    if (!Number.isFinite(score)) throw new Error('MediumAI2 draft produced an invalid ledger score');
    return { ...choice, score };
  });
  return choices.sort((left, right) => right.score - left.score
    || left.hero.id.localeCompare(right.hero.id)
    || left.slotType.localeCompare(right.slotType)
    || left.slotIndex - right.slotIndex);
};

const selectDiversePicks = (ranked, opponentRanked, limit) => {
  const choices = [];
  const heroes = new Set();
  const ownLimit = limit <= SEARCH_BRANCH_LIMIT ? 1 : Math.ceil(limit / 2);
  const denyLimit = limit <= SEARCH_BRANCH_LIMIT ? 1 : 2;
  const add = (choice) => {
    if (!choice || choices.includes(choice) || choices.length >= limit) return;
    choices.push(choice);
    heroes.add(choice.hero.id);
  };
  for (const choice of ranked) {
    if (heroes.has(choice.hero.id)) continue;
    add(choice);
    if (choices.length >= ownLimit) break;
  }
  const denyTarget = Math.min(limit - 1, choices.length + denyLimit);
  for (const threat of opponentRanked) {
    if (choices.length >= denyTarget) break;
    if (heroes.has(threat.hero.id)) continue;
    add(ranked.find((choice) => choice.hero.id === threat.hero.id));
  }
  for (const choice of ranked) add(choice);
  return choices;
};

const rankBans = (state, pool, player, model, prune = false, opponentPicks = null) => {
  const rankedOpponentPicks = opponentPicks || rankPicks(state, pool, opponentOf(player), model, prune);
  const bestByHero = new Map();
  rankedOpponentPicks.forEach((choice) => {
    if (!bestByHero.has(choice.hero.id)) bestByHero.set(choice.hero.id, choice.score);
  });
  const currentScore = scoreMediumAI2Draft(state, model, pool) * (player === 'player2' ? 1 : -1);
  return pool.map((hero) => {
    const bestRemaining = rankedOpponentPicks.find((choice) => choice.hero.id !== hero.id);
    return {
      hero,
      threat: bestByHero.get(hero.id) ?? -currentScore,
      score: bestRemaining ? -bestRemaining.score : currentScore,
    };
  }).sort((left, right) => right.threat - left.threat || left.hero.id.localeCompare(right.hero.id));
};

const applyChoice = (state, pool, action, choice) => {
  const next = copyState(state);
  if (action.type === 'pick') place(next, action.player, choice);
  return { state: next, pool: pool.filter((hero) => hero.id !== choice.hero.id) };
};

export const buildMediumAI2DraftDiagnostics = (operation, ranked, choices, results, best, stats) => {
  const choiceKey = (choice) => operation === 'ban' ? choice.hero.id : getDraftChoiceKey(choice);
  const describeRoster = (main, reserve) => [main, reserve].flatMap((board, boardIndex) => (
    board.flatMap((tile, index) => tile?.hero
      ? [`${tile.hero.name}@${boardIndex ? 'reserve' : 'main'}:${index}`]
      : [])
  )).join(', ');
  const searchedKeys = new Set(choices.map(choiceKey));
  const rows = ranked.map((choice, index) => {
    const key = choiceKey(choice);
    const searched = searchedKeys.has(key);
    const row = {
      rank: index + 1,
      hero: choice.hero.name,
      heroId: choice.hero.id,
      ...(operation === 'pick' ? {
        row: choice.slotType === 'reserve' ? 'reserve' : ['front', 'middle', 'back'][indexToRow(choice.slotIndex, 'p2')],
        slotType: choice.slotType,
        slotIndex: choice.slotIndex,
        ledgerScore: choice.score,
      } : {
        opponentThreat: choice.threat,
        ledgerScoreAfterBan: choice.score,
      }),
      searched,
      finalLedgerScore: searched ? results.get(key).score : null,
      selected: key === choiceKey(best),
    };
    return row;
  });
  const rosters = choices.map((choice) => {
    const result = results.get(choiceKey(choice));
    return {
      candidate: choice.hero.name,
      slot: operation === 'pick' ? `${choice.slotType}:${choice.slotIndex}` : 'ban',
      finalLedgerScore: result.score,
      player1: describeRoster(result.state.p1Main, result.state.p1Reserve),
      player2: describeRoster(result.state.p2Main, result.state.p2Reserve),
    };
  });
  return { operation, stats, rows, rosters };
};

export const logMediumAI2DraftDiagnostics = ({ operation, stats, rows, rosters }) => {
  console.groupCollapsed(`[MediumAI2] ${operation} candidates`);
  console.log('Ledger search', stats);
  console.table(rows);
  console.table(rosters);
  console.groupEnd();
};

export const chooseMediumAI2DraftAction = async (
  operation, pool, boardState, actions = [], model = mediumAI2Model,
  {
    timeBudgetMs = MEDIUM_AI2_SEARCH_TIME_MS, maxDepth = SEARCH_MAX_DEPTH, onDiagnostics,
    partitionIndex = 0, partitionCount = 1, onSearchResults, allowPartial = false,
  } = {},
) => {
  if (!pool?.length) return null;
  if (!['pick', 'ban'].includes(operation)) throw new Error(`Invalid MediumAI2 draft operation: ${operation}`);
  if (!Number.isFinite(timeBudgetMs) || timeBudgetMs <= 0 || !Number.isInteger(maxDepth) || maxDepth < 0
    || !Number.isInteger(partitionCount) || partitionCount < 1
    || !Number.isInteger(partitionIndex) || partitionIndex < 0 || partitionIndex >= partitionCount) {
    throw new Error('Invalid MediumAI2 ledger search limits');
  }
  const started = performance.now();
  const deadline = started + timeBudgetMs;
  const timedOut = Symbol('ledger search time budget');
  const checkDeadline = () => {
    if (performance.now() >= deadline) throw timedOut;
  };
  const stats = { completedDrafts: 0, exploredBranches: 0, completedDepth: 0, budgetReached: false };
  const state = copyState(boardState);
  const ranked = operation === 'ban'
    ? rankBans(state, pool, 'player2', model)
    : rankPicks(state, pool, 'player2', model);
  const allChoices = operation === 'ban'
    ? ranked.slice(0, ROOT_BAN_LIMIT)
    : selectDiversePicks(ranked, rankPicks(state, pool, 'player1', model), ROOT_PICK_LIMIT);
  let choices = allChoices.filter((_, index) => index % partitionCount === partitionIndex);
  if (!choices.length) return null;
  const future = (actions || []).filter((action) => (
    ['pick', 'ban'].includes(action?.type) && ['player1', 'player2'].includes(action.player)
  ));
  const opponentPick = future.findIndex((action) => action.type === 'pick' && action.player === 'player1');
  const priorityActions = [];
  if (operation === 'pick' && opponentPick > 0) priorityActions.push(opponentPick);
  if (future.length && !priorityActions.includes(0)) priorityActions.push(0);
  if (opponentPick > 0 && !priorityActions.includes(opponentPick)) priorityActions.push(opponentPick);
  const ownResponse = future.findIndex((action, index) => (
    index > opponentPick && action.type === 'pick' && action.player === 'player2'
  ));
  if (ownResponse > 0 && !priorityActions.includes(ownResponse)) priorityActions.push(ownResponse);
  future.forEach((_, index) => {
    if (!priorityActions.includes(index)) priorityActions.push(index);
  });
  const completionCache = new Map();
  const rankingCache = new Map();
  const stateKey = (current, available, index) => JSON.stringify([
    index, ...['p1Main', 'p1Reserve', 'p2Main', 'p2Reserve'].map((key) => (
      current[key].map((tile) => tile?.hero?.id || null)
    )), available.map((hero) => hero.id).sort(),
  ]);
  const picksFor = (current, available, player) => {
    const key = `${player}:${stateKey(current, available, -1)}`;
    if (!rankingCache.has(key)) rankingCache.set(key, rankPicks(current, available, player, model, true));
    return rankingCache.get(key);
  };
  const bansFor = (current, available, player) => rankBans(
    current, available, player, model, true, picksFor(current, available, opponentOf(player)),
  );
  const complete = (initial, available, start) => {
    checkDeadline();
    const visited = [];
    let current = initial;
    let remaining = available;
    for (let index = start; index < future.length && remaining.length; index += 1) {
      checkDeadline();
      const key = stateKey(current, remaining, index);
      if (completionCache.has(key)) {
        const cached = completionCache.get(key);
        visited.forEach((entry) => completionCache.set(entry, cached));
        return cached;
      }
      visited.push(key);
      const action = future[index];
      const choice = action.type === 'ban'
        ? bansFor(current, remaining, action.player)[0]
        : picksFor(current, remaining, action.player)[0];
      if (!choice) continue;
      ({ state: current, pool: remaining } = applyChoice(current, remaining, action, choice));
    }
    const score = scoreMediumAI2Draft(current, model, remaining);
    if (!Number.isFinite(score)) throw new Error('MediumAI2 ledger search produced an invalid final score');
    const result = { score, state: current };
    stats.completedDrafts += 1;
    visited.forEach((entry) => completionCache.set(entry, result));
    return result;
  };
  const search = (current, remaining, index, targets, targetIndex = 0) => {
    checkDeadline();
    if (targetIndex >= targets.length || index >= future.length || !remaining.length) {
      return complete(current, remaining, index);
    }
    const action = future[index];
    if (index < targets[targetIndex]) {
      const choice = action.type === 'ban'
        ? bansFor(current, remaining, action.player)[0]
        : picksFor(current, remaining, action.player)[0];
      if (!choice) return search(current, remaining, index + 1, targets, targetIndex);
      const next = applyChoice(current, remaining, action, choice);
      return search(next.state, next.pool, index + 1, targets, targetIndex);
    }
    let alternatives;
    if (action.type === 'ban') {
      alternatives = bansFor(current, remaining, action.player).slice(0, SEARCH_BRANCH_LIMIT);
    } else {
      const picks = picksFor(current, remaining, action.player);
      const threats = picksFor(current, remaining, opponentOf(action.player));
      alternatives = selectDiversePicks(picks, threats, SEARCH_BRANCH_LIMIT);
    }
    if (!alternatives.length) return search(current, remaining, index + 1, targets, targetIndex + 1);
    let bestResult = null;
    for (const choice of alternatives) {
      checkDeadline();
      const next = applyChoice(current, remaining, action, choice);
      stats.exploredBranches += 1;
      const result = search(next.state, next.pool, index + 1, targets, targetIndex + 1);
      if (!bestResult || (action.player === 'player2'
        ? result.score > bestResult.score : result.score < bestResult.score)) bestResult = result;
    }
    return bestResult;
  };
  const choiceKey = (choice) => operation === 'ban' ? choice.hero.id : getDraftChoiceKey(choice);
  const rootAction = { type: operation, player: 'player2' };
  const roots = choices.map((choice) => ({ choice, ...applyChoice(state, pool, rootAction, choice) }));
  let results = new Map();
  try {
    for (const root of roots) results.set(choiceKey(root.choice), complete(root.state, root.pool, 0));
  } catch (error) {
    if (error !== timedOut) throw error;
    if (!allowPartial) throw new Error('MediumAI2 ledger search timed out before evaluating every candidate');
    stats.budgetReached = true;
    stats.incompleteShortlist = true;
    choices = choices.filter((choice) => results.has(choiceKey(choice)));
    if (!choices.length) {
      if (partitionCount === 1) throw new Error('MediumAI2 ledger search timed out before evaluating any candidate');
      stats.elapsedMs = Math.round(performance.now() - started);
      if (onSearchResults) onSearchResults({ ranked, choices, iterations: [], stats, shortlistedRoots: allChoices.length });
      return null;
    }
  }
  stats.shortlistedRoots = allChoices.length;
  stats.searchedRoots = choices.length;
  stats.acceptedDrafts = stats.completedDrafts;
  stats.acceptedBranches = 0;
  const iterations = [{ results, acceptedDrafts: stats.acceptedDrafts, acceptedBranches: 0, branchedActions: [] }];
  for (let depth = 1; !stats.incompleteShortlist && depth <= Math.min(maxDepth, future.length); depth += 1) {
    const iteration = new Map();
    const targets = priorityActions.slice(0, depth).sort((left, right) => left - right);
    try {
      for (const root of roots) {
        iteration.set(choiceKey(root.choice), search(root.state, root.pool, 0, targets));
      }
    } catch (error) {
      if (error !== timedOut) throw error;
      stats.budgetReached = true;
      break;
    }
    results = iteration;
    stats.completedDepth = depth;
    stats.branchedActions = targets.map((index) => `${index}:${future[index].player}:${future[index].type}`);
    stats.acceptedDrafts = stats.completedDrafts;
    stats.acceptedBranches = stats.exploredBranches;
    iterations.push({
      results, acceptedDrafts: stats.acceptedDrafts, acceptedBranches: stats.acceptedBranches,
      branchedActions: stats.branchedActions,
    });
  }
  let best = null;
  let bestScore = -Infinity;
  for (const choice of choices) {
    const score = results.get(choiceKey(choice)).score;
    if (score > bestScore || (operation === 'pick' && score === bestScore && choice.score > best.score)) {
      bestScore = score;
      best = choice;
    }
  }
  stats.elapsedMs = Math.round(performance.now() - started);
  if (onSearchResults) onSearchResults({ ranked, choices, iterations, stats, shortlistedRoots: allChoices.length });
  if (onDiagnostics || globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ === true) {
    const diagnostics = buildMediumAI2DraftDiagnostics(operation, ranked, choices, results, best, stats);
    if (onDiagnostics) onDiagnostics(diagnostics);
    else logMediumAI2DraftDiagnostics(diagnostics);
  }
  return operation === 'ban' ? best.hero : best;
};

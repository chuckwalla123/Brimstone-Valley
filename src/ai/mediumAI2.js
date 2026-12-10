import * as mediumAI from './mediumAI.js';
import { repairMediumAI2PickPlacement } from './mediumAI2Formation.js';
import {
  buildMediumAI2DraftDiagnostics, chooseMediumAI2DraftAction, logMediumAI2DraftDiagnostics,
  MEDIUM_AI2_SEARCH_TIME_MS,
} from './mediumAI2Draft.js';

const chooseDraftAction = async (operation, pool, state, actions, { formationRepair = true } = {}) => {
  const choice = await chooseLedgerDraftAction(operation, pool, state, actions);
  if (operation !== 'pick' || !formationRepair) return choice;
  try {
    return await repairMediumAI2PickPlacement(choice, pool, state, actions);
  } catch (error) {
    console.warn('[MediumAI2] Formation repair failed; keeping ledger placement.', error);
    return choice;
  }
};

const chooseLedgerDraftAction = async (operation, pool, state, actions) => {
  if (typeof Worker === 'undefined') {
    return chooseMediumAI2DraftAction(operation, pool, state, actions, undefined, {
      allowPartial: true,
      onSearchResults: ({ stats }) => {
        if (stats.incompleteShortlist) {
          console.warn(`[MediumAI2] Search budget allowed ${stats.searchedRoots} of ${stats.shortlistedRoots} shortlisted candidates.`);
        }
      },
    });
  }
  const started = performance.now();
  const candidateCount = operation === 'ban'
    ? pool.length : pool.length * mediumAI.getValidDraftSlots(state, 'player2').length;
  if (!candidateCount) return null;
  const workerCount = mediumAI.getMediumDraftWorkerCount(Math.min(candidateCount, 100));
  const diagnostics = globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ === true;
  const workers = [];
  const timeouts = [];
  try {
    const partitions = await Promise.all(Array.from({ length: workerCount }, (_, partitionIndex) => (
      new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./mediumAI2DraftWorker.js', import.meta.url), { type: 'module' });
        workers.push(worker);
        timeouts.push(setTimeout(() => reject(new Error('MediumAI2 ledger draft worker timed out')),
          MEDIUM_AI2_SEARCH_TIME_MS + 15000));
        worker.onmessage = ({ data }) => {
          if (data.error) reject(new Error(data.error));
          else if (!data.searchResults) reject(new Error('MediumAI2 ledger draft worker returned no search results'));
          else resolve(data.searchResults);
        };
        worker.onerror = (event) => reject(new Error(`MediumAI2 ledger draft worker failed: ${event.message}`));
        worker.onmessageerror = () => reject(new Error('MediumAI2 ledger draft worker returned an unreadable message'));
        worker.postMessage({
          operation, pool, state, actions, diagnostics: diagnostics && partitionIndex === 0,
          partitionIndex, partitionCount: workerCount,
        });
      })
    )));
    const activePartitions = partitions.filter((partition) => partition.choices.length);
    if (!activePartitions.length) throw new Error('MediumAI2 ledger search timed out before evaluating any candidate');
    const incompleteShortlist = partitions.some((partition) => partition.stats.incompleteShortlist);
    const depth = incompleteShortlist ? 0
      : Math.min(...activePartitions.map((partition) => partition.iterations.length - 1));
    const choices = [];
    for (let index = 0; index < Math.max(...partitions.map((partition) => partition.choices.length)); index += 1) {
      for (const partition of partitions) {
        if (partition.choices[index]) choices.push(partition.choices[index]);
      }
    }
    const results = new Map(activePartitions.flatMap((partition) => [...partition.iterations[depth].results]));
    const choiceKey = (choice) => operation === 'ban' ? choice.hero.id : mediumAI.getDraftChoiceKey(choice);
    let best = null;
    let bestScore = -Infinity;
    for (const choice of choices) {
      const result = results.get(choiceKey(choice));
      if (!result || !Number.isFinite(result.score)) throw new Error('MediumAI2 ledger worker returned an invalid score');
      if (result.score > bestScore || (operation === 'pick' && result.score === bestScore && choice.score > best.score)) {
        bestScore = result.score;
        best = choice;
      }
    }
    if (incompleteShortlist) {
      console.warn(`[MediumAI2] Search budget allowed ${choices.length} of ${partitions[0].shortlistedRoots} shortlisted candidates.`);
    }
    if (diagnostics) {
      const stats = {
        completedDrafts: partitions.reduce((sum, part) => sum + part.stats.completedDrafts, 0),
        exploredBranches: partitions.reduce((sum, part) => sum + part.stats.exploredBranches, 0),
        acceptedDrafts: activePartitions.reduce((sum, part) => sum + part.iterations[depth].acceptedDrafts, 0),
        acceptedBranches: activePartitions.reduce((sum, part) => sum + part.iterations[depth].acceptedBranches, 0),
        completedDepth: depth,
        branchedActions: activePartitions[0].iterations[depth].branchedActions,
        budgetReached: partitions.some((part) => part.stats.budgetReached),
        incompleteShortlist,
        shortlistedRoots: partitions[0].shortlistedRoots,
        searchedRoots: choices.length,
        elapsedMs: Math.round(performance.now() - started),
        workerCount,
      };
      logMediumAI2DraftDiagnostics(buildMediumAI2DraftDiagnostics(
        operation, partitions[0].ranked, choices, results, best, stats,
      ));
    }
    return operation === 'ban' ? best.hero : best;
  } finally {
    timeouts.forEach(clearTimeout);
    workers.forEach((worker) => worker.terminate());
  }
};

export const makeBanDecision = (availableHeroes, boardState, options = {}) => {
  if (options.gameMode && options.gameMode !== 'classic') {
    return mediumAI.makeBanDecision(availableHeroes, boardState, options);
  }
  if (!availableHeroes?.length) return null;
  if (!boardState) throw new Error('MediumAI2 requires both draft boards');
  return chooseDraftAction('ban', availableHeroes, boardState, options.draftActions);
};

export const makePickDecision = (availableHeroes, boardState, options = {}) => {
  if (options.gameMode && options.gameMode !== 'classic') {
    return mediumAI.makePickDecision(availableHeroes, boardState, options);
  }
  if (!availableHeroes?.length) return null;
  if (!boardState) throw new Error('MediumAI2 requires both draft boards');
  return chooseDraftAction('pick', availableHeroes, boardState, options.draftActions, options);
};

export const makeMovementDecision = mediumAI.makeMovementDecision;
export const getThinkingDelay = mediumAI.getThinkingDelay;

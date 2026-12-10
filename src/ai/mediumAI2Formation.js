import {
  applyDraftPick, completeMediumDraft, getValidDraftSlots, runDraftStateWorkers,
} from './mediumAI.js';
import { scoreMediumAI2Draft } from './mediumAI2Draft.js';

export const FORMATION_REPAIR_TOLERANCE = 3;
export const FORMATION_REPAIR_MAX_ALTERNATIVES = 4;

// Re-decides only the slot of an already chosen pick: placements the ledger rates
// about equally are replayed against EasyAI+ completions and the best battle result wins.
export const repairMediumAI2PickPlacement = async (best, pool, state, actions = [], {
  scoreStates = runDraftStateWorkers,
  tolerance = FORMATION_REPAIR_TOLERANCE,
  maxAlternatives = FORMATION_REPAIR_MAX_ALTERNATIVES,
  scoreRoster = (next) => scoreMediumAI2Draft(next),
} = {}) => {
  if (!best?.hero) return best;
  const slots = getValidDraftSlots(state, 'player2').filter((slot) => slot.type === best.slotType);
  if (slots.length < 2) return best;
  const remainingPool = pool.filter((hero) => hero.id !== best.hero.id);
  const place = (slotIndex) => applyDraftPick(state, 'player2', best.hero, { index: slotIndex, type: best.slotType });
  const bestLedger = scoreRoster(place(best.slotIndex));
  const alternatives = slots
    .filter((slot) => slot.index !== best.slotIndex)
    .map((slot) => ({ slotIndex: slot.index, ledger: scoreRoster(place(slot.index)) }))
    .filter((entry) => entry.ledger >= bestLedger - tolerance)
    .sort((left, right) => right.ledger - left.ledger)
    .slice(0, maxAlternatives);
  if (!alternatives.length) return best;

  const options = [{ slotIndex: best.slotIndex }, ...alternatives];
  const states = options.map((option) => completeMediumDraft(place(option.slotIndex), remainingPool, actions).state);
  const scores = await scoreStates(states);
  let winner = 0;
  scores.forEach((score, index) => {
    if (Number.isFinite(score) && score > scores[winner]) winner = index;
  });
  if (winner === 0) return best;
  return { ...best, slotIndex: options[winner].slotIndex };
};

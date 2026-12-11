/**
 * Medium AI - simulation-based movement and tactical draft.
 *
 * Strategy:
 * - Use EasyAI+ to shortlist two different-spell moves per hero.
 * - Simulate up to four battle rounds with EasyAI+ movement on both sides.
 * - Evaluate diverse draft picks against projected picks and seeded opening battles.
 */

import { executeRound } from '../battleEngine.js';
import { getEffectByName } from '../effects.js';
import { deepClone } from '../../shared/gameLogic.js';
import { indexToRow, resolveTargets } from '../targeting.js';
import { getSpellById } from '../spells.js';
import {
  evaluateHeroPoints,
  makeBanDecision as makeEasyBanDecision,
  makeMovementDecision as makeEasyMovementDecision,
} from './easyAI.js';
import { EASY_AI_PLUS_EVALUATION_OPTIONS, makeEasyAIPlusMovementDecision } from './training/easyAIPlusTeacher.js';
import { getMovementSequence } from './training/environment.js';
import { evaluateEffectValue } from './effectValue.js';
import { evaluateMediumEcv, selectMediumMovementCandidates, simulateMediumMovement } from './mediumMovementSimulation.js';

const TOP_MOVEMENT_CANDIDATES = 5;
const MEDIUM_THINK_MIN_MS = 650;
const MEDIUM_THINK_MAX_MS = 1050;
const EXPECTED_TARGET_SPEED = 3;
const DRAFT_TOP_PICK_CANDIDATES = 7;
const DRAFT_TOP_RESPONSE_CANDIDATES = 4;
const DRAFT_TOP_FOLLOWUP_CANDIDATES = 2;
const DRAFT_SIMULATION_ROUNDS = 4;
const DRAFT_TRIAL_SEED = 1103;
const DRAFT_BRANCHES_PER_WORKER = 3;
const MAX_DRAFT_WORKERS = 8;
const DRAFT_BEAM_DEPTH = 10;
const DRAFT_BEAM_WIDTH = 20;
const DRAFT_BEAM_ACTIONS_PER_STATE = 10;
const DRAFT_BEAM_GENERIC_PICKS = 3;
const DRAFT_BEAM_FORMATION_PICKS = 3;
const DRAFT_LETHAL_RESPONSE_LIMIT = 2;
const SIMULATION_SCORE_FALLBACK_RANGE = 0.025;

const countsTowardMainLimit = (tile) => !!(tile && tile.hero && !tile._dead && !tile._revivedExtra && tile.hero.isMinion !== true);
const isAliveTile = (tile) => !!(tile && tile.hero && !tile._dead);

const logMovementDiagnostics = (state, phase, groups, scores) => {
  if (globalThis.__BRIMSTONE_MEDIUM_AI_DIAGNOSTICS__ !== true) return;

  const describeBoard = (board, boardName) => (board || []).flatMap((tile, index) => {
    if (!tile?.hero) return [];
    return [{
      board: boardName,
      index,
      hero: tile.hero.name,
      health: tile.currentHealth ?? tile.hero.health ?? 0,
      armor: tile.currentArmor ?? tile.hero.armor ?? 0,
      speed: tile.currentSpeed ?? tile.hero.speed ?? 0,
      energy: tile.currentEnergy ?? tile.hero.energy ?? 0,
      dead: Boolean(tile._dead),
      effects: (tile.effects || tile.hero.effects || []).map((effect) => effect?.name).filter(Boolean).join(', '),
    }];
  });
  const candidates = groups.flatMap((group, groupIndex) => group.map((candidate, candidateIndex) => ({
    sourceId: candidate.sourceId,
    destinationId: candidate.destinationId,
    easyDelta: candidate.delta,
    easyTotalScore: candidate.totalScore,
    easyBoardScore: candidate.boardScore,
    easyEffectScore: candidate.effectScore,
    easySetupScore: candidate.setupScore,
    simulatedScore: scores[groupIndex][candidateIndex],
  })));

  console.groupCollapsed('[MediumAI] Movement diagnostics');
  console.log('Phase', phase);
  console.table([
    ...describeBoard(state.p1Main, 'p1Main'),
    ...describeBoard(state.p1Reserve, 'p1Reserve'),
    ...describeBoard(state.p2Main, 'p2Main'),
    ...describeBoard(state.p2Reserve, 'p2Reserve'),
  ]);
  console.table(candidates);
  console.groupEnd();
};

const getNoopMove = (board, reserve) => {
  for (let index = 0; index < (board || []).length; index += 1) {
    if (isAliveTile(board[index])) return { sourceId: `p2:${index}`, destinationId: `p2:${index}` };
  }
  for (let index = 0; index < (reserve || []).length; index += 1) {
    if (isAliveTile(reserve[index])) return { sourceId: `p2Reserve:${index}`, destinationId: `p2Reserve:${index}` };
  }
  return { sourceId: 'p2:0', destinationId: 'p2:0' };
};

const hasPreventMovement = (tile) => {
  if (!tile) return false;
  const effects = Array.isArray(tile.effects) ? tile.effects : (Array.isArray(tile.hero?.effects) ? tile.hero.effects : []);
  return effects.some(effect => effect && effect.preventMovement);
};

const parseToken = (token) => {
  if (!token || typeof token !== 'string') return null;
  if (token.startsWith('p2Reserve:')) return { isReserve: true, idx: Number(token.split(':')[1]) };
  if (token.startsWith('p2:')) return { isReserve: false, idx: Number(token.split(':')[1]) };
  return null;
};

const cloneBoard = (tiles = []) => tiles.map(tile => (tile ? deepClone(tile) : tile));

const getRowKey = (index, side = 'p2') => {
  const row = indexToRow(index, side);
  if (row === 0) return 'front';
  if (row === 1) return 'middle';
  return 'back';
};

const getActiveSpell = (hero, tileIndex, side = 'p2') => {
  if (!hero || tileIndex < 0) return null;
  const rowKey = getRowKey(tileIndex, side);
  const spellData = hero.spells?.[rowKey];
  const spellId = spellData?.spell || spellData?.id;
  return spellId ? getSpellById(spellId) : null;
};

export const getDraftChoiceKey = (choice) => `${choice?.hero?.id}:${choice?.slotType}:${choice?.slotIndex}`;

const getSpellPosts = (spell) => [
  spell?.spec?.post,
  ...(spell?.spec?.perTargetExtras || []).map((extra) => extra?.post),
].filter(Boolean);

const spellRemoves = (spell, removalKind) => {
  return getSpellPosts(spell).some((post) => (
    removalKind === 'debuff'
      ? Boolean(post.removeTopDebuff || post.removeDebuffs)
      : Boolean(post.removeTopPositiveEffect || post.stealTopPositiveEffectToCaster)
  ));
};

const spellAppliesEffectKind = (spell, effectKind) => (spell?.spec?.effects || []).some((effect) => {
  const resolved = typeof effect === 'string' ? getEffectByName(effect) : effect;
  return resolved?.kind === effectKind;
});

const canCastOnFirstTurn = (hero, slotIndex, side) => {
  const row = getRowKey(slotIndex, side);
  const spellData = hero?.spells?.[row];
  const cost = Number(spellData?.cost || 0);
  const casts = Number(spellData?.casts || 0);
  const energy = Number(hero?.currentEnergy ?? hero?.energy ?? 0)
    + Number(hero?.currentSpeed ?? hero?.speed ?? 0);
  return casts > 0 && cost > 0 && energy >= cost;
};

const getFirstTurnEnergy = (hero) => Number(hero?.currentEnergy ?? hero?.energy ?? 0)
  + Number(hero?.currentSpeed ?? hero?.speed ?? 0);

const getBookOrderIndex = (side, index) => {
  const order = side === 'p1'
    ? [2, 5, 8, 1, 4, 7, 0, 3, 6]
    : [6, 3, 0, 7, 4, 1, 8, 5, 2];
  return order.indexOf(index);
};

const castsAfter = (candidate, opponent) => {
  const candidatePriority = Number(candidate.spell?.castPriority || 0);
  const opponentPriority = Number(opponent.spell?.castPriority || 0);
  if (candidatePriority !== opponentPriority) return candidatePriority < opponentPriority;

  const candidateEnergy = getFirstTurnEnergy(candidate.hero);
  const opponentEnergy = getFirstTurnEnergy(opponent.hero);
  if (candidateEnergy !== opponentEnergy) return candidateEnergy < opponentEnergy;

  return getBookOrderIndex(candidate.side, candidate.slotIndex)
    > getBookOrderIndex(opponent.side, opponent.slotIndex);
};

const spellTargetsSide = (spell, targetSide) => (spell?.spec?.targets || []).some((target) => {
  const side = target?.side || (target?.type === 'self' ? 'ally' : 'enemy');
  return side === targetSide;
});

const canImmediatelyRemoveOpponentEffect = (choice, state, player, removalKind) => {
  if (choice.slotType !== 'main') return false;
  const side = player === 'player1' ? 'p1' : 'p2';
  const candidateSpell = getActiveSpell(choice.hero, choice.slotIndex, side);
  if (!spellRemoves(candidateSpell, removalKind) || !canCastOnFirstTurn(choice.hero, choice.slotIndex, side)) {
    return false;
  }

  const opponent = getOpponent(player);
  const opponentSide = opponent === 'player1' ? 'p1' : 'p2';
  const targetSide = removalKind === 'debuff' ? 'enemy' : 'ally';
  return getPlayerBoards(state, opponent).main.some((tile, slotIndex) => {
    if (!isAliveTile(tile)) return false;
    const spell = getActiveSpell(tile.hero, slotIndex, opponentSide);
    if (!spell || !canCastOnFirstTurn(tile.hero, slotIndex, opponentSide)) return false;
    const effectKind = removalKind === 'debuff' ? 'debuff' : 'buff';
    return spellAppliesEffectKind(spell, effectKind)
      && spellTargetsSide(spell, targetSide)
      && castsAfter(
        { hero: choice.hero, spell: candidateSpell, side, slotIndex: choice.slotIndex },
        { hero: tile.hero, spell, side: opponentSide, slotIndex },
      );
  });
};

const heroHasRemovalSpell = (hero, removalKind) => Object.values(hero?.spells || {}).some((spellData) => {
  const spellId = spellData?.spell || spellData?.id;
  return spellRemoves(spellId ? getSpellById(spellId) : null, removalKind);
});

const getDraftRemovalChoiceForHero = (choices, state, player, hero, removalKind) => {
  const side = player === 'player1' ? 'p1' : 'p2';
  const heroChoices = choices.filter((choice) => choice.hero.id === hero.id);
  const mainChoices = heroChoices.filter((choice) => choice.slotType === 'main');
  const immediateRemoval = mainChoices.find((choice) => canImmediatelyRemoveOpponentEffect(
    choice,
    state,
    player,
    removalKind,
  ));
  if (immediateRemoval) return immediateRemoval;

  const chargeSlot = mainChoices.find((choice) => !canCastOnFirstTurn(choice.hero, choice.slotIndex, side));
  if (chargeSlot) return chargeSlot;
  return heroChoices[0] || null;
};

const getDraftRemovalChoices = (choices, state, player, excludedChoiceKeys = new Set()) => {
  const selected = [];
  const heroes = new Map();
  choices.forEach((choice) => {
    if (!heroes.has(choice.hero.id)) heroes.set(choice.hero.id, choice.hero);
  });
  for (const hero of heroes.values()) {
    for (const removalKind of ['debuff', 'buff']) {
      if (!heroHasRemovalSpell(hero, removalKind)) continue;
      const choice = getDraftRemovalChoiceForHero(choices, state, player, hero, removalKind);
      if (!choice || excludedChoiceKeys.has(getDraftChoiceKey(choice))) continue;
      excludedChoiceKeys.add(getDraftChoiceKey(choice));
      selected.push(choice);
    }
  }
  return selected;
};

const getOpponent = (player) => (player === 'player2' ? 'player1' : 'player2');

const getPlayerBoards = (state, player) => player === 'player2'
  ? { main: state.p2Main || [], reserve: state.p2Reserve || [] }
  : { main: state.p1Main || [], reserve: state.p1Reserve || [] };

const cloneDraftState = (state) => ({
  p1Main: cloneBoard(state?.p1Main || []),
  p1Reserve: cloneBoard(state?.p1Reserve || []),
  p2Main: cloneBoard(state?.p2Main || []),
  p2Reserve: cloneBoard(state?.p2Reserve || []),
});

const createEmptyDraftState = () => ({
  p1Main: Array(9).fill(null),
  p1Reserve: Array(2).fill(null),
  p2Main: Array(9).fill(null),
  p2Reserve: Array(2).fill(null),
});

const countDraftedHeroes = (state) => [
  ...(state?.p1Main || []), ...(state?.p1Reserve || []),
  ...(state?.p2Main || []), ...(state?.p2Reserve || []),
].filter(isAliveTile).length;

const shouldUseExtendedDraftLookahead = (state) => countDraftedHeroes(state) <= EARLY_DRAFT_EXTRA_LOOKAHEAD_MAX_FILLED;

const createDraftTile = (hero, slot = {}) => {
  const clonedHero = deepClone(hero);
  return {
    ...slot,
    hero: clonedHero,
    effects: Array.isArray(slot?.effects) ? deepClone(slot.effects) : [],
    _dead: false,
    currentHealth: Number(clonedHero.currentHealth ?? clonedHero.health ?? 0),
    currentArmor: Number(clonedHero.currentArmor ?? clonedHero.armor ?? 0),
    currentEnergy: Number(clonedHero.currentEnergy ?? clonedHero.energy ?? 0),
    currentSpeed: Number(clonedHero.currentSpeed ?? clonedHero.speed ?? 0),
    currentSpellPower: Number(clonedHero.currentSpellPower ?? clonedHero.spellPower ?? 0),
  };
};

export const getValidDraftSlots = (state, player) => {
  const { main, reserve } = getPlayerBoards(state, player);
  const valid = [];
  const mainCount = main.filter(tile => tile && tile.hero && !tile._dead).length;
  const reserveCount = reserve.filter(tile => tile && tile.hero && !tile._dead).length;

  if (mainCount < 5) {
    main.forEach((tile, index) => {
      if (!tile?.hero) valid.push({ index, type: 'main' });
    });
  }
  if (reserveCount < 2) {
    reserve.forEach((tile, index) => {
      if (!tile?.hero) valid.push({ index, type: 'reserve' });
    });
  }
  return valid;
};

export const applyDraftPick = (state, player, hero, slot) => {
  if (!hero || !slot) return cloneDraftState(state);
  const nextState = cloneDraftState(state);
  const boards = getPlayerBoards(nextState, player);
  const nextMain = cloneBoard(boards.main);
  const nextReserve = cloneBoard(boards.reserve);
  const side = player === 'player2' ? 'p2' : 'p1';
  const sourceBoard = slot.type === 'main' ? nextMain : nextReserve;
  const tile = createDraftTile(hero, sourceBoard[slot.index] || {
    boardName: `${side}${slot.type === 'main' ? 'Board' : 'Reserve'}`,
    index: slot.index,
  });
  if (tile.hero.fixedPositional) {
    tile.hero._startingRow = slot.type === 'reserve' ? 'reserve' : ['front', 'middle', 'back'][indexToRow(slot.index, side)];
  }
  sourceBoard[slot.index] = tile;

  if (player === 'player2') {
    nextState.p2Main = nextMain;
    nextState.p2Reserve = nextReserve;
  } else {
    nextState.p1Main = nextMain;
    nextState.p1Reserve = nextReserve;
  }
  return nextState;
};

const removeHeroFromPool = (heroes, hero) => (heroes || []).filter(entry => entry && entry.id !== hero?.id);

const getTargetCoverage = (targets = []) => {
  let coverage = 1;
  (targets || []).forEach((target) => {
    if (!target) return;
    const maxTargets = typeof target.max === 'number' && target.max > 0 ? target.max : 1;
    switch (target.type) {
      case 'board':
      case 'all':
        coverage = Math.max(coverage, 3);
        break;
      case 'frontTwoRows':
        coverage = Math.max(coverage, 2.5);
        break;
      case 'frontRow':
      case 'middleRow':
      case 'backRow':
      case 'frontmostRowWithHero':
      case 'backmostRowWithHero':
      case 'rowContainingHighestArmor':
      case 'rowContainingLowestArmor':
      case 'rowWithHighestSumArmor':
      case 'rowWithMostHeroes':
      case 'gridWithMostHeroes':
      case 'cornerTiles':
        coverage = Math.max(coverage, 1.8);
        break;
      case 'column':
      case 'projectilePlus1':
      case 'adjacent':
      case 'nearestToLastTarget':
      case 'adjacentToSelf':
        coverage = Math.max(coverage, 1.6);
        break;
      case 'self':
        coverage = Math.max(coverage, 0.6);
        break;
      default:
        coverage = Math.max(coverage, Math.min(1.3, maxTargets));
        break;
    }
  });
  return coverage;
};

const estimateEffectValue = evaluateEffectValue;

const getProfileFormulaValue = (formula = {}) => {
  if (!formula) return 0;
  let value = Number(formula.value || formula.base || 0);
  if (formula.type === 'roll') {
    value = Number(formula.base || 0) + ((Number(formula.die || 6) + 1) / 2);
  }
  if (formula.divideByTargetSpeed) {
    const quotient = value / EXPECTED_TARGET_SPEED;
    value = formula.roundUp ? Math.ceil(quotient) : Math.floor(quotient);
  }
  return Math.max(0, value);
};

const buildHeroProfile = (hero) => {
  const profile = {
    damage: 0,
    support: 0,
    control: 0,
    aoe: 0,
    durability: Number(hero?.health || 0) + Number(hero?.armor || 0) * 2,
    effectPressure: 0,
    buffValue: 0,
    maxDebuffValue: 0,
    maxBuffValue: 0,
    cleanseCoverage: 0,
    cleanseHealBonus: 0,
    buffStripCoverage: 0,
    producerTags: new Set(),
    consumerTags: new Set(),
  };

  Object.values(hero?.spells || {}).forEach((spellData) => {
    const spellId = spellData?.spell || spellData?.id;
    const spell = spellId ? getSpellById(spellId) : null;
    const spec = spell?.spec;
    if (!spec) return;

    const formula = spec.formula || {};
    const targets = spec.targets || [];
    const post = spec.post || {};
    const counterPosts = [post, ...(spec.perTargetExtras || []).map((extra) => extra?.post)].filter(Boolean);
    const effects = spec.effects || [];
    const baseValue = getProfileFormulaValue(formula);
    const targetCoverage = getTargetCoverage(targets);

    if (formula.type === 'attackPower' || formula.type === 'damage' || formula.type === 'roll') {
      profile.damage += Math.max(1, baseValue);
    }
    if (formula.type === 'heal' || formula.type === 'healPower') {
      profile.support += Math.max(2, baseValue);
    }
    if (hasMultiTargetEnemySpell(spell)) {
      profile.aoe += 1;
    }
    if (post.moveAllBack || post.moveRowBack || post.knockBack) {
      profile.control += 3;
    }
    if (counterPosts.some((entry) => entry.removeTopDebuff || entry.removeDebuffs || entry.healIfRemoved)) {
      profile.support += 4;
      profile.consumerTags.add('ally-debuff');
      profile.cleanseCoverage += counterPosts.some((entry) => entry.removeDebuffs) ? Math.max(1.5, targetCoverage) : Math.max(1, targetCoverage);
      profile.cleanseHealBonus += counterPosts.reduce((sum, entry) => sum + Number(entry.healIfRemoved?.amount || 0), 0) * Math.max(1, targetCoverage);
    }
    if (post.onlyApplyIfHasDebuff) {
      profile.consumerTags.add('enemy-debuff');
    }
    if (post.onlyApplyToWithEffect) {
      profile.consumerTags.add(post.onlyApplyToWithEffect);
    }
    if (counterPosts.some((entry) => entry.removeTopPositiveEffect)) {
      profile.consumerTags.add('enemy-buff');
      profile.control += 2;
      profile.buffStripCoverage += Math.max(1, targetCoverage);
    }
    if (post.removeTopEffectByName?.name) {
      profile.consumerTags.add(post.removeTopEffectByName.name);
      profile.control += 2;
    }
    if (post.removeCorpse) {
      profile.consumerTags.add('corpse');
      profile.control += 2;
    }
    if (post.deltaEnergy) {
      profile.support += Math.abs(typeof post.deltaEnergy === 'number' ? post.deltaEnergy : Number(post.deltaEnergy?.amount || 0));
    }
    if (typeof formula.addTargetEffectNameCount === 'string') {
      profile.consumerTags.add(formula.addTargetEffectNameCount);
    }
    if (typeof formula.addTargetEffectsMultiplier === 'number') {
      profile.consumerTags.add('enemy-buff');
    }

    effects.forEach((effect) => {
      const resolved = typeof effect === 'string' ? getEffectByName(effect) : effect;
      if (!resolved?.name) return;
      const effectUnitValue = estimateEffectValue(resolved);
      profile.producerTags.add(resolved.name);
      if (resolved.kind === 'debuff') {
        profile.producerTags.add('enemy-debuff');
        profile.control += 1;
        profile.effectPressure += effectUnitValue * targetCoverage;
        profile.maxDebuffValue = Math.max(profile.maxDebuffValue, effectUnitValue);
      }
      if (resolved.kind === 'buff') {
        profile.producerTags.add('ally-buff');
        profile.support += 1;
        profile.buffValue += effectUnitValue * targetCoverage;
        profile.maxBuffValue = Math.max(profile.maxBuffValue, effectUnitValue);
      }
    });

    if (post.applyEffectWithChance?.effect) {
      const chanceEffect = getEffectByName(post.applyEffectWithChance.effect);
      const chance = Number(post.applyEffectWithChance.chance ?? 1);
      if (chanceEffect) {
        const chanceValue = estimateEffectValue(chanceEffect) * chance;
        if (chanceEffect.kind === 'debuff') {
          profile.producerTags.add(chanceEffect.name);
          profile.producerTags.add('enemy-debuff');
          profile.effectPressure += chanceValue * targetCoverage;
          profile.maxDebuffValue = Math.max(profile.maxDebuffValue, chanceValue);
        }
        if (chanceEffect.kind === 'buff') {
          profile.producerTags.add(chanceEffect.name);
          profile.producerTags.add('ally-buff');
          profile.buffValue += chanceValue * targetCoverage;
          profile.maxBuffValue = Math.max(profile.maxBuffValue, chanceValue);
        }
      }
    }
  });

  return profile;
};

const profileCache = new Map();
const getHeroProfile = (hero) => {
  const cacheKey = hero?.id || hero?.name || Math.random().toString(36);
  if (!profileCache.has(cacheKey)) {
    profileCache.set(cacheKey, buildHeroProfile(hero));
  }
  return profileCache.get(cacheKey);
};

const getRosterProfiles = (tiles = []) => tiles
  .filter(isAliveTile)
  .map(tile => ({ hero: tile.hero, profile: getHeroProfile(tile.hero) }));

const countMatchingTags = (profiles, tag) => profiles.reduce((sum, entry) => sum + (entry.profile.producerTags.has(tag) ? 1 : 0), 0);

const evaluateCompositionScore = (allyTiles, enemyTiles) => {
  const allyProfiles = getRosterProfiles(allyTiles);
  const enemyProfiles = getRosterProfiles(enemyTiles);
  const supportCount = allyProfiles.filter(entry => entry.profile.support >= 4).length;
  const frontlineCount = allyProfiles.filter(entry => entry.profile.durability >= 12).length;
  let score = 0;

  if (supportCount === 0) score -= 5;
  else if (supportCount === 1) score += 4;
  else if (supportCount === 2) score += 2;
  else score -= 2;

  if (frontlineCount === 0) score -= 5;
  else if (frontlineCount === 1) score += 3;
  else if (frontlineCount === 2) score += 2;

  allyProfiles.forEach((entry) => {
    entry.profile.consumerTags.forEach((tag) => {
      if (tag === 'ally-debuff') return;
      const allyMatches = countMatchingTags(allyProfiles, tag);
      const enemyMatches = countMatchingTags(enemyProfiles, tag);
      if (allyMatches > 0) score += 2.5;
      else if (enemyMatches > 0 && (tag === 'enemy-buff' || tag === 'enemy-debuff')) score += 1.5;
      else score -= 1;
    });
  });

  const totalControl = allyProfiles.reduce((sum, entry) => sum + entry.profile.control, 0);
  const totalAoe = allyProfiles.reduce((sum, entry) => sum + entry.profile.aoe, 0);
  score += Math.min(4, totalControl * 0.5) + Math.min(3, totalAoe * 0.5);

  return score;
};

const evaluateEffectMatchup = (allyTiles, enemyTiles) => {
  const allyProfiles = getRosterProfiles(allyTiles).map(entry => entry.profile);
  const enemyProfiles = getRosterProfiles(enemyTiles).map(entry => entry.profile);
  if (!allyProfiles.length && !enemyProfiles.length) return 0;

  const allyEffectPressure = allyProfiles.reduce((sum, profile) => sum + profile.effectPressure, 0);
  const enemyEffectPressure = enemyProfiles.reduce((sum, profile) => sum + profile.effectPressure, 0);
  const allyBuffValue = allyProfiles.reduce((sum, profile) => sum + profile.buffValue, 0);
  const enemyBuffValue = enemyProfiles.reduce((sum, profile) => sum + profile.buffValue, 0);

  const enemyMaxDebuffValue = enemyProfiles.reduce((max, profile) => Math.max(max, profile.maxDebuffValue || 0), 0);
  const allyMaxDebuffValue = allyProfiles.reduce((max, profile) => Math.max(max, profile.maxDebuffValue || 0), 0);
  const enemyMaxBuffValue = enemyProfiles.reduce((max, profile) => Math.max(max, profile.maxBuffValue || 0), 0);
  const allyMaxBuffValue = allyProfiles.reduce((max, profile) => Math.max(max, profile.maxBuffValue || 0), 0);

  const allyCleanseValue = allyProfiles.reduce((sum, profile) => sum + (profile.cleanseCoverage * enemyMaxDebuffValue) + profile.cleanseHealBonus, 0);
  const enemyCleanseValue = enemyProfiles.reduce((sum, profile) => sum + (profile.cleanseCoverage * allyMaxDebuffValue) + profile.cleanseHealBonus, 0);
  const allyBuffStripValue = allyProfiles.reduce((sum, profile) => sum + (profile.buffStripCoverage * enemyMaxBuffValue), 0);
  const enemyBuffStripValue = enemyProfiles.reduce((sum, profile) => sum + (profile.buffStripCoverage * allyMaxBuffValue), 0);

  let score = 0;
  score += Math.min(allyCleanseValue, enemyEffectPressure) * 0.55;
  score -= Math.min(enemyCleanseValue, allyEffectPressure) * 0.2;
  score += Math.max(0, allyEffectPressure - enemyCleanseValue * 0.7) * 0.35;
  score -= Math.max(0, enemyEffectPressure - allyCleanseValue * 0.7) * 0.45;
  score += Math.min(allyBuffStripValue, enemyBuffValue) * 0.45;
  score -= Math.min(enemyBuffStripValue, allyBuffValue) * 0.12;
  score += Math.min(allyBuffStripValue, enemyBuffValue) * 0.45;
  score -= Math.min(enemyBuffStripValue, allyBuffValue) * 0.3;

  if (enemyEffectPressure > 0 && allyCleanseValue === 0) score -= enemyEffectPressure * 0.1;
  if (allyEffectPressure > 0 && enemyCleanseValue === 0) score += allyEffectPressure * 0.08;

  return score;
};

const counterCapabilities = (spell) => {
  const spec = spell?.spec || {};
  const posts = [spec.post, ...(spec.perTargetExtras || []).map((extra) => extra?.post)].filter(Boolean);
  return {
    cleanse: posts.some((post) => post.removeTopDebuff || post.removeDebuffs),
    strip: posts.some((post) => post.removeTopPositiveEffect),
  };
};

const counterCoverage = (boards, kind, side) => {
  let coverage = 0;
  boards.main.forEach((tile, index) => {
    if (!isAliveTile(tile)) return;
    const row = getRowKey(index, side);
    if (Number(tile.hero.spells?.[row]?.casts || 0) <= 0) return;
    if (counterCapabilities(getActiveSpell(tile.hero, index, side))[kind]) coverage += 1;
  });
  boards.reserve.forEach((tile) => {
    if (!isAliveTile(tile)) return;
    const profile = getHeroProfile(tile.hero);
    if (kind === 'cleanse' ? profile.cleanseCoverage > 0 : profile.buffStripCoverage > 0) coverage += 0.25;
  });
  return Math.min(1, coverage);
};

const evaluateCounterMatchup = (state, player) => {
  const ally = getPlayerBoards(state, player);
  const enemy = getPlayerBoards(state, getOpponent(player));
  const enemyProfiles = getRosterProfiles([...enemy.main, ...enemy.reserve]).map(({ profile }) => profile);
  const debuffs = enemyProfiles.reduce((sum, profile) => sum + profile.effectPressure, 0);
  const buffs = enemyProfiles.reduce((sum, profile) => sum + profile.buffValue, 0);
  const side = player === 'player2' ? 'p2' : 'p1';
  return Math.min(25, debuffs) * counterCoverage(ally, 'cleanse', side) * 0.8
    + Math.min(25, buffs) * counterCoverage(ally, 'strip', side) * 0.8;
};

const MULTI_TARGET_TYPES = new Set([
  'board', 'all', 'column', 'adjacent', 'projectilePlus1', 'frontRow',
  'frontTwoRows', 'middleRow', 'backRow', 'frontmostRowWithHero',
  'backmostRowWithHero', 'rowWithHighestSumArmor', 'rowContainingHighestArmor',
  'rowContainingLowestArmor', 'rowWithMostHeroes', 'gridWithMostHeroes', 'cornerTiles',
]);

const hasMultiTargetEnemySpell = (spell) => (spell?.spec?.targets || []).some((target) => (
  target && (target.side || 'enemy') === 'enemy'
  && (MULTI_TARGET_TYPES.has(target.type) || Number(target.max || 0) > 1)
));

const draftAttackerExposure = (tile, index, attackerSide, defenderSide, boards) => {
  const row = getRowKey(index, attackerSide);
  if (Number(tile.hero.spells?.[row]?.casts || 0) <= 0) return 0;
  const spell = getActiveSpell(tile.hero, index, attackerSide);
  if (!hasMultiTargetEnemySpell(spell)) return 0;
  const defenderBoard = defenderSide === 'p1' ? boards.p1Board : boards.p2Board;
  const targets = resolveTargets(spell.spec.targets, { boardName: attackerSide, index, tile }, boards)
    .filter((target) => target.board === defenderSide && isAliveTile(defenderBoard[target.index]));
  const distinctTargets = new Set(targets.map((target) => target.index)).size;
  if (distinctTargets < 2) return 0;
  const damage = getProfileFormulaValue(spell.spec.formula || {});
  const debuffs = (spell.spec.effects || []).reduce((sum, effect) => {
    const resolved = typeof effect === 'string' ? getEffectByName(effect) : effect;
    return sum + (resolved?.kind === 'debuff' ? Math.min(4, estimateEffectValue(resolved)) : 0);
  }, 0);
  const targetCountMultiplier = Number(spell.spec.formula?.addResolvedTargetCountMultiplier || 0);
  // Count amplification on every target, relative to a single-target baseline.
  const amplifiedDamage = (distinctTargets ** 2 - 1) * targetCountMultiplier;
  return Math.max(0, (distinctTargets - 1) * Math.max(1, damage + debuffs * 0.5) + amplifiedDamage);
};

export const evaluateDraftFormationExposure = (state, defender) => {
  const attacker = getOpponent(defender);
  const attackerSide = attacker === 'player2' ? 'p2' : 'p1';
  const defenderSide = defender === 'player2' ? 'p2' : 'p1';
  const boards = {
    p1Board: state.p1Main, p1Reserve: state.p1Reserve,
    p2Board: state.p2Main, p2Reserve: state.p2Reserve,
  };
  let exposure = 0;
  getPlayerBoards(state, attacker).main.forEach((tile, index) => {
    if (!isAliveTile(tile)) return;
    exposure += draftAttackerExposure(tile, index, attackerSide, defenderSide, boards);
  });
  return exposure;
};

const evaluateDraftStateScore = (state, player) => {
  const opponent = getOpponent(player);
  const allyBoards = getPlayerBoards(state, player);
  const enemyBoards = getPlayerBoards(state, opponent);
  const allyTiles = [...allyBoards.main, ...allyBoards.reserve];
  const enemyTiles = [...enemyBoards.main, ...enemyBoards.reserve];
  const boardScore = evaluateBoardAdvantage(state.p2Main, state.p2Reserve, state.p1Main, state.p1Reserve);
  const perspectiveBoardScore = player === 'player2' ? boardScore : -boardScore;
  const effectScore = evaluateEffectMatchup(allyTiles, enemyTiles);
  const counterScore = evaluateCounterMatchup(state, player) - evaluateCounterMatchup(state, opponent);
  const formationScore = evaluateDraftFormationExposure(state, opponent) - evaluateDraftFormationExposure(state, player);
  return perspectiveBoardScore * 0.2 + effectScore + counterScore + formationScore;
};

const buildDraftRoundState = (state) => ({
  p1Board: cloneBoard(state.p1Main || []),
  p1Reserve: cloneBoard(state.p1Reserve || []),
  p2Board: cloneBoard(state.p2Main || []),
  p2Reserve: cloneBoard(state.p2Reserve || []),
  roundNumber: 1,
  priorityPlayer: 'player1',
  lastCastActionBySide: null,
  gameMode: 'classic',
});

const evaluateResolvedDraftState = (resultState, player) => {
  const boardScore = evaluateBoardAdvantage(
    resultState.p2Board || resultState.p2Main || [],
    resultState.p2Reserve || [],
    resultState.p1Board || resultState.p1Main || [],
    resultState.p1Reserve || [],
  );
  const perspectiveBoardScore = player === 'player2' ? boardScore : -boardScore;
  const allyTiles = player === 'player2'
    ? [...(resultState.p2Board || []), ...(resultState.p2Reserve || [])]
    : [...(resultState.p1Board || []), ...(resultState.p1Reserve || [])];
  const enemyTiles = player === 'player2'
    ? [...(resultState.p1Board || []), ...(resultState.p1Reserve || [])]
    : [...(resultState.p2Board || []), ...(resultState.p2Reserve || [])];
  return perspectiveBoardScore * 0.2 + evaluateEffectMatchup(allyTiles, enemyTiles);
};

const simulateDraftRoundScore = async (state, player) => {
  let currentState = buildDraftRoundState(state);
  try {
    for (let roundIndex = 0; roundIndex < DRAFT_SIMULATION_ROUNDS; roundIndex += 1) {
      currentState = simulateDraftMovementPhase(currentState);
      const result = await executeRound(currentState, {
        castDelayMs: 0,
        postEffectDelayMs: 0,
        reactionDelayMs: 0,
        postCastDelayMs: 0,
        speedMultiplier: 1,
        onStep: null,
        quiet: true,
        skipAnimationDelays: true,
      });

      currentState = {
        p1Board: cloneBoard(result.p1Board || currentState.p1Board || []),
        p1Reserve: cloneBoard(result.p1Reserve || currentState.p1Reserve || []),
        p2Board: cloneBoard(result.p2Board || currentState.p2Board || []),
        p2Reserve: cloneBoard(result.p2Reserve || currentState.p2Reserve || []),
        roundNumber: Number(currentState.roundNumber || 1) + 1,
        priorityPlayer: result.priorityPlayer || currentState.priorityPlayer || 'player1',
        lastCastActionBySide: result.lastCastActionBySide || currentState.lastCastActionBySide || null,
        gameMode: currentState.gameMode || 'classic',
      };
    }
    return evaluateResolvedDraftState(currentState, player);
  } catch (_) {
    return null;
  }
};

const scoreDraftStateWithSimulation = async (state, player) => {
  const staticScore = evaluateDraftStateScore(state, player);
  const simulatedScore = await simulateDraftRoundScore(state, player);
  return staticScore + ((simulatedScore ?? staticScore) * DRAFT_SIMULATION_WEIGHT);
};

const getBestFollowupScore = async (availableHeroes, state, player) => {
  if (!availableHeroes?.length) return null;
  const followupChoices = getPickChoicesForPlayer(availableHeroes, state, player)
    .slice(0, DRAFT_TOP_FOLLOWUP_CANDIDATES);
  if (!followupChoices.length) return null;

  let bestScore = -Infinity;
  for (const followup of followupChoices) {
    const followupState = applyDraftPick(state, player, followup.hero, { index: followup.slotIndex, type: followup.slotType });
    const followupScore = await scoreDraftStateWithSimulation(followupState, player);
    if (followupScore > bestScore) bestScore = followupScore;
  }

  return Number.isFinite(bestScore) ? bestScore : null;
};

const scorePickChoice = (hero, slot, state, player) => {
  const opponent = getOpponent(player);
  const allyBoards = getPlayerBoards(state, player);
  const enemyBoards = getPlayerBoards(state, opponent);
  const tileIndex = slot.type === 'main' ? slot.index : -1 - slot.index;
  const enemyBoardFull = [...enemyBoards.main, ...Array(Math.max(0, 9 - enemyBoards.main.length)).fill(null)];
  const allyBoardFull = [...allyBoards.main, ...Array(Math.max(0, 9 - allyBoards.main.length)).fill(null)];
  const easyScore = evaluateHeroPoints(
    hero,
    tileIndex,
    player === 'player2',
    enemyBoardFull,
    enemyBoards.reserve,
    allyBoardFull,
    allyBoards.reserve,
  );

  const projected = applyDraftPick(state, player, hero, slot);
  return easyScore + evaluateDraftStateScore(projected, player);
};

const getSlotChoicesForHero = (hero, state, player) => {
  const slots = getValidDraftSlots(state, player);
  if (!hero || !slots.length) return [];

  return slots.map((slot) => ({
    hero,
    slotIndex: slot.index,
    slotType: slot.type,
    score: scorePickChoice(hero, slot, state, player),
  })).sort((left, right) => right.score - left.score);
};

const getPickChoicesForPlayer = (availableHeroes, state, player) => {
  if (!getValidDraftSlots(state, player).length || !availableHeroes?.length) return [];

  const byHero = [];
  availableHeroes.forEach((hero) => {
    const [bestChoice] = getSlotChoicesForHero(hero, state, player);
    if (bestChoice) byHero.push(bestChoice);
  });

  byHero.sort((left, right) => right.score - left.score);
  return byHero;
};

const getEasyAIPlusProjectedPick = (availableHeroes, state, player) => {
  return getEasyAIPlusProjectedChoices(availableHeroes, state, player)[0] || null;
};

const getEasyAIPlusProjectedChoices = (availableHeroes, state, player) => {
  const slots = getValidDraftSlots(state, player);
  if (!availableHeroes?.length || !slots.length) return [];

  const opponent = getOpponent(player);
  const ownBoards = getPlayerBoards(state, player);
  const enemyBoards = getPlayerBoards(state, opponent);
  const isP2 = player === 'player2';
  const choices = [];

  availableHeroes.forEach((hero) => {
    slots.forEach((slot) => {
      const tileIndex = slot.type === 'main' ? slot.index : -1 - slot.index;
      const score = evaluateHeroPoints(
        hero,
        tileIndex,
        isP2,
        enemyBoards.main,
        enemyBoards.reserve,
        ownBoards.main,
        ownBoards.reserve,
        null,
        EASY_AI_PLUS_EVALUATION_OPTIONS,
      );
      choices.push({ hero, slotIndex: slot.index, slotType: slot.type, score });
    });
  });

  return choices.sort((left, right) => (
    right.score - left.score
    || left.hero.id.localeCompare(right.hero.id)
    || left.slotType.localeCompare(right.slotType)
    || left.slotIndex - right.slotIndex
  ));
};

export const completeMediumDraft = (state, availableHeroes, actions = []) => {
  let projectedState = cloneDraftState(state);
  let pool = [...(availableHeroes || [])];

  for (const action of actions || []) {
    if (!pool.length) break;
    if (action?.type === 'ban') {
      const banned = makeEasyBanDecision(pool);
      pool = removeHeroFromPool(pool, banned);
      continue;
    }
    if (action?.type !== 'pick' || !['player1', 'player2'].includes(action.player)) continue;
    const choice = getEasyAIPlusProjectedPick(pool, projectedState, action.player);
    if (!choice) continue;
    projectedState = applyDraftPick(projectedState, action.player, choice.hero, {
      index: choice.slotIndex,
      type: choice.slotType,
    });
    pool = removeHeroFromPool(pool, choice.hero);
  }

  return { state: projectedState, pool };
};

const getDraftBeamStateKey = (state, pool) => JSON.stringify({
  p1Main: (state.p1Main || []).map((tile) => tile?.hero?.id || null),
  p1Reserve: (state.p1Reserve || []).map((tile) => tile?.hero?.id || null),
  p2Main: (state.p2Main || []).map((tile) => tile?.hero?.id || null),
  p2Reserve: (state.p2Reserve || []).map((tile) => tile?.hero?.id || null),
  pool: (pool || []).map((hero) => hero.id).sort(),
});

const getCompletedDraftStateKey = (state) => JSON.stringify([
  ...(state.p1Main || []),
  ...(state.p1Reserve || []),
  ...(state.p2Main || []),
  ...(state.p2Reserve || []),
].map((tile) => tile?.hero?.id || null));

const getDraftBeamChoiceKey = (choice, action) => action.type === 'ban'
  ? choice.hero.id
  : getDraftChoiceKey(choice);

const appendSpellUniqueChoices = (selected, choices, player, limit) => {
  const spellKeys = new Set(selected.map((choice) => getDraftSpellKey(choice, player)));
  for (const choice of choices) {
    if (selected.length >= limit) break;
    const spellKey = getDraftSpellKey(choice, player);
    if (spellKeys.has(spellKey)) continue;
    selected.push(choice);
    spellKeys.add(spellKey);
  }
};

export const buildMediumDraftContinuationChoices = (state, pool, action) => {
  if (action.type === 'ban') return getBanChoicesForPlayer(pool, state, action.player)
    .slice(0, DRAFT_BEAM_ACTIONS_PER_STATE);
  if (action.type !== 'pick') return [];

  const genericChoices = getPickChoicesForPlayer(pool, state, action.player);
  const selected = [];
  appendSpellUniqueChoices(
    selected,
    getFormationResponseChoices(pool, state, action.player),
    action.player,
    DRAFT_BEAM_FORMATION_PICKS,
  );
  appendSpellUniqueChoices(selected, genericChoices, action.player, selected.length + DRAFT_BEAM_GENERIC_PICKS);
  appendSpellUniqueChoices(selected, getLethalResponseChoices(pool, state, action.player), action.player, selected.length + 1);
  appendSpellUniqueChoices(
    selected,
    getDraftRemovalChoices(getEasyAIPlusProjectedChoices(pool, state, action.player), state, action.player),
    action.player,
    selected.length + 2,
  );
  appendSpellUniqueChoices(selected, genericChoices, action.player, DRAFT_BEAM_ACTIONS_PER_STATE);
  return selected;
};

const applyDraftBeamChoice = (state, pool, action, choice) => ({
  state: action.type === 'pick'
    ? applyDraftPick(state, action.player, choice.hero, { index: choice.slotIndex, type: choice.slotType })
    : state,
  pool: removeHeroFromPool(pool, choice.hero),
});

const retainDraftBeamStates = (scenarios, player, preserveRoots = false) => {
  const distinct = new Map();
  for (const scenario of scenarios) {
    const stateKey = getDraftBeamStateKey(scenario.state, scenario.pool);
    const key = preserveRoots ? JSON.stringify([scenario.rootKey, stateKey]) : stateKey;
    const previous = distinct.get(key);
    if (!previous || scenario.score > previous.score) distinct.set(key, scenario);
  }
  const ranked = [...distinct.values()].sort((left, right) => (
    right.score - left.score
    || left.rootKey.localeCompare(right.rootKey)
  ));
  const retained = [];
  const roots = new Set();
  for (const scenario of ranked) {
    if (roots.has(scenario.rootKey)) continue;
    retained.push(scenario);
    roots.add(scenario.rootKey);
    if (retained.length === DRAFT_BEAM_WIDTH) return retained;
  }
  for (const scenario of ranked) {
    if (retained.includes(scenario)) continue;
    retained.push(scenario);
    if (retained.length === DRAFT_BEAM_WIDTH) break;
  }
  return retained;
};

export const buildMediumDraftBeam = (state, availableHeroes, rootAction, rootChoices, futureActions = [], {
  getContinuationChoices = buildMediumDraftContinuationChoices,
  completeDraft = completeMediumDraft,
  preserveRoots = false,
} = {}) => {
  const roots = rootChoices.map((choice) => {
    const applied = applyDraftBeamChoice(state, availableHeroes, rootAction, choice);
    return {
      ...applied,
      rootKey: getDraftBeamChoiceKey(choice, rootAction),
      rootChoice: choice,
      score: choice.score,
    };
  });
  let scenarios = retainDraftBeamStates(roots, rootAction.player, preserveRoots);
  const searchedActions = (futureActions || []).slice(0, Math.max(0, DRAFT_BEAM_DEPTH - 1));

  for (const action of searchedActions) {
    if (!['ban', 'pick'].includes(action?.type) || !['player1', 'player2'].includes(action.player)) continue;
    const expanded = scenarios.flatMap((scenario) => {
      const choices = getContinuationChoices(scenario.state, scenario.pool, action);
      if (!choices.length) return [scenario];
      return choices.map((choice) => {
        const applied = applyDraftBeamChoice(scenario.state, scenario.pool, action, choice);
        return {
          ...applied,
          rootKey: scenario.rootKey,
          rootChoice: scenario.rootChoice,
          score: choice.score,
        };
      });
    });
    scenarios = retainDraftBeamStates(expanded, action.player, preserveRoots);
  }

  const completed = new Map();
  for (const scenario of scenarios) {
    const draft = completeDraft(scenario.state, scenario.pool, futureActions.slice(searchedActions.length));
    const key = getCompletedDraftStateKey(draft.state);
    const existing = completed.get(key);
    if (existing) {
      existing.rootKeys.add(scenario.rootKey);
    } else {
      completed.set(key, { state: draft.state, rootKeys: new Set([scenario.rootKey]) });
    }
  }
  return [...completed.values()];
};

const removeDraftHero = (state, player, heroId) => {
  const nextState = cloneDraftState(state);
  const boards = getPlayerBoards(nextState, player);
  for (const board of [boards.main, boards.reserve]) {
    const index = board.findIndex((tile) => tile?.hero?.id === heroId);
    if (index === -1) continue;
    board[index] = { ...board[index], hero: null };
    return nextState;
  }
  return null;
};

const repairDraftRootPlacement = (state, rootChoice) => {
  const withoutRoot = removeDraftHero(state, 'player2', rootChoice.hero.id);
  if (!withoutRoot) return { state, rootChoice };
  const candidates = getSlotChoicesForHero(rootChoice.hero, withoutRoot, 'player2')
    .filter((choice) => choice.slotType === rootChoice.slotType)
    .map((choice) => {
      const projected = applyDraftPick(withoutRoot, 'player2', choice.hero, {
        index: choice.slotIndex,
        type: choice.slotType,
      });
      return {
        choice,
        state: projected,
        exposure: evaluateDraftFormationExposure(projected, 'player2'),
      };
    })
    .sort((left, right) => (
      left.exposure - right.exposure
      || right.choice.score - left.choice.score
      || left.choice.slotIndex - right.choice.slotIndex
    ));
  if (!candidates.length) return { state, rootChoice };
  return { state: candidates[0].state, rootChoice: candidates[0].choice };
};

export const repairMediumDraftBeamRootPlacements = (beam, rootChoices) => beam.flatMap((scenario) => (
  [...scenario.rootKeys].map((rootKey) => {
    const rootChoice = rootChoices.get(rootKey);
    if (!rootChoice) return { ...scenario, rootKeys: new Set([rootKey]) };
    const repaired = repairDraftRootPlacement(scenario.state, rootChoice);
    return {
      state: repaired.state,
      rootChoice: repaired.rootChoice,
      rootKeys: new Set([getDraftChoiceKey(repaired.rootChoice)]),
    };
  })
));

const getFormationResponseChoices = (pool, state, player) => {
  const side = player === 'player1' ? 'p1' : 'p2';
  const enemySide = side === 'p1' ? 'p2' : 'p1';
  const own = getPlayerBoards(state, player);
  const enemy = getPlayerBoards(state, getOpponent(player));
  const choices = [];

  for (const hero of pool) {
    for (const slot of getValidDraftSlots(state, player).filter(({ type }) => type === 'main')) {
      const spellData = hero.spells?.[getRowKey(slot.index, side)];
      const spell = getActiveSpell(hero, slot.index, side);
      const hasPositionalMultiTarget = (spell?.spec?.targets || []).some((target) => (
        target
        && (target.side || 'enemy') === 'enemy'
        && target.type !== 'board'
        && target.type !== 'all'
        && (MULTI_TARGET_TYPES.has(target.type) || Number(target.max || 0) > 1)
      ));
      if (!spell || !hasPositionalMultiTarget || Number(spellData?.casts || 0) <= 0) continue;

      const energy = Number(hero.currentEnergy ?? hero.energy ?? 0) + Number(hero.currentSpeed ?? hero.speed ?? 0);
      if (energy < Number(spellData.cost || 0)) continue;

      const board = [...own.main];
      board[slot.index] = createDraftTile(hero, board[slot.index]);
      const boards = side === 'p1'
        ? { p1Board: board, p1Reserve: own.reserve, p2Board: enemy.main, p2Reserve: enemy.reserve }
        : { p2Board: board, p2Reserve: own.reserve, p1Board: enemy.main, p1Reserve: enemy.reserve };
      const targets = resolveTargets(spell.spec.targets || [], { boardName: side, index: slot.index, tile: board[slot.index] }, boards)
        .filter((target) => target.board === enemySide && isAliveTile(enemy.main[target.index]));
      const distinctTargets = new Set(targets.map((target) => target.index)).size;
      if (distinctTargets < 2) continue;

      const damage = getProfileFormulaValue(spell.spec.formula || {});
      const debuffValue = (spell.spec.effects || []).reduce((sum, effect) => {
        const resolved = typeof effect === 'string' ? getEffectByName(effect) : effect;
        return sum + (resolved?.kind === 'debuff' ? estimateEffectValue(resolved) : 0);
      }, 0);
      const score = distinctTargets * Math.max(1, damage + debuffValue * 0.5);
      choices.push({ hero, slotIndex: slot.index, slotType: slot.type, score });
    }
  }

  const selected = [];
  appendSpellUniqueChoices(selected, choices.sort((left, right) => (
    right.score - left.score
    || left.hero.id.localeCompare(right.hero.id)
    || left.slotIndex - right.slotIndex
  )), player, DRAFT_BEAM_FORMATION_PICKS);
  return selected;
};

const getFormationResponseChoice = (pool, state, player) => (
  getFormationResponseChoices(pool, state, player)[0] || null
);

const applyProjectedDraftAction = (state, pool, action) => {
  if (!action || !pool.length) return { state, pool };
  if (action.type === 'ban') {
    const banned = makeEasyBanDecision(pool);
    return { state, pool: removeHeroFromPool(pool, banned) };
  }
  if (action.type !== 'pick' || !['player1', 'player2'].includes(action.player)) return { state, pool };

  const choice = getEasyAIPlusProjectedPick(pool, state, action.player);
  if (!choice) return { state, pool };
  return {
    state: applyDraftPick(state, action.player, choice.hero, { index: choice.slotIndex, type: choice.slotType }),
    pool: removeHeroFromPool(pool, choice.hero),
  };
};

export const completeMediumDraftBranches = (state, availableHeroes, actions = []) => {
  let prefixState = cloneDraftState(state);
  let prefixPool = [...(availableHeroes || [])];
  const future = Array.isArray(actions) ? actions : [];
  const opponentPickIndex = future.findIndex((action) => action?.type === 'pick' && action.player === 'player1');

  if (opponentPickIndex === -1) return [completeMediumDraft(prefixState, prefixPool, future)];

  for (let index = 0; index < opponentPickIndex && prefixPool.length; index += 1) {
    const applied = applyProjectedDraftAction(prefixState, prefixPool, future[index]);
    prefixState = applied.state;
    prefixPool = applied.pool;
  }

  const rankedChoices = getEasyAIPlusProjectedChoices(prefixPool, prefixState, 'player1');
  const baseline = rankedChoices[0] || null;
  const lethal = getLethalResponseChoices(prefixPool, prefixState, 'player1')[0] || null;
  const formation = getFormationResponseChoice(prefixPool, prefixState, 'player1');
  const branches = [];
  for (const choice of [baseline, lethal, formation]) {
    if (!choice || branches.some((entry) => getDraftChoiceKey(entry) === getDraftChoiceKey(choice))) continue;
    branches.push(choice);
  }
  branches.push(...getDraftRemovalChoices(
    rankedChoices,
    prefixState,
    'player1',
    new Set(branches.map(getDraftChoiceKey)),
  ));
  if (!branches.length) return [completeMediumDraft(prefixState, prefixPool, future.slice(opponentPickIndex))];

  return branches.map((choice) => {
    const picked = applyDraftPick(prefixState, 'player1', choice.hero, {
      index: choice.slotIndex,
      type: choice.slotType,
    });
    const pool = removeHeroFromPool(prefixPool, choice.hero);
    return completeMediumDraft(picked, pool, future.slice(opponentPickIndex + 1));
  });
};

const describeDraftBoard = (main = [], reserve = [], side) => [
  ...(main || []).flatMap((tile, index) => (
    tile?.hero ? [`${tile.hero.name} (${getRowKey(index, side)})`] : []
  )),
  ...(reserve || []).flatMap((tile) => (tile?.hero ? [`${tile.hero.name} (reserve)`] : [])),
].join(', ');

export const logDraftBranchDiagnostics = (beam, choices) => {
  if (globalThis.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ !== true) return;

  const choiceByKey = new Map(choices.map((choice) => [getDraftChoiceKey(choice), choice]));
  const rows = beam.flatMap((scenario, branchIndex) => [...scenario.rootKeys].map((rootKey) => {
    const choice = scenario.rootChoice || choiceByKey.get(rootKey);
    return {
      candidate: choice.hero.name,
      candidateRow: choice.slotType === 'main'
        ? getRowKey(choice.slotIndex, 'p2')
        : 'reserve',
      candidateSlot: choice.slotIndex,
      branch: branchIndex + 1,
      player1: describeDraftBoard(scenario.state.p1Main, scenario.state.p1Reserve, 'p1'),
      player2: describeDraftBoard(scenario.state.p2Main, scenario.state.p2Reserve, 'p2'),
    };
  }));

  console.groupCollapsed('[MediumAI] Draft branch diagnostics');
  console.log('Retained beam outcomes', beam.length);
  console.table(rows);
  console.groupEnd();
};

const getDraftSpellKey = (choice, player) => {
  if (choice.slotType === 'reserve') return `reserve:${choice.hero.id}`;
  const side = player === 'player1' ? 'p1' : 'p2';
  const spell = getActiveSpell(choice.hero, choice.slotIndex, side);
  return spell?.id ? `spell:${spell.id}` : `hero-row:${choice.hero.id}:${getRowKey(choice.slotIndex, side)}`;
};

export const buildMediumDraftCandidates = (availableHeroes, state) => {
  const rankedChoices = getEasyAIPlusProjectedChoices(availableHeroes, state, 'player2');
  const selectedSpellKeys = new Set();
  const choices = [];
  for (const choice of rankedChoices) {
    const spellKey = getDraftSpellKey(choice, 'player2');
    if (selectedSpellKeys.has(spellKey)) continue;
    selectedSpellKeys.add(spellKey);
    choices.push(choice);
    if (choices.length === DRAFT_TOP_PICK_CANDIDATES) break;
  }
  const removalChoices = getDraftRemovalChoices(
    rankedChoices,
    state,
    'player2',
    new Set(choices.map(getDraftChoiceKey)),
  );
  for (const choice of removalChoices) {
    const spellKey = getDraftSpellKey(choice, 'player2');
    if (selectedSpellKeys.has(spellKey)) continue;
    selectedSpellKeys.add(spellKey);
    choices.push(choice);
  }
  return choices.map((choice) => [choice]);
};

const getLethalResponseChoices = (pool, state, player) => {
  const side = player === 'player1' ? 'p1' : 'p2';
  const enemySide = side === 'p1' ? 'p2' : 'p1';
  const own = getPlayerBoards(state, player);
  const enemy = getPlayerBoards(state, getOpponent(player));
  const slots = getValidDraftSlots(state, player).filter((slot) => slot.type === 'main');
  const responses = [];
  for (const hero of pool) {
    for (const slot of slots) {
      const row = getRowKey(slot.index, side);
      const spellData = hero.spells?.[row];
      const spell = getActiveSpell(hero, slot.index, side);
      const formula = spell?.spec?.formula;
      if (!formula || !['attackPower', 'damage', 'roll'].includes(formula.type)
        || Number(spellData?.casts || 0) <= 0) continue;
      const energy = Number(hero.currentEnergy ?? hero.energy ?? 0) + Number(hero.currentSpeed ?? hero.speed ?? 0);
      const cost = Number(spellData.cost || 0);
      const casts = cost > 0 ? Math.min(Number(spellData.casts), Math.floor(energy / cost)) : 0;
      if (casts < 1) continue;
      const board = [...own.main];
      board[slot.index] = createDraftTile(hero, board[slot.index]);
      const boards = side === 'p1'
        ? { p1Board: board, p1Reserve: own.reserve, p2Board: enemy.main, p2Reserve: enemy.reserve }
        : { p2Board: board, p2Reserve: own.reserve, p1Board: enemy.main, p1Reserve: enemy.reserve };
      const targets = resolveTargets(spell.spec.targets || [], { boardName: side, index: slot.index, tile: board[slot.index] }, boards)
        .filter((target) => target.board === enemySide && isAliveTile(enemy.main[target.index]));
      const hits = new Map();
      targets.forEach((target) => hits.set(target.index, (hits.get(target.index) || 0) + 1));
      let danger = 0;
      for (const [index, count] of hits) {
        const target = enemy.main[index];
        const health = Number(target.currentHealth ?? target.hero.health ?? 0);
        const armor = Number(target.currentArmor ?? target.hero.armor ?? 0);
        const rawDamage = getProfileFormulaValue(formula) + (formula.ignoreSpellPower ? 0 : Number(hero.spellPower || 0));
        const damage = formula.type === 'damage' || formula.ignoreArmor ? rawDamage : Math.max(0, rawDamage - armor);
        if (health > 0) danger = Math.max(danger, damage * count * casts / health);
      }
      if (danger >= 0.6) responses.push({ hero, slotType: 'main', slotIndex: slot.index, danger });
    }
  }
  responses.sort((a, b) => b.danger - a.danger);
  const distinct = [];
  for (const response of responses) {
    if (!distinct.some((entry) => entry.hero.id === response.hero.id)) distinct.push(response);
    if (distinct.length === DRAFT_LETHAL_RESPONSE_LIMIT) break;
  }
  return distinct;
};

const projectedPickChoices = (pool, state, player, branchOpponent) => {
  const choices = getPickChoicesForPlayer(pool, state, player);
  if (!branchOpponent) return choices.slice(0, 1);
  const selected = choices.slice(0, 2);
  const aoeHero = choices.find(({ hero }) => getHeroProfile(hero).aoe > 0);
  if (aoeHero) {
    const side = player === 'player1' ? 'p1' : 'p2';
    const aoeSlot = getSlotChoicesForHero(aoeHero.hero, state, player).find((slot) => (
      slot.slotType === 'main'
      && Number(slot.hero.spells?.[getRowKey(slot.slotIndex, side)]?.casts || 0) > 0
      && hasMultiTargetEnemySpell(getActiveSpell(slot.hero, slot.slotIndex, side))
    ));
    if (aoeSlot && !selected.some((choice) => choice.hero.id === aoeSlot.hero.id && choice.slotIndex === aoeSlot.slotIndex && choice.slotType === aoeSlot.slotType)) {
      selected.push(aoeSlot);
    }
  }
  for (const threat of getLethalResponseChoices(pool, state, player)) {
    if (!selected.some((choice) => choice.hero.id === threat.hero.id && choice.slotIndex === threat.slotIndex && choice.slotType === threat.slotType)) {
      selected.push(threat);
    }
  }
  return selected;
};

export const projectMediumDraftStates = (state, pool, actions) => {
  const future = Array.isArray(actions) ? actions : [
    { type: 'pick', player: 'player1' }, { type: 'pick', player: 'player2' },
  ];
  let scenarios = [{ state, pool, opponentBranched: false, picks: 0 }];
  for (const action of future) {
    if (scenarios.every((scenario) => scenario.picks >= 3 || (scenario.picks >= 2 && scenario.opponentBranched))) break;
    if (!['player1', 'player2'].includes(action.player)) continue;
    const next = [];
    for (const scenario of scenarios) {
      if (scenario.picks >= 3 || (scenario.picks >= 2 && scenario.opponentBranched) || !scenario.pool.length) {
        next.push(scenario);
        continue;
      }
      if (action.type === 'ban') {
        const banned = makeEasyBanDecision(scenario.pool);
        next.push({ ...scenario, pool: removeHeroFromPool(scenario.pool, banned) });
      } else if (action.type === 'pick') {
        const branch = action.player === 'player1' && !scenario.opponentBranched;
        const picks = projectedPickChoices(scenario.pool, scenario.state, action.player, branch);
        if (!picks.length) {
          next.push(scenario);
          continue;
        }
        for (const choice of picks) {
          next.push({
            state: applyDraftPick(scenario.state, action.player, choice.hero, { index: choice.slotIndex, type: choice.slotType }),
            pool: removeHeroFromPool(scenario.pool, choice.hero),
            opponentBranched: scenario.opponentBranched || branch,
            picks: scenario.picks + 1,
          });
        }
      } else {
        next.push(scenario);
      }
    }
    scenarios = next;
  }
  return scenarios.map(({ state: projected }) => projected);
};

const getBanChoicesForPlayer = (availableHeroes, state, player) => {
  if (!availableHeroes?.length || !state) return [];
  const opponent = getOpponent(player);
  const opponentChoices = getPickChoicesForPlayer(availableHeroes, state, opponent);
  const opponentBaseline = evaluateDraftStateScore(state, opponent);

  return (availableHeroes || []).map((hero) => {
    const deniedPickScore = opponentChoices
      .find(choice => choice.hero?.id === hero?.id)?.score || 0;
    const opponentBestScore = opponentChoices.find(choice => choice.hero?.id !== hero?.id)?.score ?? opponentBaseline;

    const heroProfile = getHeroProfile(hero);
    const immediateThreat = heroProfile.damage
      + heroProfile.support * 1.1
      + heroProfile.control * 1.25
      + heroProfile.aoe * 2
      + heroProfile.durability * 0.5
      + heroProfile.effectPressure * 0.85
      + heroProfile.buffValue * 0.4
      + heroProfile.cleanseCoverage * 0.6
      + heroProfile.buffStripCoverage * 0.5;

    return {
      hero,
      score: deniedPickScore - opponentBestScore * 0.35 + immediateThreat * 0.4,
    };
  }).sort((left, right) => right.score - left.score);
};

const evaluateBoardAdvantage = (p2Main, p2Reserve, p1Main, p1Reserve) => {
  let p2Score = 0;
  let p1Score = 0;

  (p2Main || []).forEach((tile, index) => {
    if (isAliveTile(tile)) {
      p2Score += evaluateHeroPoints(tile.hero, index, true, p1Main, p1Reserve, p2Main, p2Reserve, tile);
    }
  });
  (p2Reserve || []).forEach((tile, index) => {
    if (isAliveTile(tile)) {
      p2Score += evaluateHeroPoints(tile.hero, -1 - index, true, p1Main, p1Reserve, p2Main, p2Reserve, tile);
    }
  });

  (p1Main || []).forEach((tile, index) => {
    if (isAliveTile(tile)) {
      p1Score += evaluateHeroPoints(tile.hero, index, false, p2Main, p2Reserve, p1Main, p1Reserve, tile);
    }
  });
  (p1Reserve || []).forEach((tile, index) => {
    if (isAliveTile(tile)) {
      p1Score += evaluateHeroPoints(tile.hero, -1 - index, false, p2Main, p2Reserve, p1Main, p1Reserve, tile);
    }
  });

  return p2Score - p1Score;
};

const getConditionalTagForSpell = (spell) => {
  const spec = spell?.spec;
  if (!spec) return null;
  const formula = spec.formula || {};
  const post = spec.post || {};
  if (typeof formula.addTargetEffectNameCount === 'string') return formula.addTargetEffectNameCount;
  if (post.onlyApplyToWithEffect) return post.onlyApplyToWithEffect;
  if (post.removeTopEffectByName?.name) return post.removeTopEffectByName.name;
  if (post.onlyApplyIfHasDebuff) return 'enemy-debuff';
  if (post.removeTopPositiveEffect) return 'enemy-buff';
  if (post.removeTopDebuff || post.removeDebuffs) return 'ally-debuff';
  if (post.removeCorpse) return 'corpse';
  return null;
};

const evaluateSetupAndCounterplay = (p2Main, p2Reserve, p1Main, p1Reserve) => {
  let score = 0;
  const allyRoster = [...(p2Main || []), ...(p2Reserve || [])].filter(isAliveTile);
  const enemyRoster = [...(p1Main || []), ...(p1Reserve || [])].filter(isAliveTile);
  const allyProducerTags = new Set();

  allyRoster.forEach((tile) => {
    const profile = getHeroProfile(tile.hero);
    profile.producerTags.forEach(tag => allyProducerTags.add(tag));
  });

  (p2Main || []).forEach((tile, index) => {
    if (!isAliveTile(tile)) return;
    const activeSpell = getActiveSpell(tile.hero, index, 'p2');
    const activeTag = getConditionalTagForSpell(activeSpell);
    if (activeTag && allyProducerTags.has(activeTag)) {
      score += 2;
    }
  });

  (p1Main || []).forEach((tile, index) => {
    if (!isAliveTile(tile)) return;
    const activeSpell = getActiveSpell(tile.hero, index, 'p1');
    const spec = activeSpell?.spec || {};
    const post = spec.post || {};
    if (post.onlyApplyIfHasDebuff || post.onlyApplyToWithEffect || post.removeTopPositiveEffect || post.removeTopEffectByName || post.removeCorpse) {
      score -= 1.25;
    }
  });

  return score;
};

const simulateP2Move = (p2Board, p2Reserve, move) => {
  const nextMain = cloneBoard(p2Board);
  const nextReserve = cloneBoard(p2Reserve);
  const source = parseToken(move.sourceId);
  const destination = parseToken(move.destinationId);
  if (!source || !destination) return { main: nextMain, reserve: nextReserve };
  const srcBoard = source.isReserve ? nextReserve : nextMain;
  const dstBoard = destination.isReserve ? nextReserve : nextMain;
  const srcTile = srcBoard[source.idx];
  const dstTile = dstBoard[destination.idx];
  srcBoard[source.idx] = dstTile;
  dstBoard[destination.idx] = srcTile;
  return { main: nextMain, reserve: nextReserve };
};

const remapDecisionToPlayer = (decision, player) => {
  if (!decision || player !== 'player1') return decision;
  const remapToken = (token) => {
    if (typeof token !== 'string') return token;
    if (token.startsWith('p2Reserve:')) return token.replace('p2Reserve:', 'p1Reserve:');
    if (token.startsWith('p2:')) return token.replace('p2:', 'p1:');
    return token;
  };

  return {
    sourceId: remapToken(decision.sourceId),
    destinationId: remapToken(decision.destinationId),
  };
};

const getNoopDecisionForPlayer = (state, player) => {
  const main = player === 'player1' ? state.p1Main : state.p2Main;
  const reserve = player === 'player1' ? state.p1Reserve : state.p2Reserve;
  const mainPrefix = player === 'player1' ? 'p1' : 'p2';
  const reservePrefix = player === 'player1' ? 'p1Reserve' : 'p2Reserve';

  const mainIndex = (main || []).findIndex(isAliveTile);
  if (mainIndex !== -1) {
    return { sourceId: `${mainPrefix}:${mainIndex}`, destinationId: `${mainPrefix}:${mainIndex}` };
  }

  const reserveIndex = (reserve || []).findIndex(isAliveTile);
  if (reserveIndex !== -1) {
    return { sourceId: `${reservePrefix}:${reserveIndex}`, destinationId: `${reservePrefix}:${reserveIndex}` };
  }

  return { sourceId: `${mainPrefix}:0`, destinationId: `${mainPrefix}:0` };
};

const parseMovementToken = (token) => {
  if (typeof token !== 'string') return null;
  if (token.startsWith('p1Reserve:')) return { side: 'p1', reserve: true, index: Number.parseInt(token.slice('p1Reserve:'.length), 10) };
  if (token.startsWith('p2Reserve:')) return { side: 'p2', reserve: true, index: Number.parseInt(token.slice('p2Reserve:'.length), 10) };
  if (token.startsWith('p1:')) return { side: 'p1', reserve: false, index: Number.parseInt(token.slice('p1:'.length), 10) };
  if (token.startsWith('p2:')) return { side: 'p2', reserve: false, index: Number.parseInt(token.slice('p2:'.length), 10) };
  return null;
};

const getMovementBoardRef = (state, parsedToken) => {
  if (!parsedToken) return null;
  if (parsedToken.side === 'p1') return parsedToken.reserve ? state.p1Reserve : state.p1Main;
  if (parsedToken.side === 'p2') return parsedToken.reserve ? state.p2Reserve : state.p2Main;
  return null;
};

const applyMovementDecisionToState = (state, player, decision) => {
  const moverSide = player === 'player1' ? 'p1' : 'p2';
  const fallback = getNoopDecisionForPlayer(state, player);
  const resolvedDecision = decision?.sourceId && decision?.destinationId ? decision : fallback;
  const source = parseMovementToken(resolvedDecision.sourceId);
  const destination = parseMovementToken(resolvedDecision.destinationId);

  if (!source || !destination || source.side !== moverSide || destination.side !== moverSide) return state;

  const sourceBoard = getMovementBoardRef(state, source);
  const destinationBoard = getMovementBoardRef(state, destination);
  if (!sourceBoard || !destinationBoard) return state;
  if (!sourceBoard[source.index] || !destinationBoard[destination.index]) return state;

  const sourceTile = sourceBoard[source.index];
  const destinationTile = destinationBoard[destination.index];
  if (!isAliveTile(sourceTile)) return state;
  if (destination.reserve && sourceTile.hero?.isBoss) return state;

  if (source.reserve && !destination.reserve) {
    const mainBoard = moverSide === 'p1' ? state.p1Main : state.p2Main;
    const mainAliveCount = (mainBoard || []).filter(countsTowardMainLimit).length;
    const destinationHasLivingHero = countsTowardMainLimit(destinationTile);
    if (!destinationHasLivingHero && mainAliveCount >= 5) return state;
  }

  const nextState = {
    ...state,
    p1Main: cloneBoard(state.p1Main || []),
    p1Reserve: cloneBoard(state.p1Reserve || []),
    p2Main: cloneBoard(state.p2Main || []),
    p2Reserve: cloneBoard(state.p2Reserve || []),
  };
  const nextSourceBoard = getMovementBoardRef(nextState, source);
  const nextDestinationBoard = getMovementBoardRef(nextState, destination);

  const swapped = nextSourceBoard[source.index];
  nextSourceBoard[source.index] = nextDestinationBoard[destination.index];
  nextDestinationBoard[destination.index] = swapped;

  return nextState;
};

const isLegalMoveForPlayer = (state, player, sourceId, destinationId) => {
  const moverSide = player === 'player1' ? 'p1' : 'p2';
  const source = parseMovementToken(sourceId);
  const destination = parseMovementToken(destinationId);
  if (!source || !destination || source.side !== moverSide || destination.side !== moverSide) return false;

  const sourceBoard = getMovementBoardRef(state, source);
  const destinationBoard = getMovementBoardRef(state, destination);
  if (!sourceBoard || !destinationBoard) return false;
  if (!sourceBoard[source.index] || !destinationBoard[destination.index]) return false;

  const sourceTile = sourceBoard[source.index];
  const destinationTile = destinationBoard[destination.index];
  if (!isAliveTile(sourceTile)) return false;
  if (hasPreventMovement(sourceTile) || hasPreventMovement(destinationTile)) return false;
  if (destination.reserve && sourceTile.hero?.isBoss) return false;

  if (source.reserve && !destination.reserve) {
    const mainBoard = player === 'player1' ? state.p1Main : state.p2Main;
    const mainAliveCount = (mainBoard || []).filter(countsTowardMainLimit).length;
    const destinationHasLivingHero = countsTowardMainLimit(destinationTile);
    if (!destinationHasLivingHero && mainAliveCount >= 5) return false;
  }

  if (!source.reserve && destination.reserve && !isAliveTile(destinationTile)) return false;

  return true;
};

const listLegalMovesForPlayer = (state, player) => {
  const main = player === 'player1' ? state.p1Main : state.p2Main;
  const reserve = player === 'player1' ? state.p1Reserve : state.p2Reserve;
  const mainPrefix = player === 'player1' ? 'p1' : 'p2';
  const reservePrefix = player === 'player1' ? 'p1Reserve' : 'p2Reserve';
  const sources = [];

  (main || []).forEach((tile, index) => {
    if (isAliveTile(tile) && !hasPreventMovement(tile)) sources.push(`${mainPrefix}:${index}`);
  });
  (reserve || []).forEach((tile, index) => {
    if (isAliveTile(tile) && !hasPreventMovement(tile)) sources.push(`${reservePrefix}:${index}`);
  });

  const destinations = [
    ...(main || []).map((_, index) => `${mainPrefix}:${index}`),
    ...(reserve || []).map((_, index) => `${reservePrefix}:${index}`),
  ];

  const moves = [];
  sources.forEach((sourceId) => {
    destinations.forEach((destinationId) => {
      if (!isLegalMoveForPlayer(state, player, sourceId, destinationId)) return;
      moves.push({ sourceId, destinationId });
    });
  });

  if (!moves.length) moves.push(getNoopDecisionForPlayer(state, player));
  return moves;
};

const getEasyMovementDecisionForPlayer = (state, player) => {
  const movement = { movementPhase: { sequence: ['p2'], index: 0 } };
  if (player === 'player1') {
    const decision = makeEasyMovementDecision(state.p1Main, state.p1Reserve, movement, state.p2Main, state.p2Reserve);
    return remapDecisionToPlayer(decision, player);
  }
  return makeEasyMovementDecision(state.p2Main, state.p2Reserve, movement, state.p1Main, state.p1Reserve);
};

const remapEasyAIPlusP1Token = (token) => {
  if (typeof token !== 'string') return token;
  if (token.startsWith('p2Reserve:')) return token.replace('p2Reserve:', 'p1Reserve:');
  if (!token.startsWith('p2:')) return token;
  return `p1:${8 - Number.parseInt(token.slice('p2:'.length), 10)}`;
};

const getEasyAIPlusMovementDecisionForPlayer = (state, player, sequence, index) => {
  if (player === 'player2') {
    return makeEasyAIPlusMovementDecision(
      state.p2Main,
      state.p2Reserve,
      state.p1Main,
      state.p1Reserve,
      { movementPhase: { sequence, index } },
    );
  }

  const mirroredSequence = sequence.map((side) => (side === 'p1' ? 'p2' : 'p1'));
  const decision = makeEasyAIPlusMovementDecision(
    [...state.p1Main].reverse(),
    state.p1Reserve,
    [...state.p2Main].reverse(),
    state.p2Reserve,
    { movementPhase: { sequence: mirroredSequence, index } },
  );
  return {
    sourceId: remapEasyAIPlusP1Token(decision.sourceId),
    destinationId: remapEasyAIPlusP1Token(decision.destinationId),
  };
};

const simulateDraftMovementPhase = (roundState, decideMovement = getEasyAIPlusMovementDecisionForPlayer) => {
  let movementState = {
    p1Main: cloneBoard(roundState.p1Board || []),
    p1Reserve: cloneBoard(roundState.p1Reserve || []),
    p2Main: cloneBoard(roundState.p2Board || []),
    p2Reserve: cloneBoard(roundState.p2Reserve || []),
  };
  const sequence = getMovementSequence(roundState.priorityPlayer);

  sequence.forEach((side, index) => {
    const player = side === 'p1' ? 'player1' : 'player2';
    const decision = decideMovement(movementState, player, sequence, index);
    movementState = applyMovementDecisionToState(movementState, player, decision);
  });

  return {
    ...roundState,
    p1Board: movementState.p1Main,
    p1Reserve: movementState.p1Reserve,
    p2Board: movementState.p2Main,
    p2Reserve: movementState.p2Reserve,
    priorityPlayer: roundState.priorityPlayer === 'player1' ? 'player2' : 'player1',
  };
};

const buildTargetResolutionBoards = (movementState) => ({
  p1Board: movementState.p1Main || [],
  p1Reserve: movementState.p1Reserve || [],
  p2Board: movementState.p2Main || [],
  p2Reserve: movementState.p2Reserve || [],
});

const getProjectileFragilityThreats = (movementState) => {
  const boards = buildTargetResolutionBoards(movementState);
  const threats = [];

  (movementState.p2Main || []).forEach((tile, index) => {
    if (!isAliveTile(tile)) return;
    const spell = getActiveSpell(tile.hero, index, 'p2');
    const spec = spell?.spec;
    if (!spec?.targets?.length) return;

    const hasProjectileAnchor = spec.targets.some((target) => target && (target.type === 'projectile' || target.type === 'projectilePlus1'));
    if (!hasProjectileAnchor) return;

    const targets = resolveTargets(spec.targets, { boardName: 'p2', index, tile }, boards, null, {});
    if (targets.length < 2) return;

    const formulaValue = Math.max(1, getProfileFormulaValue(spec.formula || {}));
    const effectValue = (spec.effects || []).reduce((sum, effect) => sum + Math.min(3, estimateEffectValue(effect)), 0);
    threats.push({
      index,
      spell,
      currentTargets: targets.length,
      perTargetValue: Math.max(3, formulaValue + (effectValue * 0.5)),
    });
  });

  return threats;
};

const getProjectileFragilityPenalty = (threats, respondedState) => {
  if (!threats.length) return 0;
  const boards = buildTargetResolutionBoards(respondedState);
  let penalty = 0;

  threats.forEach((threat) => {
    const tile = (respondedState.p2Main || [])[threat.index];
    if (!isAliveTile(tile)) return;
    const targets = resolveTargets(threat.spell.spec.targets, { boardName: 'p2', index: threat.index, tile }, boards, null, {});
    const targetLoss = Math.max(0, threat.currentTargets - targets.length);
    if (targetLoss <= 0) return;
    penalty += targetLoss * threat.perTargetValue;
    if (threat.currentTargets >= 3 && targets.length === 0) {
      penalty += threat.perTargetValue * 1.5;
    }
  });

  return penalty;
};

const simulateBattleScoreFromMovementState = async (movementState) => {
  const state = {
    p1Board: cloneBoard(movementState.p1Main || []),
    p1Reserve: cloneBoard(movementState.p1Reserve || []),
    p2Board: cloneBoard(movementState.p2Main || []),
    p2Reserve: cloneBoard(movementState.p2Reserve || []),
    roundNumber: 1,
    priorityPlayer: 'player1',
    lastCastActionBySide: null,
    gameMode: 'classic',
  };

  try {
    const result = await executeRound(state, {
      castDelayMs: 0,
      postEffectDelayMs: 0,
      reactionDelayMs: 0,
      postCastDelayMs: 0,
      speedMultiplier: 1,
      onStep: null,
      quiet: true,
      skipAnimationDelays: true,
    });

    return evaluateBoardAdvantage(
      result.p2Board || state.p2Board,
      result.p2Reserve || state.p2Reserve,
      result.p1Board || state.p1Board,
      result.p1Reserve || state.p1Reserve,
    );
  } catch (_) {
    return evaluateBoardAdvantage(state.p2Board, state.p2Reserve, state.p1Board, state.p1Reserve);
  }
};

const isLegalMove = (sourceId, destinationId, p2Board, p2ReserveBoard) => {
  const source = parseToken(sourceId);
  const destination = parseToken(destinationId);
  if (!source || !destination) return false;

  const srcBoard = source.isReserve ? (p2ReserveBoard || []) : (p2Board || []);
  const dstBoard = destination.isReserve ? (p2ReserveBoard || []) : (p2Board || []);
  const srcTile = srcBoard[source.idx];
  const dstTile = dstBoard[destination.idx];

  if (!isAliveTile(srcTile)) return false;
  if (hasPreventMovement(srcTile) || hasPreventMovement(dstTile)) return false;
  if (destination.isReserve) {
    if (destination.idx < 0 || destination.idx >= (p2ReserveBoard || []).length) return false;
  } else if (destination.idx < 0 || destination.idx >= (p2Board || []).length) {
    return false;
  }

  if (source.isReserve && !destination.isReserve) {
    const mainAlive = (p2Board || []).filter(countsTowardMainLimit).length;
    const destinationHasHero = countsTowardMainLimit(dstTile);
    if (!destinationHasHero && mainAlive >= 5) return false;
  }

  if (!source.isReserve && destination.isReserve) {
    const destinationHasLivingHero = isAliveTile(dstTile);
    if (!destinationHasLivingHero) return false;
  }

  return true;
};

const buildMovementCandidates = (p2Board, p2ReserveBoard, p1Board, p1ReserveBoard) => {
  const moves = [];
  const baseBoardScore = evaluateBoardAdvantage(p2Board, p2ReserveBoard, p1Board, p1ReserveBoard);

  const movable = [];
  (p2Board || []).forEach((tile, index) => {
    if (isAliveTile(tile) && !hasPreventMovement(tile)) movable.push({ sourceId: `p2:${index}` });
  });
  (p2ReserveBoard || []).forEach((tile, index) => {
    if (isAliveTile(tile) && !hasPreventMovement(tile)) movable.push({ sourceId: `p2Reserve:${index}` });
  });

  const allDestinations = [
    ...(p2Board || []).map((_, index) => `p2:${index}`),
    ...(p2ReserveBoard || []).map((_, index) => `p2Reserve:${index}`),
  ];

  movable.forEach(({ sourceId }) => {
    allDestinations.forEach((destinationId) => {
      if (sourceId === destinationId) return;
      if (!isLegalMove(sourceId, destinationId, p2Board, p2ReserveBoard)) return;
      const simulated = simulateP2Move(p2Board, p2ReserveBoard, { sourceId, destinationId });
      const boardScore = evaluateBoardAdvantage(simulated.main, simulated.reserve, p1Board, p1ReserveBoard);
      const setupScore = evaluateSetupAndCounterplay(simulated.main, simulated.reserve, p1Board, p1ReserveBoard);
      const compositionScore = evaluateCompositionScore([...simulated.main, ...simulated.reserve], [...(p1Board || []), ...(p1ReserveBoard || [])]);
      const score = boardScore + setupScore + compositionScore;
      moves.push({
        sourceId,
        destinationId,
        score,
        boardScore,
        setupScore,
        compositionScore,
        delta: score - baseBoardScore,
      });
    });
  });

  const noopMove = getNoopMove(p2Board, p2ReserveBoard);
  moves.push({
    sourceId: noopMove.sourceId,
    destinationId: noopMove.destinationId,
    score: baseBoardScore,
    boardScore: baseBoardScore,
    setupScore: evaluateSetupAndCounterplay(p2Board, p2ReserveBoard, p1Board, p1ReserveBoard),
    compositionScore: evaluateCompositionScore([...(p2Board || []), ...(p2ReserveBoard || [])], [...(p1Board || []), ...(p1ReserveBoard || [])]),
    delta: 0,
  });

  return moves.sort((left, right) => right.score - left.score);
};

const simulateCandidateRound = async (candidate, p2Board, p2ReserveBoard, p1Board, p1ReserveBoard, movement = null) => {
  const moved = simulateP2Move(p2Board, p2ReserveBoard, candidate);
  let movementState = {
    p1Main: cloneBoard(p1Board),
    p1Reserve: cloneBoard(p1ReserveBoard),
    p2Main: moved.main,
    p2Reserve: moved.reserve,
  };

  const phase = movement?.movementPhase;
  if (!phase?.sequence?.length || Number(phase.index || 0) >= phase.sequence.length - 1) {
    return simulateBattleScoreFromMovementState(movementState);
  }

  const finalIndex = phase.sequence.length - 1;
  for (let nextIndex = Number(phase.index || 0) + 1; nextIndex < finalIndex; nextIndex += 1) {
    const mover = phase.sequence[nextIndex];
    const player = mover === 'p1' ? 'player1' : mover === 'p2' ? 'player2' : null;
    if (!player) continue;
    const decision = getEasyMovementDecisionForPlayer(movementState, player);
    movementState = applyMovementDecisionToState(movementState, player, decision);
  }

  const finalMover = phase.sequence[finalIndex];
  const finalPlayer = finalMover === 'p1' ? 'player1' : finalMover === 'p2' ? 'player2' : null;
  if (!finalPlayer) return simulateBattleScoreFromMovementState(movementState);

  if (finalPlayer === 'player1') {
    const legalResponses = listLegalMovesForPlayer(movementState, finalPlayer);
    const fragilityThreats = getProjectileFragilityThreats(movementState);
    let worstScore = Infinity;
    for (const response of legalResponses) {
      const respondedState = applyMovementDecisionToState(movementState, finalPlayer, response);
      const score = await simulateBattleScoreFromMovementState(respondedState);
      const fragilityPenalty = getProjectileFragilityPenalty(fragilityThreats, respondedState);
      const adjustedScore = score - fragilityPenalty;
      if (adjustedScore < worstScore) worstScore = adjustedScore;
    }
    return Number.isFinite(worstScore) ? worstScore : candidate.score;
  }

  const finalDecision = getEasyMovementDecisionForPlayer(movementState, finalPlayer);
  const finalState = applyMovementDecisionToState(movementState, finalPlayer, finalDecision);
  return simulateBattleScoreFromMovementState(finalState);
};

const pickBestHeroChoice = (choices) => {
  if (!choices.length) return null;
  const bestScore = Math.max(...choices.map(choice => choice.score));
  const top = choices.filter(choice => choice.score === bestScore);
  return top[Math.floor(Math.random() * top.length)];
};

export const buildMediumBanCandidates = (availableHeroes, draftState) => {
  const banCandidates = [];
  for (const choice of getEasyAIPlusProjectedChoices(availableHeroes, draftState, 'player1')) {
    if (banCandidates.some((hero) => hero.id === choice.hero.id)) continue;
    banCandidates.push(choice.hero);
    if (banCandidates.length === DRAFT_TOP_PICK_CANDIDATES) break;
  }
  for (const hero of availableHeroes || []) {
    if (banCandidates.some((candidate) => candidate.id === hero.id)) continue;
    if (heroHasRemovalSpell(hero, 'debuff') || heroHasRemovalSpell(hero, 'buff')) {
      banCandidates.push(hero);
    }
  }
  return banCandidates;
};

export const makeBanDecision = async (availableHeroes, boardState = null, options = {}) => {
  if (!availableHeroes?.length) return null;
  const draftState = boardState ? cloneDraftState(boardState) : createEmptyDraftState();
  const banCandidates = buildMediumBanCandidates(availableHeroes, draftState);
  if (!banCandidates.length) return makeEasyBanDecision(availableHeroes);

  const candidateIds = new Set(banCandidates.map((hero) => hero.id));
  const rootChoices = getBanChoicesForPlayer(availableHeroes, draftState, 'player2')
    .filter((choice) => candidateIds.has(choice.hero.id));
  const beam = buildMediumDraftBeam(
    draftState,
    availableHeroes,
    { type: 'ban', player: 'player2' },
    rootChoices,
    options.draftActions,
  );
  const scores = await scoreMediumDraftBeam(beam);
  let bestBan = null;
  let bestScore = -Infinity;
  rootChoices.forEach((choice) => {
    const score = scores.get(choice.hero.id);
    if (!Number.isFinite(score)) return;
    if (score > bestScore) {
      bestScore = score;
      bestBan = choice.hero;
    }
  });
  return bestBan || makeEasyBanDecision(availableHeroes);
};

const makeLegacyPickDecision = async (availableHeroes, boardState) => {
  if (!availableHeroes?.length || !boardState) return null;

  const draftState = cloneDraftState(boardState);
  const useExtendedLookahead = shouldUseExtendedDraftLookahead(draftState);
  const myChoices = getPickChoicesForPlayer(availableHeroes, draftState, 'player2');
  if (!myChoices.length) return null;

  let best = null;
  let bestScore = -Infinity;

  const topChoices = myChoices.slice(0, DRAFT_TOP_PICK_CANDIDATES)
    .flatMap((choice) => getSlotChoicesForHero(choice.hero, draftState, 'player2').slice(0, DRAFT_TOP_SLOT_VARIANTS_PER_HERO));

  for (const choice of topChoices) {
    const pickedState = applyDraftPick(draftState, 'player2', choice.hero, { index: choice.slotIndex, type: choice.slotType });
    const remainingPool = removeHeroFromPool(availableHeroes, choice.hero);
    const pickedStaticScore = evaluateDraftStateScore(pickedState, 'player2');
    const pickedSimulatedScore = await simulateDraftRoundScore(pickedState, 'player2');
    const opponentChoices = getPickChoicesForPlayer(remainingPool, pickedState, 'player1').slice(0, DRAFT_TOP_RESPONSE_CANDIDATES);

    let worstResponseScore = pickedStaticScore + ((pickedSimulatedScore ?? pickedStaticScore) * DRAFT_SIMULATION_WEIGHT);
    if (opponentChoices.length) {
      worstResponseScore = Infinity;
      for (const response of opponentChoices) {
        const responseState = applyDraftPick(pickedState, 'player1', response.hero, { index: response.slotIndex, type: response.slotType });
        let finalScore = await scoreDraftStateWithSimulation(responseState, 'player2');
        if (useExtendedLookahead) {
          const followupPool = removeHeroFromPool(remainingPool, response.hero);
          const followupScore = await getBestFollowupScore(followupPool, responseState, 'player2');
          if (followupScore !== null) {
            finalScore = (finalScore * 0.35) + (followupScore * 0.65);
          }
        }
        if (finalScore < worstResponseScore) worstResponseScore = finalScore;
      }
    }

    const totalScore = worstResponseScore + pickedStaticScore * 0.15 + choice.score * 0.05;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = choice;
    }
  }

  return best || pickBestHeroChoice(myChoices);
};

const createDraftRandom = (seed) => {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
};

export const simulateSeededDraft = async (state, seed, priorityPlayer, {
  executeBattle = executeRound,
  decideMovement = getEasyAIPlusMovementDecisionForPlayer,
} = {}) => {
  const previousRandom = Math.random;
  Math.random = createDraftRandom(seed);
  try {
    let current = { ...buildDraftRoundState(state), priorityPlayer };
    for (let round = 0; round < DRAFT_SIMULATION_ROUNDS; round += 1) {
      current = simulateDraftMovementPhase(current, decideMovement);
      const result = await executeBattle(current, {
        castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0,
        postCastDelayMs: 0, speedMultiplier: 1, onStep: null, quiet: true, skipAnimationDelays: true,
      });
      current = {
        p1Board: result.p1Board, p1Reserve: result.p1Reserve,
        p2Board: result.p2Board, p2Reserve: result.p2Reserve,
        roundNumber: current.roundNumber + 1,
        priorityPlayer: result.priorityPlayer,
        lastCastActionBySide: result.lastCastActionBySide,
        gameMode: current.gameMode,
      };
      if (result.winner === 'player2') return 2;
      if (result.winner === 'player1') return -2;
      if (result.winner === 'draw') return 0;
    }
    const ecv = evaluateMediumEcv({
      p1Main: current.p1Board,
      p1Reserve: current.p1Reserve,
      p2Main: current.p2Board,
      p2Reserve: current.p2Reserve,
    });
    return ecv / (1 + Math.abs(ecv));
  } finally {
    Math.random = previousRandom;
  }
};

export const getMediumDraftBranchWorkerRanges = (branchCount) => {
  const ranges = [];
  for (let start = 0; start < branchCount; start += DRAFT_BRANCHES_PER_WORKER) {
    ranges.push({
      start,
      count: Math.min(DRAFT_BRANCHES_PER_WORKER, branchCount - start),
    });
  }
  return ranges;
};

export const getMediumDraftWorkerCount = (jobCount, hardwareConcurrency = globalThis.navigator?.hardwareConcurrency) => {
  const availableWorkers = Number.isInteger(hardwareConcurrency) && hardwareConcurrency > 0
    ? hardwareConcurrency
    : MAX_DRAFT_WORKERS;
  return Math.min(jobCount, MAX_DRAFT_WORKERS, availableWorkers);
};

const scoreCompletedDraft = async (state, availableHeroes, actions, simulateTrial = simulateSeededDraft, {
  branchStart = 0,
  branchCount = Infinity,
} = {}) => {
  let worstScore = Infinity;
  const completedDrafts = completeMediumDraftBranches(state, availableHeroes, actions);
  const selectedBranches = completedDrafts.slice(branchStart, branchStart + branchCount);
  if (!selectedBranches.length) throw new Error('Medium draft worker received no response branches to score');
  for (const completed of selectedBranches) {
    const battleScore = await simulateTrial(completed.state, DRAFT_TRIAL_SEED, 'player1');
    worstScore = Math.min(worstScore, battleScore);
  }
  return worstScore;
};

export const scoreMediumDraftStates = async (states, {
  simulateTrial = simulateSeededDraft,
} = {}) => {
  const scores = [];
  for (const state of states) {
    const score = await simulateTrial(state, DRAFT_TRIAL_SEED, 'player1');
    if (!Number.isFinite(score)) throw new Error('Medium draft simulation produced an invalid score');
    scores.push(score);
  }
  return scores;
};

// Called only inside an isolated worker: the battle engine uses Math.random.
export const scoreMediumDraftGroups = async (state, availableHeroes, groups, actions, {
  simulateTrial = simulateSeededDraft,
  branchStart = 0,
  branchCount = Infinity,
} = {}) => {
  const result = [];
  for (const group of groups) {
    const scores = [];
    for (const choice of group) {
      const picked = applyDraftPick(state, 'player2', choice.hero, { index: choice.slotIndex, type: choice.slotType });
      const pool = removeHeroFromPool(availableHeroes, choice.hero);
      const score = await scoreCompletedDraft(picked, pool, actions, simulateTrial, { branchStart, branchCount });
      if (!Number.isFinite(score)) throw new Error('Medium draft simulation produced an invalid score');
      scores.push(score);
    }
    result.push(scores);
  }
  return result;
};

export const scoreMediumBanCandidate = async (state, availableHeroes, hero, actions, {
  branchStart = 0,
  branchCount = Infinity,
} = {}) => {
  const score = await scoreCompletedDraft(
    state,
    removeHeroFromPool(availableHeroes, hero),
    actions,
    simulateSeededDraft,
    { branchStart, branchCount },
  );
  if (!Number.isFinite(score)) throw new Error('Medium ban simulation produced an invalid score');
  return score;
};

const runDraftWorkerJobs = async (jobs) => {
  if (!jobs.length) return [];
  let NodeWorker = null;
  if (typeof Worker === 'undefined') {
    const moduleName = 'node:worker_threads';
    ({ Worker: NodeWorker } = await import(/* @vite-ignore */ moduleName));
  }
  const workers = [];
  try {
    return await new Promise((resolve, reject) => {
      const results = [];
      let nextJobIndex = 0;
      let completedJobs = 0;
      let failed = false;
      const fail = (error) => {
        if (failed) return;
        failed = true;
        reject(error);
      };
      const runNextJob = (worker) => {
        if (nextJobIndex >= jobs.length) return;
        worker.postMessage({ ...jobs[nextJobIndex], resultIndex: nextJobIndex });
        nextJobIndex += 1;
      };
      const handleMessage = (worker, data) => {
        if (data.error) {
          fail(new Error(data.error));
          return;
        }
        results[data.resultIndex] = data;
        completedJobs += 1;
        if (completedJobs === jobs.length) {
          resolve(results);
          return;
        }
        runNextJob(worker);
      };
      const workerCount = getMediumDraftWorkerCount(jobs.length);
      for (let index = 0; index < workerCount; index += 1) {
      const worker = NodeWorker
        ? new NodeWorker(new URL('./mediumDraftWorker.js', import.meta.url), { type: 'module', execArgv: [] })
        : new Worker(new URL('./mediumDraftWorker.js', import.meta.url), { type: 'module' });
      workers.push(worker);
      if (NodeWorker) {
        worker.on('message', (data) => handleMessage(worker, data));
        worker.on('error', fail);
        worker.on('exit', (code) => {
          if (!failed && completedJobs !== jobs.length) {
            fail(new Error(`Medium draft worker exited before returning a result (code ${code})`));
          }
        });
      } else {
        worker.onmessage = ({ data }) => handleMessage(worker, data);
        worker.onerror = (event) => fail(new Error(`Medium draft worker failed: ${event.message}`));
        worker.onmessageerror = () => fail(new Error('Medium draft worker returned an unreadable message'));
      }
        runNextJob(worker);
      }
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};

const runDraftWorkers = async (state, availableHeroes, groups, actions) => {
  const jobs = groups.flatMap((group, groupIndex) => group.flatMap((choice, choiceIndex) => {
    const picked = applyDraftPick(state, 'player2', choice.hero, {
      index: choice.slotIndex,
      type: choice.slotType,
    });
    const pool = removeHeroFromPool(availableHeroes, choice.hero);
    const branchCount = completeMediumDraftBranches(picked, pool, actions).length;
    return getMediumDraftBranchWorkerRanges(branchCount).map((range) => ({
      operation: 'pick',
      state,
      availableHeroes,
      groups: [[choice]],
      actions,
      branchStart: range.start,
      branchCount: range.count,
      groupIndex,
      choiceIndex,
    }));
  }));
  const results = await runDraftWorkerJobs(jobs);
  const scores = groups.map((group) => group.map(() => null));
  results.forEach((result, index) => {
    const { groupIndex, choiceIndex } = jobs[index];
    const score = result.scores[0][0];
    if (!Number.isFinite(score)) throw new Error('Medium draft worker returned an invalid score');
    scores[groupIndex][choiceIndex] = Math.min(scores[groupIndex][choiceIndex] ?? Infinity, score);
  });
  return scores;
};

const runBanWorkers = async (state, availableHeroes, banCandidates, actions) => {
  const jobs = banCandidates.flatMap((hero, candidateIndex) => {
    const branchCount = completeMediumDraftBranches(
      state,
      removeHeroFromPool(availableHeroes, hero),
      actions,
    ).length;
    return getMediumDraftBranchWorkerRanges(branchCount).map((range) => ({
      operation: 'ban',
      state,
      availableHeroes,
      hero,
      actions,
      branchStart: range.start,
      branchCount: range.count,
      candidateIndex,
    }));
  });
  const results = await runDraftWorkerJobs(jobs);
  const scores = banCandidates.map(() => null);
  results.forEach((result, index) => {
    const score = result.score;
    if (!Number.isFinite(score)) throw new Error('Medium ban worker returned an invalid score');
    const { candidateIndex } = jobs[index];
    scores[candidateIndex] = Math.min(scores[candidateIndex] ?? Infinity, score);
  });
  return scores;
};

export const runDraftStateWorkers = async (states) => {
  const jobs = getMediumDraftBranchWorkerRanges(states.length).map((range) => ({
    operation: 'states',
    states: states.slice(range.start, range.start + range.count),
    start: range.start,
  }));
  const results = await runDraftWorkerJobs(jobs);
  const scores = [];
  results.forEach((result, index) => {
    const { start } = jobs[index];
    result.scores.forEach((score, offset) => {
      if (!Number.isFinite(score)) throw new Error('Medium draft worker returned an invalid score');
      scores[start + offset] = score;
    });
  });
  return scores;
};

export const scoreMediumDraftBeam = async (beam, { scoreStates = runDraftStateWorkers } = {}) => {
  const scores = await scoreStates(beam.map((scenario) => scenario.state));
  const rootScores = new Map();
  beam.forEach((scenario, index) => {
    if (!Number.isFinite(scores[index])) throw new Error('Medium draft simulation produced an invalid score');
    scenario.rootKeys.forEach((rootKey) => {
      rootScores.set(rootKey, Math.min(rootScores.get(rootKey) ?? Infinity, scores[index]));
    });
  });
  return rootScores;
};

export const makePickDecision = async (availableHeroes, boardState, options = {}) => {
  if (!availableHeroes?.length || !boardState) return null;
  if (options.gameMode === 'ffa3') return makeLegacyPickDecision(availableHeroes, boardState);
  const state = cloneDraftState(boardState);
  const groups = buildMediumDraftCandidates(availableHeroes, state);
  if (!groups.length) return null;
  const choices = groups.flat();
  const beam = buildMediumDraftBeam(
    state,
    availableHeroes,
    { type: 'pick', player: 'player2' },
    choices,
    options.draftActions,
  );
  const rootChoices = new Map(choices.map((choice) => [getDraftChoiceKey(choice), choice]));
  const repairedBeam = repairMediumDraftBeamRootPlacements(beam, rootChoices);
  logDraftBranchDiagnostics(repairedBeam, choices);
  const scores = await scoreMediumDraftBeam(repairedBeam);
  const scoredChoices = new Map(repairedBeam
    .filter((scenario) => scenario.rootChoice)
    .map((scenario) => [getDraftChoiceKey(scenario.rootChoice), scenario.rootChoice]));
  let best = null;
  let bestScore = -Infinity;
  scoredChoices.forEach((choice, key) => {
    const score = scores.get(key);
    if (!Number.isFinite(score)) return;
    if (score > bestScore) {
      bestScore = score;
      best = choice;
    }
  });
  return best;
};

const makeLegacyMovementDecision = async (p2Board, p2ReserveBoard, movement, p1Board = [], p1ReserveBoard = []) => {
  if (!movement?.movementPhase) return getNoopMove(p2Board, p2ReserveBoard);
  const phase = movement.movementPhase;
  if (phase.sequence?.[phase.index] !== 'p2') return getNoopMove(p2Board, p2ReserveBoard);
  const finalMover = phase.sequence?.[phase.sequence.length - 1] || null;
  const opponentHasLastMove = finalMover === 'p1' && Number(phase.index || 0) < Number(phase.sequence.length || 0) - 1;

  const candidates = buildMovementCandidates(p2Board, p2ReserveBoard, p1Board, p1ReserveBoard);
  if (!candidates.length) {
    return makeEasyMovementDecision(p2Board, p2ReserveBoard, movement, p1Board, p1ReserveBoard);
  }

  const topCandidates = candidates.slice(0, TOP_MOVEMENT_CANDIDATES);
  let best = null;
  let bestScore = -Infinity;

  for (const candidate of topCandidates) {
    const tacticalScore = await simulateCandidateRound(candidate, p2Board, p2ReserveBoard, p1Board, p1ReserveBoard, movement);
    const totalScore = tacticalScore + candidate.setupScore * 0.8 + candidate.compositionScore * 0.4;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = candidate;
    }
  }

  if (best && best.sourceId === best.destinationId) {
    return { sourceId: best.sourceId, destinationId: best.destinationId };
  }

  if (!best || best.delta <= 0) {
    if (opponentHasLastMove) {
      return getNoopMove(p2Board, p2ReserveBoard);
    }
    return makeEasyMovementDecision(p2Board, p2ReserveBoard, movement, p1Board, p1ReserveBoard);
  }

  return { sourceId: best.sourceId, destinationId: best.destinationId };
};

export const makeMovementDecision = async (p2Board, p2ReserveBoard, movement, p1Board = [], p1ReserveBoard = [], context = {}) => {
  const phase = movement?.movementPhase;
  if (!phase || !['p2', 'player2'].includes(phase.sequence?.[phase.index])) {
    return getNoopMove(p2Board, p2ReserveBoard);
  }
  if (context.gameMode === 'ffa3') {
    return makeLegacyMovementDecision(p2Board, p2ReserveBoard, movement, p1Board, p1ReserveBoard);
  }
  const normalizedPhase = {
    sequence: phase.sequence.map((side) => side === 'player1' ? 'p1' : side === 'player2' ? 'p2' : side),
    index: Number(phase.index),
  };
  const state = {
    p1Main: p1Board,
    p1Reserve: p1ReserveBoard,
    p2Main: p2Board,
    p2Reserve: p2ReserveBoard,
    priorityPlayer: context.priorityPlayer === 'p2' || context.priorityPlayer === 'player2'
      ? 'player2' : context.priorityPlayer === 'p1' || context.priorityPlayer === 'player1'
        ? 'player1' : normalizedPhase.sequence[0] === 'p2' ? 'player2' : 'player1',
    roundNumber: Math.max(1, Number(context.roundNumber ?? 1)),
    lastCastActionBySide: context.lastCastActionBySide || null,
    gameMode: context.gameMode || 'classic',
  };
  const lockedHeroIds = context.lockedHeroIds || [];
  const groups = selectMediumMovementCandidates(state, normalizedPhase, lockedHeroIds);
  if (!groups.length) return getNoopMove(p2Board, p2ReserveBoard);

  let scores;
  if (typeof Worker === 'undefined') {
    scores = [];
    for (const candidates of groups) {
      const groupScores = [];
      for (const candidate of candidates) {
        groupScores.push(await simulateMediumMovement(state, normalizedPhase, candidate, lockedHeroIds));
      }
      scores.push(groupScores);
    }
  } else {
    const workers = [];
    try {
      scores = await Promise.all(groups.map((candidates) => new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./mediumMovementWorker.js', import.meta.url), { type: 'module' });
        workers.push(worker);
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.scores);
        worker.onerror = (event) => reject(new Error(`Medium movement worker failed: ${event.message}`));
        worker.onmessageerror = () => reject(new Error('Medium movement worker returned an unreadable message'));
        worker.postMessage({ state, phase: normalizedPhase, candidates, lockedHeroIds });
      })));
    } finally {
      workers.forEach((worker) => worker.terminate());
    }
  }
  let best = null;
  let bestScore = -Infinity;
  const simulatedScores = [];
  groups.forEach((candidates, groupIndex) => candidates.forEach((candidate, candidateIndex) => {
    const score = scores[groupIndex][candidateIndex];
    if (!Number.isFinite(score)) throw new Error('Medium movement simulation produced an invalid ECV');
    simulatedScores.push(score);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }));
  logMovementDiagnostics(state, normalizedPhase, groups, scores);
  const scoreRange = Math.max(...simulatedScores) - Math.min(...simulatedScores);
  const opponentHasLastMove = normalizedPhase.sequence[normalizedPhase.sequence.length - 1] === 'p1'
    && normalizedPhase.index < normalizedPhase.sequence.length - 1;
  if (scoreRange <= SIMULATION_SCORE_FALLBACK_RANGE && !opponentHasLastMove) {
    return makeEasyAIPlusMovementDecision(
      p2Board,
      p2ReserveBoard,
      p1Board,
      p1ReserveBoard,
      { movementPhase: normalizedPhase },
    );
  }
  return { sourceId: best.sourceId, destinationId: best.destinationId };
};

export const getThinkingDelay = () => {
  const span = MEDIUM_THINK_MAX_MS - MEDIUM_THINK_MIN_MS;
  return MEDIUM_THINK_MIN_MS + Math.floor(Math.random() * (span + 1));
};

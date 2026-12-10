import { getEffectByName } from '../effects.js';
import {
  EFFECT_EVALUATION_OVERRIDE_DIAGNOSTICS,
  EFFECT_EVALUATION_OVERRIDES,
} from './effectEvaluationOverrides.js';
import { resolveTargets } from '../targeting.js';

const EFFECT_VALUE_HORIZON = 6;
const normalizeEffectKey = (value) => String(value || '').replace(/[^a-z0-9]/gi, '').toLowerCase();

const getEffectEquation = (effect) => {
  const key = normalizeEffectKey(effect?.name);
  return EFFECT_EVALUATION_OVERRIDE_DIAGNOSTICS.find((entry) => (
    normalizeEffectKey(entry.effect_key) === key
  ))?.normalized || null;
};

const evaluateEffectEquation = (effect, options) => {
  if (options.useEquations !== true) return null;
  const equation = getEffectEquation(effect);
  if (!equation) return null;

  const expectedTurns = Number(options.targetExpectedTurns);
  const targetTurns = Number.isFinite(expectedTurns) ? Math.max(0, expectedTurns) : null;
  const casterTurns = Number(options.casterExpectedTurns);
  const targetArmor = Number(options.targetArmor);
  const targetHealth = Number(options.targetHealth);
  const currentEcv = Number(options.targetCurrentEcv);
  const afterBuffEcv = Number(options.targetEcvAfterBuff);
  const afterDebuffEcv = Number(options.targetEcvAfterDebuff);
  const tileBefore = Number(options.targetTileValueBefore);
  const tileAfterBuff = Number(options.targetTileValueAfterBuff);
  const tileAfterDebuff = Number(options.targetTileValueAfterDebuff);

  if (equation.includes('Target_ECV_After_Buff')) {
    if (![currentEcv, afterBuffEcv, tileBefore, tileAfterBuff, targetTurns].every(Number.isFinite)) return null;
    const value = (afterBuffEcv - currentEcv) + ((tileAfterBuff - tileBefore) * targetTurns * 0.5);
    return equation.includes(')) - 2') ? value - 2 : value;
  }
  if (equation.includes('Target_ECV_After_Debuff')) {
    if (![currentEcv, afterDebuffEcv, tileBefore, tileAfterDebuff, targetTurns].every(Number.isFinite)) return null;
    return (currentEcv - afterDebuffEcv) + ((tileBefore - tileAfterDebuff) * targetTurns * 0.5);
  }
  if (equation === 'Targets_Health') return Number.isFinite(targetHealth) ? targetHealth : null;
  if (equation === 'Target_expected_turns_alive*Target_Armor') {
    return Number.isFinite(targetTurns) && Number.isFinite(targetArmor) ? targetTurns * targetArmor : null;
  }

  const normalized = equation
    .replace(/Target_ex(?:ected|epcted)_turns_alive/g, 'Target_expected_turns_alive')
    .replace(/Total_Target_expected_turns_alive/g, 'Target_expected_turns_alive')
    .replace(/Target_exepcted_turns_alive/g, 'Target_expected_turns_alive');
  if (normalized === 'Target_expected_turns_alive*1' && Number.isFinite(targetTurns)) return targetTurns;
  if (normalized === 'Caster_expected_turns_alive*1' && Number.isFinite(casterTurns)) return casterTurns;
  const multiplier = normalized.match(/^Target_expected_turns_alive\*([0-9.]+)$/);
  if (multiplier && Number.isFinite(targetTurns)) return targetTurns * Number(multiplier[1]);
  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric : null;
};

export const getEffectTurns = (duration) => {
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    return Math.max(1, Math.min(EFFECT_VALUE_HORIZON, Number(duration)));
  }
  return EFFECT_VALUE_HORIZON;
};

export const evaluateEffectValue = (effect, options = {}) => {
  const resolved = typeof effect === 'string' ? getEffectByName(effect) : effect;
  if (!resolved) return 0;

  if (resolved.name === 'Death Pact' && Number.isFinite(Number(options.targetHealth))) {
    return Math.max(0, Number(options.targetHealth));
  }

  if (options.useOverrides !== false) {
    const override = EFFECT_EVALUATION_OVERRIDES[resolved.name];
    if (typeof override === 'number' && Number.isFinite(override)) {
      return override;
    }
  }

  const equationValue = evaluateEffectEquation(resolved, options);
  if (equationValue !== null) return equationValue;

  const turns = Number.isFinite(options.targetTurns)
    ? Math.min(getEffectTurns(resolved.duration), Math.max(0, options.targetTurns))
    : getEffectTurns(resolved.duration);
  let score = 0;

  if (resolved.name === 'Disease') {
    const damage = Math.max(0, Number(resolved.spellSpec?.formula?.value || 0));
    const healths = Array.isArray(options.targetHealths)
      ? options.targetHealths
      : Array(Math.max(0, Number(resolved.spellSpec?.targets?.[0]?.max || 2))).fill(Infinity);
    return healths.reduce((sum, health) => sum + Math.min(Math.max(0, Number(health)), damage * turns), 0);
  }

  if (resolved.pulse?.type === 'damage') {
    if (resolved.pulse.derivedFrom === 'roundNumber') {
      score += (turns * (turns + 1)) / 2;
    } else if (resolved.pulse.derivedFrom === 'armor') {
      const targetArmor = Number(options.targetArmor);
      score += (Number.isFinite(targetArmor) ? Math.max(0, targetArmor) : 4) * turns;
    } else {
      score += Number(resolved.pulse.value || 0) * turns;
    }
  }
  if (resolved.pulse?.type === 'heal') {
    score += Number(resolved.pulse.value || 0) * turns * 0.85;
  }
  if (resolved.modifiers && typeof resolved.modifiers === 'object') {
    const modifierMagnitude = Object.values(resolved.modifiers)
      .reduce((sum, value) => sum + Math.abs(Number(value) || 0), 0);
    score += modifierMagnitude * turns * (resolved.kind === 'debuff' ? 1.15 : 0.8);
  }
  if (resolved.onTargeted?.value) score += Math.abs(Number(resolved.onTargeted.value || 0)) * 1.15;
  if (resolved.onDamaged?.value) score += Math.abs(Number(resolved.onDamaged.value || 0)) * 1.15;
  if (resolved.onDeath?.value) score += Math.abs(Number(resolved.onDeath.value || 0)) * 0.75;
  if (resolved.healApplierOnPulse?.amount) score += Number(resolved.healApplierOnPulse.amount || 0) * turns * 0.65;
  if (resolved.spreadEffectToAdjacentOnPulse?.effect) score += turns * 1.6;
  if (resolved.preventSingleTarget) score += 5;
  if (resolved.taunt) score += 4;
  if (resolved.blocksProjectileAndColumn) score += 4;
  if (resolved.redirectSingleTargetToEffectApplier) score += 4;
  if (resolved.forceMultiTargetToSelf) score += 4;
  if (resolved.forceSingleTargetLowestArmor) score += 2.5;

  if (score === 0 && !(resolved.pulse?.type === 'damage'
    && resolved.pulse.derivedFrom === 'armor' && Number.isFinite(Number(options.targetArmor)))) {
    if (resolved.kind === 'debuff') score = 1.5;
    else if (resolved.kind === 'buff') score = 1;
  }

  return Math.max(0, score);
};

export const evaluateDiseaseOnBoard = (effect, ownerRef, boards) => {
  if (!effect || !ownerRef?.tile?.hero || ownerRef.tile._dead) return 0;
  const targets = resolveTargets(
    effect.spellSpec?.targets || [],
    { boardName: ownerRef.board, index: ownerRef.index, tile: ownerRef.tile },
    boards,
    null,
    { isEffectDriven: true },
  );
  const targetHealths = targets.map(token => {
    const tile = boards[`${token.board}Board`]?.[token.index];
    return Math.max(0, Number(tile?.currentHealth ?? tile?.hero?.currentHealth ?? tile?.hero?.health ?? 0));
  });
  return evaluateEffectValue(effect, { useOverrides: false, targetHealths });
};

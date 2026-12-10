import { extractMediumAI2PositionFeatures, getMediumAI2FeatureKeys, getMediumAI2RosterEcv } from './mediumAI2Features.js';
import { indexToRow } from '../targeting.js';

const TEAMMATES_PER_HERO = 6;
const FUTURE_POOL_WEIGHT = 0.25;
const rosterIds = (roster) => [...new Set((roster || []).flatMap((entry) => {
  const match = /^(.+)@[mr]\d+$/.exec(entry);
  return match ? [match[1]] : [];
}))];

const getStartingSlot = (choice) => choice.slotType === 'reserve'
  ? `reserve:${choice.slotIndex}`
  : `main:${choice.slotIndex}`;

const mean = (values) => values.reduce((total, value) => total + value, 0) / values.length;
const weightedMean = (values, priorMean, priorWeight) => (
  (values.reduce((total, value) => total + value, 0) + priorMean * priorWeight) / (values.length + priorWeight)
);
const getRowKey = (startingSlot, side = 'player2') => startingSlot.startsWith('main:')
  ? `main-row:${indexToRow(Number(startingSlot.slice('main:'.length)), side === 'player1' ? 'p1' : 'p2')}`
  : 'reserve';
const getSlotKey = (heroId, startingSlot, side = 'player2') => `${heroId}|${side}|${startingSlot}`;
const getHeroRowKey = (heroId, startingSlot, side = 'player2') => `${heroId}|${getRowKey(startingSlot, side)}`;
const getHeroFeatureKey = (heroId, featureKey) => `${heroId}|${featureKey}`;
const isAreaTargetFeature = (name) => /^openingAoe(?:Enemy|Ally)Targets:/.test(name);
const categoricalFeatureKeys = (features) => getMediumAI2FeatureKeys(
  Object.fromEntries(Object.entries(features).filter(([name]) => !isAreaTargetFeature(name))),
);
const getFeatureAdjustments = (heroId, features, featureScores, areaTargetScores) => {
  const categorical = categoricalFeatureKeys(features).flatMap((key) => {
    const feature = featureScores?.get(getHeroFeatureKey(heroId, key));
    return feature ? [{ key, ...feature }] : [];
  });
  const area = Object.entries(features).flatMap(([name, count]) => {
    if (!isAreaTargetFeature(name) || !Number.isFinite(count)) return [];
    const trend = areaTargetScores?.get(getHeroFeatureKey(heroId, name));
    return trend ? [{
      key: `${name}:${count}`,
      samples: trend.samples,
      adjustment: (count - trend.meanTargets) * trend.slope,
    }] : [];
  });
  return [...categorical, ...area];
};

export const buildMediumAI2StartingValueModel = (records, {
  globalPriorWeight = 40,
  heroPriorWeight = 20,
  rowPriorWeight = 12,
  slotPriorWeight = 8,
  featurePriorWeight = 30,
  maxFeatureAdjustment = 4,
  ecvPriorWeight = 30,
  maxEcvAdjustment = 8,
  matchupPriorWeight = 40,
  maxMatchupAdjustment = 3,
  maxRosterAdjustment = 8,
} = {}) => {
  const byHeroAndSlot = new Map();
  const byHeroAndRow = new Map();
  const byHero = new Map();
  const featureResiduals = new Map();
  const areaObservations = new Map();
  const validRecords = (records || []).filter((record) => (
    record?.heroId && record?.startingSlot && Number.isFinite(Number(record.totalWorth))
  ));
  const globalMean = validRecords.length ? mean(validRecords.map((record) => Number(record.totalWorth))) : 0;
  validRecords.forEach((record) => {
    const value = Number(record.totalWorth);
    const slotKey = getSlotKey(record.heroId, record.startingSlot, record.side);
    const rowKey = getHeroRowKey(record.heroId, record.startingSlot, record.side);
    byHeroAndSlot.set(slotKey, [...(byHeroAndSlot.get(slotKey) || []), value]);
    byHeroAndRow.set(rowKey, [...(byHeroAndRow.get(rowKey) || []), value]);
    byHero.set(record.heroId, [...(byHero.get(record.heroId) || []), value]);
  });

  const heroScores = new Map([...byHero].map(([key, values]) => [key, {
    samples: values.length,
    meanWorth: weightedMean(values, globalMean, globalPriorWeight),
  }]));
  const rowScores = new Map([...byHeroAndRow].map(([key, values]) => {
    const heroId = key.slice(0, key.indexOf('|'));
    const heroScore = heroScores.get(heroId);
    return [key, {
      samples: values.length,
      meanWorth: weightedMean(values, heroScore.meanWorth, heroPriorWeight),
    }];
  }));
  const slotScores = new Map([...byHeroAndSlot].map(([key, values]) => {
    const [heroId, side, startingSlot] = key.split('|');
    const rowScore = rowScores.get(getHeroRowKey(heroId, startingSlot, side));
    return [key, {
      samples: values.length,
      meanWorth: weightedMean(values, rowScore.meanWorth, rowPriorWeight),
    }];
  }));

  validRecords.forEach((record) => {
    const slotScore = slotScores.get(getSlotKey(record.heroId, record.startingSlot, record.side));
    const residual = Number(record.totalWorth) - slotScore.meanWorth;
    const features = record.allies || record.enemies
      ? extractMediumAI2PositionFeatures(record)
      : (record.features || {});
    categoricalFeatureKeys(features).forEach((key) => {
      const heroFeatureKey = getHeroFeatureKey(record.heroId, key);
      featureResiduals.set(heroFeatureKey, [...(featureResiduals.get(heroFeatureKey) || []), residual]);
    });
  });
  const featureScores = new Map([...featureResiduals].map(([key, values]) => [key, {
    samples: values.length,
    adjustment: Math.max(
      -maxFeatureAdjustment,
      Math.min(maxFeatureAdjustment, weightedMean(values, 0, featurePriorWeight)),
    ),
  }]));

  validRecords.forEach((record) => {
    const features = record.allies || record.enemies
      ? extractMediumAI2PositionFeatures(record)
      : (record.features || {});
    const slotScore = slotScores.get(getSlotKey(record.heroId, record.startingSlot, record.side));
    const residual = Number(record.totalWorth) - slotScore.meanWorth;
    Object.entries(features).forEach(([name, count]) => {
      if (!isAreaTargetFeature(name) || !Number.isFinite(count)) return;
      const key = getHeroFeatureKey(record.heroId, name);
      const observations = areaObservations.get(key) || [];
      observations.push({ count, residual });
      areaObservations.set(key, observations);
    });
  });
  const areaTargetScores = new Map();
  areaObservations.forEach((observations, key) => {
    const meanTargets = mean(observations.map((observation) => observation.count));
    const meanResidual = mean(observations.map((observation) => observation.residual));
    const variance = observations.reduce((total, observation) => total + (observation.count - meanTargets) ** 2, 0);
    if (!variance) return;
    const covariance = observations.reduce((total, observation) => (
      total + (observation.count - meanTargets) * (observation.residual - meanResidual)
    ), 0);
    areaTargetScores.set(key, { samples: observations.length, meanTargets, slope: covariance / variance });
  });

  const ecvObservations = new Map();
  validRecords.forEach((record) => {
    if (!Array.isArray(record.allies) || record.allies.length !== TEAMMATES_PER_HERO + 1) return;
    const ownEntry = `${record.heroId}@${record.startingSlot.startsWith('main:') ? 'm' : 'r'}${record.startingSlot.split(':')[1]}`;
    if (!record.allies.includes(ownEntry)) {
      throw new Error(`MediumAI2 training roster is missing ${ownEntry}`);
    }
    const teammates = [...record.allies];
    teammates.splice(teammates.indexOf(ownEntry), 1);
    const ecv = getMediumAI2RosterEcv(teammates);
    const slotScore = slotScores.get(getSlotKey(record.heroId, record.startingSlot, record.side));
    const features = extractMediumAI2PositionFeatures(record);
    const featureAdjustment = getFeatureAdjustments(record.heroId, features, featureScores, areaTargetScores)
      .reduce((total, feature) => total + feature.adjustment, 0);
    const observations = ecvObservations.get(record.heroId) || [];
    observations.push({ ecv, residual: Number(record.totalWorth) - slotScore.meanWorth - featureAdjustment });
    ecvObservations.set(record.heroId, observations);
  });
  const groups = [...ecvObservations].map(([heroId, observations]) => {
    const meanEcv = mean(observations.map((observation) => observation.ecv));
    const meanResidual = mean(observations.map((observation) => observation.residual));
    const varianceSum = observations.reduce((total, observation) => total + (observation.ecv - meanEcv) ** 2, 0);
    const covarianceSum = observations.reduce((total, observation) => (
      total + (observation.ecv - meanEcv) * (observation.residual - meanResidual)
    ), 0);
    return { heroId, samples: observations.length, meanEcv, varianceSum, covarianceSum };
  });
  const totalSamples = groups.reduce((total, group) => total + group.samples, 0);
  const pooledVariance = totalSamples
    ? groups.reduce((total, group) => total + group.varianceSum, 0) / totalSamples
    : 0;
  const teammateEcvScores = new Map(groups.map((group) => {
    const denominator = group.varianceSum + pooledVariance * ecvPriorWeight;
    return [group.heroId, {
      samples: group.samples,
      meanEcv: group.meanEcv,
      slope: denominator > 0 ? group.covarianceSum / denominator : 0,
    }];
  }));

  const matchupTotals = new Map();
  const matchupObservations = new Map();
  validRecords.forEach((record) => {
    if (record.allies?.length !== TEAMMATES_PER_HERO + 1
      || record.enemies?.length !== TEAMMATES_PER_HERO + 1) return;
    const slotScore = slotScores.get(getSlotKey(record.heroId, record.startingSlot, record.side));
    const features = extractMediumAI2PositionFeatures(record);
    const featureAdjustment = getFeatureAdjustments(record.heroId, features, featureScores, areaTargetScores)
      .reduce((total, feature) => total + feature.adjustment, 0);
    const allies = rosterIds(record.allies).filter((id) => id !== record.heroId);
    const enemies = rosterIds(record.enemies);
    const ownEntry = `${record.heroId}@${record.startingSlot.startsWith('main:') ? 'm' : 'r'}${record.startingSlot.split(':')[1]}`;
    const teammates = [...record.allies];
    teammates.splice(teammates.indexOf(ownEntry), 1);
    const ecvModel = teammateEcvScores.get(record.heroId);
    const ecvAdjustment = ecvModel ? Math.max(-maxEcvAdjustment, Math.min(maxEcvAdjustment,
      ecvModel.slope * (getMediumAI2RosterEcv(teammates) - ecvModel.meanEcv))) : 0;
    const residual = Number(record.totalWorth) - slotScore.meanWorth - featureAdjustment - ecvAdjustment;
    const totals = matchupTotals.get(record.heroId) || { samples: 0, sum: 0 };
    totals.samples += 1;
    totals.sum += residual;
    matchupTotals.set(record.heroId, totals);
    for (const [side, ids] of [['ally', allies], ['enemy', enemies]]) {
      for (const id of ids) {
        const key = `${record.heroId}|${side}|${id}`;
        const observation = matchupObservations.get(key) || { samples: 0, sum: 0 };
        observation.samples += 1;
        observation.sum += residual;
        matchupObservations.set(key, observation);
      }
    }
  });
  const matchupScores = new Map();
  matchupObservations.forEach((observation, key) => {
    const totals = matchupTotals.get(key.slice(0, key.indexOf('|')));
    const absent = totals.samples - observation.samples;
    if (!absent) return;
    const difference = observation.sum / observation.samples - (totals.sum - observation.sum) / absent;
    const effectiveSamples = observation.samples * absent / totals.samples;
    const adjustment = difference * effectiveSamples / (effectiveSamples + matchupPriorWeight);
    matchupScores.set(key, {
      samples: observation.samples,
      adjustment: Math.max(-maxMatchupAdjustment, Math.min(maxMatchupAdjustment, adjustment)),
    });
  });

  return {
    global: { samples: validRecords.length, meanWorth: globalMean },
    byHeroAndSlot: slotScores,
    byHeroAndRow: rowScores,
    byHero: heroScores,
    featureScores,
    areaTargetScores,
    teammateEcvScores,
    matchupScores,
    options: { maxFeatureAdjustment, maxEcvAdjustment, maxRosterAdjustment },
  };
};

export const scoreMediumAI2StartingValue = (model, choice, recordContext = {}) => {
  const startingSlot = getStartingSlot(choice);
  const heroId = choice?.hero?.id;
  const side = recordContext.side || 'player2';
  const exact = model?.byHeroAndSlot?.get(getSlotKey(heroId, startingSlot, side));
  const row = model?.byHeroAndRow?.get(getHeroRowKey(heroId, startingSlot, side));
  const hero = model?.byHero?.get(heroId);
  const base = exact || row || hero || model?.global || { samples: 0, meanWorth: 0 };
  const source = exact ? 'hero-slot' : row ? 'hero-row' : hero ? 'hero' : 'global';
  const features = recordContext.features || (recordContext.allies || recordContext.enemies
    ? extractMediumAI2PositionFeatures({
      ...recordContext,
      heroId,
      startingSlot,
    })
    : {});
  const adjustments = getFeatureAdjustments(heroId, features, model?.featureScores, model?.areaTargetScores);
  const featureAdjustment = adjustments.reduce((total, feature) => total + feature.adjustment, 0);
  const ecvModel = model?.teammateEcvScores?.get(heroId);
  let ecvAdjustment = 0;
  if (ecvModel && Number.isFinite(recordContext.alliedEcv) && Number.isInteger(recordContext.alliedCount)) {
    const missing = Math.max(0, TEAMMATES_PER_HERO - recordContext.alliedCount);
    const expectedTeammateEcv = ecvModel.meanEcv / TEAMMATES_PER_HERO;
    const poolDifference = Number.isFinite(recordContext.availableEcvMean)
      ? recordContext.availableEcvMean - expectedTeammateEcv
      : 0;
    const projectedEcv = recordContext.alliedEcv
      + missing * (expectedTeammateEcv + FUTURE_POOL_WEIGHT * poolDifference);
    const cap = model.options.maxEcvAdjustment;
    ecvAdjustment = Math.max(-cap, Math.min(cap, ecvModel.slope * (projectedEcv - ecvModel.meanEcv)));
  }
  const matchupAdjustments = [
    ...rosterIds(recordContext.allies).filter((id) => id !== heroId).map((id) => `ally|${id}`),
    ...rosterIds(recordContext.enemies).map((id) => `enemy|${id}`),
  ].flatMap((key) => {
    const matchup = model?.matchupScores?.get(`${heroId}|${key}`);
    return matchup ? [{ key, ...matchup }] : [];
  });
  const rosterCap = model?.options?.maxRosterAdjustment ?? 8;
  const rosterAdjustment = Math.max(-rosterCap, Math.min(rosterCap,
    matchupAdjustments.reduce((total, matchup) => total + matchup.adjustment, 0)));
  return {
    samples: base.samples,
    meanWorth: base.meanWorth + featureAdjustment + ecvAdjustment + rosterAdjustment,
    baseWorth: base.meanWorth,
    featureAdjustment,
    ecvAdjustment,
    rosterAdjustment,
    matchupAdjustments,
    source,
    adjustments,
  };
};

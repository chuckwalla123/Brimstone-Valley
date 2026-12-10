import { predictRoundStartEffectDeaths, simulateMediumMovement } from './mediumMovementSimulation.js';

self.onmessage = async ({ data }) => {
  try {
    if (data.predictRoundStart) {
      self.postMessage({ endangered: await predictRoundStartEffectDeaths(data.state, data.lockedHeroIds) });
      return;
    }
    const scores = [];
    for (const candidate of data.candidates) {
      scores.push(await simulateMediumMovement(data.state, data.phase, candidate, data.lockedHeroIds));
    }
    self.postMessage({ scores });
  } catch (error) {
    self.postMessage({ error: error?.stack || String(error) });
  }
};

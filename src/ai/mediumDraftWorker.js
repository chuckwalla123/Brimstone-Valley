import { scoreMediumBanCandidate, scoreMediumDraftGroups, scoreMediumDraftStates } from './mediumAI.js';

const evaluate = async (data, send) => {
  try {
    if (data.operation === 'states') {
      const scores = await scoreMediumDraftStates(data.states);
      send({ scores, resultIndex: data.resultIndex });
      return;
    }
    if (data.operation === 'ban') {
      const score = await scoreMediumBanCandidate(data.state, data.availableHeroes, data.hero, data.actions, {
        branchStart: data.branchStart,
        branchCount: data.branchCount,
      });
      send({ score, resultIndex: data.resultIndex });
      return;
    }
    const scores = await scoreMediumDraftGroups(data.state, data.availableHeroes, data.groups, data.actions, {
      branchStart: data.branchStart,
      branchCount: data.branchCount,
    });
    send({ scores, resultIndex: data.resultIndex });
  } catch (error) {
    send({ error: error?.stack || String(error) });
  }
};

if (typeof self !== 'undefined') {
  self.onmessage = ({ data }) => evaluate(data, (message) => self.postMessage(message));
} else {
  const moduleName = 'node:worker_threads';
  import(/* @vite-ignore */ moduleName).then(({ parentPort }) => {
    parentPort.on('message', (data) => evaluate(data, (message) => parentPort.postMessage(message)));
  });
}

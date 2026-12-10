import { chooseMediumAI2DraftAction } from './mediumAI2Draft.js';

self.onmessage = async ({ data }) => {
  try {
    let searchResults;
    const choice = await chooseMediumAI2DraftAction(
      data.operation, data.pool, data.state, data.actions, undefined,
      {
        partitionIndex: data.partitionIndex,
        partitionCount: data.partitionCount,
        allowPartial: true,
        onSearchResults: ({ ranked, ...results }) => {
          searchResults = { ...results, ranked: data.diagnostics ? ranked : undefined };
        },
      },
    );
    self.postMessage({ choice, searchResults });
  } catch (error) {
    self.postMessage({ error: error?.stack || String(error) });
  }
};

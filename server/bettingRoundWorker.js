import { parentPort, workerData } from 'node:worker_threads';
import { executeBettingRoundInWorker } from './bettingMode.js';

try {
  const value = await executeBettingRoundInWorker(workerData.input);
  parentPort.postMessage({ ok: true, value });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      code: error?.code || 'BETTING_ROUND_WORKER_ERROR',
      message: error instanceof Error ? error.message : String(error)
    }
  });
}

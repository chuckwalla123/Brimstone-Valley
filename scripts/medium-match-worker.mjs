import { parentPort, workerData } from 'node:worker_threads';

let seed = workerData.seed >>> 0;
Math.random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 0x100000000;
};

const pending = [];
globalThis.self = {
  onmessage: null,
  postMessage: (message) => parentPort.postMessage(message),
};
parentPort.on('message', (message) => {
  if (self.onmessage) self.onmessage({ data: message });
  else pending.push(message);
});
await import(workerData.moduleUrl);
for (const message of pending) self.onmessage({ data: message });

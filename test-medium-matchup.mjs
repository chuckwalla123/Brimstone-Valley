import assert from 'node:assert/strict';
import { draftQueue, parseOptions, runMatchup } from './scripts/simulate-medium-vs-easyplus.mjs';

assert.deepEqual(parseOptions(['--games', '3', '--seed=42', '--max-rounds', '5', '--out', 'results.json']), {
  games: 3, seed: 42, maxRounds: 5, out: 'results.json',
});
for (const args of [
  ['--games', '0'], ['--games', '1.5'], ['--seed', '4294967296'],
  ['--max-rounds'], ['--unknown', '1'],
]) {
  assert.throws(() => parseOptions(args));
}

const queue = draftQueue();
assert.equal(queue.length, 28);
assert.deepEqual(queue.filter((action) => action.type === 'pick').map((action) => action.player), [
  'player1', 'player2', 'player2', 'player1', 'player1', 'player2', 'player2',
  'player1', 'player1', 'player2', 'player2', 'player1', 'player1', 'player2',
]);
for (let index = 0; index < queue.length; index += 2) {
  assert.equal(queue[index].type, 'ban');
  assert.notEqual(queue[index].player, queue[index + 1].player);
}

const options = { games: 1, seed: 20261107, maxRounds: 1, out: null };
const first = await runMatchup(options);
const second = await runMatchup(options);
assert.deepEqual(first, second);
assert.equal(first.summary.games, 1);
assert.equal(first.summary.mediumWins + first.summary.easyPlusWins + first.summary.draws + first.summary.unfinished, 1);
assert.equal(first.games[0].rounds, 1);
assert.equal(first.games[0].picks.medium.length, 7);
assert.equal(first.games[0].picks.easyPlus.length, 7);
assert.equal(new Set([...first.games[0].picks.medium, ...first.games[0].picks.easyPlus].map((pick) => pick.hero)).size, 14);
console.log('Medium matchup tests passed');

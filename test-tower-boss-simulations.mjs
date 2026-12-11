import assert from 'node:assert/strict';

import { parseOptions, runBossSimulations } from './scripts/simulate-tower-bosses.mjs';
import { AUGMENTS, AUGMENT_TIERS } from './src/tower/augments.js';

const options = parseOptions(['--level', '30', '--boss', 'boss_sanctified_hierophant', '--games', '1', '--max-rounds', '2', '--seed', '42']);
const report = await runBossSimulations(options);
assert.deepEqual(report, await runBossSimulations(options), 'A seeded run must be reproducible.');
assert.equal(report.bosses.length, 1);
const result = report.bosses[0];
const game = result.games[0];
assert.equal(game.playerHeroes.length, 5);
assert.equal(game.playerHeroes.reduce((total, hero) => total + hero.augments.length, 0), 29);
for (const hero of game.playerHeroes) {
  assert.ok(hero.augments.length <= 7);
  for (const augment of hero.augments) {
    assert.ok(AUGMENTS[augment.augmentId]);
    assert.ok(AUGMENT_TIERS[AUGMENTS[augment.augmentId].tier].minLevel <= 29);
  }
}
assert.ok(game.bossAugments.length >= 5, 'The boss should have fixed and random augments.');
assert.equal(Object.values(result.spells).reduce((sum, spell) => sum + spell.selected, 0), game.rounds);
for (const spell of Object.values(result.spells)) {
  assert.ok(spell.affordable <= spell.available && spell.available <= game.rounds);
  assert.ok(Number.isInteger(spell.casts) && spell.casts >= 0);
}
assert.throws(() => parseOptions(['--level', '12']), /Level must be/);
assert.throws(() => parseOptions(['--boss', 'missing']), /Unknown boss/);
console.log('Tower boss simulation regressions passed');

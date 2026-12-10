import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { getSpellById } from './src/spells.js';

const tinkerer = HEROES.find(hero => hero.id === 'tinkererID');
const blacksmith = HEROES.find(hero => hero.id === 'blacksmithID');
assert.ok(tinkerer && blacksmith);
assert.deepEqual(tinkerer.spells.front, blacksmith.spells.front);
assert.equal(getSpellById(tinkerer.spells.front.id), getSpellById('hammer'));
assert.match(tinkerer.description, /Hammer/);
assert.doesNotMatch(tinkerer.description, /Land Mine/);
console.log('Tinkerer Hammer regression test passed');

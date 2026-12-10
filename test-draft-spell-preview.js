import assert from 'node:assert/strict';
import { HEROES } from './src/heroes.js';
import { resolveDraftSpellPreview } from './src/draftSpellPreview.js';

const emptyBoard = () => Array.from({ length: 9 }, () => ({ hero: null }));
const fireMage = HEROES.find(hero => hero.name === 'Fire Mage');
const boards = { p1Board: emptyBoard(), p2Board: emptyBoard(), p3Board: emptyBoard() };
const preview = (options = {}) => resolveDraftSpellPreview({
  hero: fireMage, side: 'p1', index: 4, boards, ...options
});

assert.equal(preview().spell.id, 'fireBolt');
assert.deepEqual(preview().targets, []);
assert.equal(boards.p1Board[4].hero, null);

boards.p2Board[0] = { hero: { health: 4 } };
boards.p2Board[4] = { hero: { health: 12 }, currentHealth: 9 };
boards.p2Board[8] = { hero: { health: 10 } };
const before = JSON.stringify(boards);
assert.deepEqual(preview().targets, [{ board: 'p2', index: 8 }]);
assert.equal(JSON.stringify(boards), before);
assert.equal(preview({ index: 0 }).spell.id, 'meteor');
assert.equal(preview({ index: 2 }).spell.id, 'fireBomb');

boards.p3Board[4] = { hero: { health: 15 } };
assert.deepEqual(preview({ gameMode: 'ffa3' }).targets, [
  { board: 'p2', index: 8 }, { board: 'p3', index: 4 }
]);
assert.deepEqual(preview({ enemiesKnown: false }).targets, []);
assert.equal(preview({ enemiesKnown: false }).enemyTargetsUnavailable, true);

const selfCaster = { spells: { middle: { id: 'healingWater' } } };
const selfPreview = preview({ hero: selfCaster, enemiesKnown: false });
assert.deepEqual(selfPreview.targets, [{ board: 'p1', index: 4 }]);
assert.equal(selfPreview.enemyTargetsUnavailable, false);

const bombBoards = { p1Board: emptyBoard(), p2Board: emptyBoard() };
bombBoards.p2Board[0] = { hero: { health: 10 } };
bombBoards.p2Board[1] = { hero: { health: 10 } };
const bomb = preview({ index: 2, boards: bombBoards });
assert.deepEqual(bomb.primaryTargets, [{ board: 'p2', index: 0 }]);
assert.deepEqual(bomb.secondaryTargets, [{ board: 'p2', index: 1 }]);

console.log('Draft spell preview tests passed');

// Run with: node --test test-gryphon.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { HEROES } from './src/heroes.js';
import { SPELLS } from './src/spells.js';
import { SPELL_CONFIG } from './src/spellConfigs.js';
import { EFFECTS } from './src/effects.js';
import { resolveTargets, tileNumberToIndex } from './src/targeting.js';
import { executeRound } from './src/battleEngine.js';

const gryphon = HEROES.find(hero => hero.id === 'gryphonID');
const emptyBoard = () => Array(9).fill(null);
const targetHero = {
  id: 'target', name: 'Target', health: 30, armor: 0, speed: 0, energy: 0, monster: true,
  spells: {
    front: { id: 'basicAttack', cost: 99, casts: 1 },
    middle: { id: 'basicAttack', cost: 99, casts: 1 },
    back: { id: 'basicAttack', cost: 99, casts: 1 },
  },
};
const tile = (hero, overrides = {}) => ({
  hero: { ...hero }, currentHealth: hero.health, currentArmor: hero.armor,
  currentSpeed: hero.speed, currentEnergy: hero.energy, currentSpellPower: 0,
  effects: [], spellCasts: [], ...overrides,
});
const idx = (tileNumber, side) => tileNumberToIndex(tileNumber, side);
const targets = (spell, casterSide, targetSide, board) => {
  const boards = { p1Board: emptyBoard(), p2Board: emptyBoard(), p3Board: emptyBoard() };
  boards[`${targetSide}Board`] = board;
  return resolveTargets(spell.spec.targets, { boardName: `${casterSide}Board`, index: 4 }, boards, null, { forceEnemySide: targetSide });
};
const runRound = (p1Board, p2Board, roundNumber = 1) => executeRound(
  { p1Board, p2Board, p1Reserve: [], p2Reserve: [], priorityPlayer: 'player1', roundNumber },
  { castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0, quiet: true, speedMultiplier: 30 },
);

test('Gryphon stats, spell slots, and provided sprite sheets are registered', () => {
  assert.ok(gryphon);
  assert.notEqual(gryphon.draftable, false, 'Betting battles sample all draftable heroes');
  assert.deepEqual([gryphon.health, gryphon.armor, gryphon.speed, gryphon.energy, gryphon.monster], [17, 0, 4, 0, true]);
  assert.deepEqual(gryphon.spells, {
    front: { id: 'talonSwipe', cost: 3, casts: 4 },
    middle: { id: 'flyingSlam', cost: 5, casts: 3 },
    back: { id: 'deathFromAbove', cost: 7, casts: 2 },
  });
  assert.ok(existsSync(`src/public${gryphon.image}`));
  const manifest = JSON.parse(readFileSync('src/public/images/spells/manifest.json', 'utf8'));
  for (const id of ['talonSwipe', 'flyingSlam', 'deathFromAbove']) {
    const config = SPELL_CONFIG[SPELLS[id].animation];
    assert.ok(config);
    assert.equal(manifest.spells[SPELLS[id].animation].frameWidth, config.frameWidth);
    assert.equal(manifest.spells[SPELLS[id].animation].frameHeight, config.frameHeight);
    const image = readFileSync(`src/public${config.file}`);
    assert.equal(image.readUInt32BE(16), config.frameWidth * config.cols);
    assert.equal(image.readUInt32BE(20), config.frameHeight * config.rows);
  }
});

test('Talon Swipe damages the nearest enemy and Bleed pulses at the next round start', async () => {
  const p1 = emptyBoard();
  const p2 = emptyBoard();
  p1[2] = tile(gryphon);
  p2[0] = tile({ ...targetHero, armor: 1 });
  p2[8] = tile(targetHero);
  const first = await runRound(p1, p2);
  assert.equal(first.p2Board[0].currentHealth, 28);
  assert.equal(first.p2Board[8].currentHealth, 30);
  assert.ok(first.p2Board[0].effects.some(effect => effect.name === 'Bleed'));
  first.p1Board[2].currentEnergy = 0;
  first.p1Board[2].hero.speed = 1;
  const second = await runRound(first.p1Board, first.p2Board, 2);
  assert.equal(second.p2Board[0].currentHealth, 27);
});

test('Talon Swipe selects the nearest eligible enemy', () => {
  const board = emptyBoard();
  board[0] = tile(targetHero, { effects: [EFFECTS.LieInWait] });
  board[3] = tile(targetHero);
  const resolved = resolveTargets(SPELLS.talonSwipe.spec.targets, { boardName: 'p1Board', index: 2 },
    { p1Board: emptyBoard(), p2Board: board });
  assert.deepEqual(resolved, [{ board: 'p2', index: 3 }]);
});

test('Flying Slam hits only the densest 2x2 grid and respects armor', async () => {
  const p1 = emptyBoard();
  const p2 = emptyBoard();
  p1[1] = tile(gryphon, { currentEnergy: 1 });
  for (const number of [1, 4, 5, 6, 8, 9]) p2[idx(number, 'p2')] = tile({ ...targetHero, armor: 1 });
  const result = await runRound(p1, p2);
  for (const number of [1, 4, 5, 6, 8, 9]) {
    assert.equal(result.p2Board[idx(number, 'p2')].currentHealth, [5, 6, 8, 9].includes(number) ? 26 : 30, `tile ${number}`);
  }
});

test('grid selection handles board orientations, ties, dead heroes, protection and redirects', () => {
  for (const side of ['p1', 'p2', 'p3']) {
    const board = emptyBoard();
    for (const number of [1, 4, 5, 6, 8, 9]) board[idx(number, side)] = tile(targetHero);
    board[idx(2, side)] = tile(targetHero, { _dead: true });
    board[idx(5, side)].effects.push(EFFECTS.LieInWait);
    const picked = targets(SPELLS.flyingSlam, side === 'p1' ? 'p2' : 'p1', side, board);
    assert.deepEqual(picked.map(t => t.index), [5, 6, 8, 9].map(n => idx(n, side)));
    const tied = emptyBoard();
    for (const number of [2, 4, 6, 8]) tied[idx(number, side)] = tile(targetHero);
    assert.deepEqual(targets(SPELLS.flyingSlam, side === 'p1' ? 'p2' : 'p1', side, tied).map(t => t.index),
      [2, 4].map(n => idx(n, side)));
    board[idx(1, side)].effects.push(EFFECTS.ProtectiveGrowth);
    assert.deepEqual(targets(SPELLS.flyingSlam, side === 'p1' ? 'p2' : 'p1', side, board),
      [{ board: side, index: idx(1, side), _redirectedMultiTarget: true }]);
  }
  assert.deepEqual(targets(SPELLS.flyingSlam, 'p1', 'p2', emptyBoard()), []);
});

test('Death from Above damages the slowest enemy in the backmost occupied row', async () => {
  const p1 = emptyBoard();
  const p2 = emptyBoard();
  p1[0] = tile(gryphon, { currentEnergy: 3 });
  p2[idx(1, 'p2')] = tile(targetHero, { currentSpeed: 0 });
  p2[idx(7, 'p2')] = tile({ ...targetHero, speed: 3 });
  p2[idx(8, 'p2')] = tile({ ...targetHero, speed: 1, armor: 2 });
  p2[idx(9, 'p2')] = tile({ ...targetHero, speed: 2 });
  const result = await runRound(p1, p2);
  assert.equal(result.p2Board[idx(8, 'p2')].currentHealth, 25);
  for (const number of [1, 7, 9]) assert.equal(result.p2Board[idx(number, 'p2')].currentHealth, 30);
});

test('Death from Above selects backmost living row and uses current speed and book order', () => {
  for (const side of ['p1', 'p2', 'p3']) {
    const caster = side === 'p1' ? 'p2' : 'p1';
    const board = emptyBoard();
    board[idx(7, side)] = tile(targetHero, { _dead: true });
    board[idx(4, side)] = tile(targetHero, { currentSpeed: 2 });
    board[idx(5, side)] = tile({ ...targetHero, speed: 9 }, { currentSpeed: 1 });
    board[idx(6, side)] = tile(targetHero, { currentSpeed: 1 });
    board[idx(1, side)] = tile(targetHero, { currentSpeed: 0 });
    assert.deepEqual(targets(SPELLS.deathFromAbove, caster, side, board), [{ board: side, index: idx(5, side) }]);
    board[idx(5, side)].effects.push(EFFECTS.LieInWait);
    assert.deepEqual(targets(SPELLS.deathFromAbove, caster, side, board), [{ board: side, index: idx(6, side) }]);
    board[idx(4, side)].effects.push(EFFECTS.LieInWait);
    board[idx(6, side)].effects.push(EFFECTS.LieInWait);
    assert.deepEqual(targets(SPELLS.deathFromAbove, caster, side, board), []);
    board[idx(1, side)].effects.push({ name: 'Taunt', taunt: true });
    assert.deepEqual(targets(SPELLS.deathFromAbove, caster, side, board), [{ board: side, index: idx(1, side) }]);
  }
  assert.deepEqual(targets(SPELLS.deathFromAbove, 'p1', 'p2', emptyBoard()), []);
});

import assert from 'node:assert/strict';
import { isValidMove, processMove } from './shared/gameLogic.js';

const makeTiles = (player, type, count) => Array.from({ length: count }, (_, index) => ({
  id: `${player}-${type}-${index}`,
  player,
  index,
  type,
  hero: null
}));

const offeredHero = {
  id: 'test-hero',
  name: 'Test Hero',
  hp: 100,
  armor: 5,
  fixedPositional: true
};

const makeDraftState = () => ({
  gameMode: 'classic',
  phase: 'draft',
  step: 0,
  availableHeroes: [offeredHero],
  bans: [],
  p1Main: makeTiles('player1', 'main', 9),
  p1Reserve: makeTiles('player1', 'reserve', 2),
  p2Main: makeTiles('player2', 'main', 9),
  p2Reserve: makeTiles('player2', 'reserve', 2)
});

const player1Context = { isMatch: true, player: 'player1' };
const player2Context = { isMatch: true, player: 'player2' };

assert.equal(isValidMove(makeDraftState(), null), false, 'rejects malformed actions');
assert.equal(isValidMove(makeDraftState(), { type: 'unknown' }), false, 'rejects unknown actions');
assert.equal(
  isValidMove(makeDraftState(), { type: 'banHero', hero: offeredHero }, player1Context),
  false,
  'rejects a ban from a player other than the expected drafter'
);
assert.equal(
  isValidMove(makeDraftState(), { type: 'banHero', hero: offeredHero }, player2Context),
  true,
  'accepts a ban from the expected drafter'
);

let state = await processMove(makeDraftState(), { type: 'banHero', hero: { id: offeredHero.id, hp: 999999 } });
assert.equal(state.bans[0].hp, offeredHero.hp, 'uses the server offer rather than client-supplied ban data');
assert.equal(state.step, 1, 'advances the draft after a valid ban');

state.availableHeroes = [offeredHero];
const forgedHero = { ...offeredHero, hp: 999999, name: 'Forged Hero' };
const draftAction = {
  type: 'draftHero',
  player: 'player1',
  hero: forgedHero,
  tileType: 'main',
  tileIndex: 0
};
assert.equal(isValidMove(state, draftAction, player1Context), true, 'accepts the expected player selecting an offered hero');
assert.equal(isValidMove(state, { ...draftAction, player: 'player2' }, player2Context), false, 'rejects a pick outside the expected draft turn');
assert.equal(isValidMove(state, { ...draftAction, tileIndex: 99 }, player1Context), false, 'rejects an invalid draft slot');

state = await processMove(state, draftAction);
assert.equal(state.p1Main[0].hero.hp, offeredHero.hp, 'does not persist forged hero stats');
assert.equal(state.p1Main[0].hero.name, offeredHero.name, 'does not persist forged hero text');
assert.equal(state.p1Main[0].hero._startingRow, 2, 'derives fixed-position row from the server-side slot');

const readyState = { ...state, phase: 'ready', priorityPlayer: 'player1' };
assert.equal(
  isValidMove(readyState, { type: 'startRound', priorityPlayer: 'player2' }, player2Context),
  false,
  'rejects a round start from a non-priority player'
);
assert.equal(
  isValidMove(readyState, { type: 'startRound', priorityPlayer: 'player2' }, player1Context),
  true,
  'accepts a round start from the priority player without trusting submitted priority'
);
assert.equal(isValidMove(readyState, { type: 'syncBattleState' }, player1Context), false, 'rejects match board synchronization');
assert.equal(isValidMove(readyState, { type: 'startBattle' }, player1Context), false, 'rejects premature battle starts');

console.log('Server move validation test passed');

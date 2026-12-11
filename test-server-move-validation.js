import assert from 'node:assert/strict';
import { isValidMove, processMove, recomputeModifiers } from './shared/gameLogic.js';
import { HEROES } from './src/heroes.js';
import { executeRound } from './src/battleEngine.js';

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
assert.equal(state.p1Main[0].hero._startingRow, 'back', 'derives fixed-position row from the server-side slot');

const elementalist = HEROES.find((hero) => hero.id === 'elementalistID');
for (const [player, index, row, stat, value] of [
  ['player1', 2, 'front', 'currentArmor', 3],
  ['player1', 1, 'middle', 'currentSpeed', 4],
  ['player1', 0, 'back', 'currentSpellPower', 2],
  ['player2', 0, 'front', 'currentArmor', 3],
  ['player2', 1, 'middle', 'currentSpeed', 4],
  ['player2', 2, 'back', 'currentSpellPower', 2],
  ['player3', 0, 'front', 'currentArmor', 3],
  ['player3', 3, 'middle', 'currentSpeed', 4],
  ['player3', 6, 'back', 'currentSpellPower', 2],
]) {
  const draft = makeDraftState();
  draft.availableHeroes = [elementalist];
  if (player === 'player3') draft.p3Main = makeTiles(player, 'main', 9);
  const picked = await processMove(draft, { type: 'draftHero', player, tileType: 'main', tileIndex: index, hero: elementalist });
  const tile = picked[`p${player.slice(-1)}Main`][index];
  assert.equal(tile.hero._startingRow, row);
  tile.boardName = `p${player.slice(-1)}Board`;
  tile.index = index;
  recomputeModifiers(tile);
  assert.equal(tile[stat], value, `${player} ${row} bonus applies`);
  tile.index = player === 'player3' ? (index + 3) % 9 : (index + 1) % 3;
  recomputeModifiers(tile);
  assert.equal(tile[stat], value, `${player} retains the drafted ${row} bonus after movement`);
}

for (const [row, stat, value] of [[0, 'currentArmor', 3], [1, 'currentSpeed', 4], [2, 'currentSpellPower', 2]]) {
  const tile = { hero: { ...elementalist, _startingRow: row }, boardName: 'p2Board', index: 1 };
  recomputeModifiers(tile);
  assert.equal(tile[stat], value, 'existing numeric starting rows retain their drafted bonus');
}

const reserveDraft = makeDraftState();
reserveDraft.availableHeroes = [elementalist];
const reservePick = await processMove(reserveDraft, {
  type: 'draftHero', player: 'player2', tileType: 'reserve', tileIndex: 0, hero: elementalist
});
const reserveTile = { ...reservePick.p2Reserve[0], boardName: 'p2Reserve', index: 0 };
recomputeModifiers(reserveTile);
assert.equal(reserveTile.hero._startingRow, 'reserve');
assert.equal(reserveTile.currentEnergy, 4);
reserveTile.boardName = 'p2Board';
reserveTile.index = 1;
recomputeModifiers(reserveTile);
assert.equal(reserveTile.currentEnergy, 4, 'reserve energy bonus applies only once');
assert.equal(reserveTile.currentSpeed, 2, 'moving out of reserve does not grant a middle-row bonus');

const p3Fallback = { hero: { ...elementalist }, boardName: 'p3Board', index: 3 };
recomputeModifiers(p3Fallback);
assert.equal(p3Fallback.hero._startingRow, 'middle');
assert.equal(p3Fallback.currentSpeed, 4, 'uncached player 3 rows use the player 3 layout');

const middleDraft = makeDraftState();
middleDraft.availableHeroes = [elementalist];
const middlePick = await processMove(middleDraft, {
  type: 'draftHero', player: 'player2', tileType: 'main', tileIndex: 1, hero: elementalist
});
const battle = await executeRound({ p2Board: middlePick.p2Main }, { stopAfterRoundStart: true, skipAnimationDelays: true, quiet: true });
assert.equal(battle.p2Board[1].currentSpeed, 4, 'middle-row Elementalist starts battle with 4 speed');
assert.equal(battle.p2Board[1].currentEnergy, 4, 'round-start energy uses the positional speed bonus');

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

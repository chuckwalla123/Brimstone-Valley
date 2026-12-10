import assert from 'node:assert/strict';
import {
  hydrateBattleWireStep,
  toBattleWireState,
  toBattleWireStateDelta,
  toBattleWireStep
} from './shared/battleWire.js';
import { HEROES } from './src/heroes.js';

const hero = HEROES[0];
assert.ok(hero?.id, 'requires a canonical hero');

const makeState = (health, includeP3 = false) => ({
  p1Main: [{ id: 'player1-main-0', hero, currentHealth: health, currentArmor: 0, currentSpeed: 1, currentEnergy: 0, currentSpellPower: 0, effects: [] }],
  p2Main: [{ id: 'player2-main-0', hero, currentHealth: 100, currentArmor: 0, currentSpeed: 1, currentEnergy: 0, currentSpellPower: 0, effects: [] }],
  ...(includeP3 ? { p3Main: [{ id: 'player3-main-0', hero, currentHealth: 90, currentArmor: 0, currentSpeed: 1, currentEnergy: 0, currentSpellPower: 0, effects: [] }] } : {}),
  p1Reserve: [],
  p2Reserve: [],
  ...(includeP3 ? { p3Reserve: [] } : {}),
  priorityPlayer: 'player1',
  phase: 'battle',
  roundNumber: 3
});

const initialWireState = toBattleWireState(makeState(100, true));
const nextWireState = toBattleWireState(makeState(81, true));
const delta = toBattleWireStateDelta(initialWireState, nextWireState);
assert.deepEqual(delta.boards.p1Main, [[0, nextWireState.p1Main[0]]], 'includes only the changed tile');
assert.equal(delta.boards.p3Main, undefined, 'does not include unchanged FFA tiles');

const baseline = hydrateBattleWireStep({ seq: 1, state: initialWireState }, null);
const reconstructed = hydrateBattleWireStep({ seq: 2, stateDelta: delta }, baseline.state);
assert.equal(reconstructed.state.p1Main[0].currentHealth, 81, 'reconstructs changed tile state');
assert.equal(reconstructed.state.p3Main[0].currentHealth, 90, 'preserves unchanged FFA state');
assert.equal(reconstructed.state.p1Main[0].hero.name, hero.name, 'hydrates immutable hero fields from the catalog');
assert.equal(hydrateBattleWireStep({ seq: 2, stateDelta: delta }, null), null, 'requires a baseline for deltas');

const wireStep = toBattleWireStep({
  type: 'cast',
  results: [{ target: { boardName: 'p2Main', index: 0, tile: { hero } } }],
  state: makeState(100)
});
assert.equal(Object.hasOwn(wireStep.results[0].target, 'tile'), false, 'strips embedded duplicate tiles from action metadata');
const deltaStep = { type: 'cast', stateDelta: delta };
assert.ok(
  Buffer.byteLength(JSON.stringify(deltaStep), 'utf8') < Buffer.byteLength(JSON.stringify(wireStep), 'utf8'),
  'sends a smaller payload when only one tile changes'
);

console.log('Battle wire codec test passed');

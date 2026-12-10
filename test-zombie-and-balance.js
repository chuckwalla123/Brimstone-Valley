import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { HEROES } from './src/heroes.js';
import { SPELLS } from './src/spells.js';
import { EFFECTS } from './src/effects.js';
import { SPELL_CONFIG } from './src/spellConfigs.js';
import { resolveTargets } from './src/targeting.js';
import { applyEffectsToTile, buildPayloadFromSpec } from './src/spell.js';
import { applyPayloadToTarget } from './shared/gameLogic.js';
import { executeRound } from './src/battleEngine.js';
import { getRecruitChoices } from './src/tower/towerState.js';
import { getStoryMercenaryChoices } from './src/story/storyState.js';

const hero = id => HEROES.find(h => h.id === id);
const zombie = hero('zombieID');
const golem = hero('bloodGolemID');
const dummy = {
  id: 'dummy', name: 'Dummy', health: 30, armor: 0, speed: 0, energy: 0, monster: true,
  spells: {
    front: { id: 'basicAttack', cost: 99, casts: 1 },
    middle: { id: 'basicAttack', cost: 99, casts: 1 },
    back: { id: 'basicAttack', cost: 99, casts: 1 }
  }
};
const board = () => Array(9).fill(null);
const tile = (h, props = {}) => ({
  hero: { ...h }, currentHealth: h.health, currentArmor: h.armor, currentSpeed: h.speed,
  currentEnergy: h.energy, currentSpellPower: 0, effects: [], spellCasts: [], ...props
});
const run = (p1Board, p2Board, options = {}) => executeRound(
  { p1Board, p2Board, p3Board: options.p3Board || [], p1Reserve: options.p1Reserve || [], priorityPlayer: options.priorityPlayer || 'player1', roundNumber: 2, gameMode: options.gameMode },
  { castDelayMs: 0, postEffectDelayMs: 0, reactionDelayMs: 0, postCastDelayMs: 0, quiet: true, skipAnimationDelays: true, stopAfterRoundStart: !options.fullRound, onStep: options.onStep }
);

test('Zombie and revised hero slots and animation assets are registered', () => {
  assert.deepEqual([zombie.health, zombie.armor, zombie.speed, zombie.energy], [18, 0, 2, 0]);
  assert.deepEqual(zombie.spells, {
    front: { id: 'clobber', cost: 2, casts: 4 },
    middle: { id: 'eatBrains', cost: 4, casts: 2 },
    back: { id: 'disease', cost: 2, casts: 2 }
  });
  assert.ok(existsSync(`src/public${zombie.image}`));
  assert.equal(EFFECTS.Disease.image, '/images/effects/Disease.png');
  assert.ok(existsSync(`src/public${EFFECTS.Disease.image}`));
  for (const id of ['clobber', 'eatBrains']) assert.ok(existsSync(`src/public${SPELL_CONFIG[SPELLS[id].animation].file}`));
  assert.equal(SPELLS.disease.animation, 'Elixir_2x2_4frames');
  const animation = SPELLS.diseaseAttack.animation;
  assert.equal(animation, 'Disease_2x2_4frames');
  assert.equal(SPELLS.diseaseAttack.animationPlacement, 'travel');
  const config = SPELL_CONFIG[animation];
  const manifest = JSON.parse(readFileSync('src/public/images/spells/manifest.json', 'utf8'));
  assert.deepEqual([config.frames, config.cols, config.rows, config.frameWidth, config.frameHeight], [4, 2, 2, 627, 627]);
  assert.equal(manifest.spells[animation].file, config.file);
  assert.equal(manifest.spells[animation].frameWidth, config.frameWidth);
  assert.equal(manifest.spells[animation].frameHeight, config.frameHeight);
  const image = readFileSync(`src/public${config.file}`);
  assert.equal(image.readUInt32BE(16), config.frameWidth * config.cols);
  assert.equal(image.readUInt32BE(20), config.frameHeight * config.rows);
  assert.ok(readFileSync('src/animations/index.js', 'utf8').includes(`'${animation}': Slash`));
  assert.deepEqual(hero('kingID').spells.middle, { id: 'battleOrders', cost: 6, casts: 2 });
  assert.equal(hero('jesterID').spells.middle.id, 'rngSlash');
  assert.equal(hero('greenDragonID').draftable, false);
  assert.equal(hero('greenDragonID').adventureDraftable, true);
});

test('Green Dragon is excluded from normal pools but available in Tower and Story recruit pools', () => {
  const normalPool = HEROES.filter(h => h && h.draftable !== false);
  assert.ok(!normalPool.some(h => h.id === 'greenDragonID'));
  assert.ok(getStoryMercenaryChoices({ selectedHeroes: [] }, HEROES.length).some(h => h.id === 'greenDragonID'));
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    assert.ok(getRecruitChoices({ selectedHeroes: [] }, HEROES.length).some(h => h.id === 'greenDragonID'));
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

test('Disease uses nearest-two targeting and damages exactly those enemies at round start', async () => {
  const p1 = board(), p2 = board();
  p1[2] = tile(zombie, { effects: [{ ...EFFECTS.Disease }] });
  for (const i of [0, 1, 3, 8]) p2[i] = tile(dummy);
  const boards = { p1Board: p1, p2Board: p2 };
  const caster = { boardName: 'p1Board', index: 2, tile: p1[2] };
  const expected = resolveTargets(SPELLS.forkedLightning.spec.targets, caster, boards).slice(0, 2);
  const actual = resolveTargets(EFFECTS.Disease.spellSpec.targets, caster, boards);
  assert.deepEqual(actual, expected);
  const steps = [];
  const result = await run(p1, p2, { onStep: step => steps.push(step) });
  for (const i of [0, 1, 3, 8]) {
    assert.equal(result.p2Board[i].currentHealth, expected.some(t => t.index === i) ? 29 : 30);
  }
  const castIndex = steps.findIndex(step => step.lastAction.type === 'cast' && step.lastAction.spellId === 'diseaseAttack');
  assert.ok(castIndex >= 0);
  assert.deepEqual(steps[castIndex].lastAction.caster, { boardName: 'p1Board', index: 2 });
  const castTargets = steps[castIndex].lastAction.results.map(result => result.target);
  assert.deepEqual(castTargets, expected.map(target => ({ boardName: 'p2Board', index: target.index })));
  const pulses = steps.filter(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Disease');
  assert.deepEqual(pulses.map(step => step.lastAction.target), castTargets);
  assert.ok(pulses.every(step => step.lastAction.action === 'damage' && step.lastAction.amount === 1 && steps.indexOf(step) > castIndex));
});

test('Disease hits only two nearest enemies across both opposing FFA boards', async () => {
  const p1 = board(), p2 = board(), p3 = board();
  p1[2] = tile(zombie, { effects: [{ ...EFFECTS.Disease }] });
  p2[0] = tile(dummy);
  p2[1] = tile({ ...dummy, id: 'enemy2' });
  p3[0] = tile({ ...dummy, id: 'enemy3' });
  p3[8] = tile({ ...dummy, id: 'enemy4' });
  const steps = [];
  const origin = await run(p1, p2, { p3Board: p3, gameMode: 'ffa3', onStep: step => steps.push(step) });
  const losses = [origin.p2Board[0], origin.p2Board[1], origin.p3Board[0], origin.p3Board[8]].map(t => 30 - t.currentHealth);
  assert.equal(losses.reduce((sum, loss) => sum + loss, 0), 2);
  assert.equal(origin.p2Board[0].currentHealth, 29);
  assert.equal(origin.p3Board[8].currentHealth, 30);
  const casts = steps.filter(step => step.lastAction.type === 'cast' && step.lastAction.spellId === 'diseaseAttack');
  const castTargets = casts.flatMap(step => step.lastAction.results.map(result => result.target));
  const pulses = steps.filter(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Disease');
  assert.equal(castTargets.length, 2);
  assert.deepEqual(pulses.map(step => step.lastAction.target), castTargets);
  for (const pulse of pulses) {
    assert.ok(casts.some(cast => steps.indexOf(cast) < steps.indexOf(pulse) &&
      cast.lastAction.results.some(result => result.target.boardName === pulse.lastAction.target.boardName && result.target.index === pulse.lastAction.target.index)));
  }
});

test('Disease animates existing effects from saved battles and skips casts without targets', async () => {
  const p1 = board(), p2 = board();
  const legacySpec = { targets: EFFECTS.Disease.spellSpec.targets, formula: EFFECTS.Disease.spellSpec.formula };
  p1[2] = tile(zombie, { effects: [{ ...EFFECTS.Disease, spellSpec: legacySpec }] });
  p2[0] = tile(dummy);
  const steps = [];
  await run(p1, p2, { onStep: step => steps.push(step) });
  assert.equal(steps.filter(step => step.lastAction.type === 'cast' && step.lastAction.spellId === 'diseaseAttack').length, 1);
  const noTargetSteps = [];
  await run(p1, board(), { onStep: step => noTargetSteps.push(step) });
  assert.equal(noTargetSteps.filter(step => step.lastAction.type === 'cast' && step.lastAction.spellId === 'diseaseAttack').length, 0);
  assert.equal(noTargetSteps.filter(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Disease').length, 0);
});

test('Disease skips an FFA animation when all selected targets are on another board', async () => {
  const p1 = board(), p2 = board(), p3 = board(), steps = [];
  p1[2] = tile(zombie, { effects: [{ ...EFFECTS.Disease }] });
  p2[0] = tile(dummy);
  p2[1] = tile(dummy);
  p3[8] = tile(dummy);
  const result = await run(p1, p2, { p3Board: p3, gameMode: 'ffa3', onStep: step => steps.push(step) });
  const casts = steps.filter(step => step.lastAction.type === 'cast' && step.lastAction.spellId === 'diseaseAttack');
  assert.equal(casts.length, 1);
  assert.deepEqual(casts[0].lastAction.results.map(entry => entry.target), [
    { boardName: 'p2Board', index: 0 }, { boardName: 'p2Board', index: 1 }
  ]);
  assert.equal(result.p3Board[8].currentHealth, 30);
});

test('Cannibalize removes both sides corpses once, heals per corpse and ignores reserves', async () => {
  const p1 = board(), p2 = board(), p3 = board();
  p1[2] = tile(zombie, { currentHealth: 10 });
  p1[4] = tile(dummy, { currentHealth: 0, _dead: true });
  p2[0] = tile(dummy, { currentHealth: 0, _dead: true });
  p2[1] = tile(dummy);
  p3[0] = tile(dummy, { currentHealth: 0, _dead: true });
  const reserve = [tile(dummy, { currentHealth: 0, _dead: true })];
  const steps = [];
  const result = await run(p1, p2, { p3Board: p3, p1Reserve: reserve, gameMode: 'ffa3', onStep: step => steps.push(step) });
  assert.equal(result.p1Board[2].currentHealth, 13);
  assert.equal(result.p1Board[4].hero, null);
  assert.equal(result.p2Board[0].hero, null);
  assert.equal(result.p3Board[0].hero, null);
  assert.ok(result.p1Reserve[0].hero);
  assert.ok(result.p2Board[1].hero);
  const pulseIndex = steps.findIndex(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Cannibalize');
  assert.ok(pulseIndex >= 0);
  assert.deepEqual(steps[pulseIndex].lastAction.target, { boardName: 'p1Board', index: 2 });
  assert.equal(steps[pulseIndex].lastAction.action, 'heal');
  assert.equal(steps[pulseIndex].lastAction.amount, 3);
  assert.equal(steps[pulseIndex].p1Board[2].currentHealth, 10);
  const appliedIndex = steps.findIndex(step => step.lastAction.type === 'onRoundStartTriggered' && step.lastAction.effectName === 'Cannibalize');
  assert.ok(appliedIndex > pulseIndex);
  assert.equal(steps[appliedIndex].p1Board[2].currentHealth, 13);
  const nextSteps = [];
  const again = await run(result.p1Board, result.p2Board, { p3Board: result.p3Board, gameMode: 'ffa3', onStep: step => nextSteps.push(step) });
  assert.equal(again.p1Board[2].currentHealth, 13);
  assert.equal(nextSteps.filter(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Cannibalize').length, 0);
});

test('Cannibalize healing pulse reports only health actually restored', async () => {
  for (const [health, expectedHeal] of [[14, 1], [15, 0]]) {
    const p1 = board(), p2 = board(), steps = [];
    p1[2] = tile({ ...dummy, monster: false, passives: zombie.passives }, { currentHealth: health });
    p1[4] = tile(dummy, { currentHealth: 0, _dead: true });
    p2[0] = tile(dummy, { currentHealth: 0, _dead: true });
    p2[1] = tile(dummy);
    const result = await run(p1, p2, { onStep: step => steps.push(step) });
    const pulses = steps.filter(step => step.lastAction.type === 'effectPulse' && step.lastAction.effectName === 'Cannibalize');
    assert.equal(result.p1Board[2].currentHealth, 15);
    assert.equal(pulses.length, expectedHeal ? 1 : 0);
    if (expectedHeal) assert.equal(pulses[0].lastAction.amount, expectedHeal);
  }
});

test('Cannibalize resolves in priority order when multiple Zombies are present', async () => {
  const p1 = board(), p2 = board();
  p1[2] = tile(zombie, { currentHealth: 10 });
  p1[3] = tile(dummy, { currentHealth: 0, _dead: true });
  p2[0] = tile(zombie, { currentHealth: 10 });
  const result = await run(p1, p2, { priorityPlayer: 'player2' });
  assert.equal(result.p1Board[2].currentHealth, 10);
  assert.equal(result.p2Board[0].currentHealth, 11);
});

test('Soul Link targets nearest other ally and follows its exact living applier after movement', () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(golem);
  p1[3] = tile(dummy);
  p1[8] = tile({ ...dummy, id: 'other' });
  const boards = { p1Board: p1, p2Board: p2 };
  const caster = { boardName: 'p1Board', index: 4, tile: p1[4] };
  assert.deepEqual(resolveTargets(SPELLS.soulLink.spec.targets, caster, boards), [{ board: 'p1', index: 3 }]);
  applyEffectsToTile(p1[3], [EFFECTS.SoulLink], null, caster);
  p1[0] = p1[4]; p1[4] = null;
  const target = { boardName: 'p1Board', index: 3, tile: p1[3] };
  let applied = applyPayloadToTarget({ action: 'damage', value: 5 }, target, null, boards);
  assert.equal(applied.amount, 2);
  assert.equal(p1[0].currentHealth, 10);
  assert.equal(p1[3].currentHealth, 28);
  p1[0]._dead = true;
  applied = applyPayloadToTarget({ action: 'damage', value: 5 }, target, null, boards);
  assert.equal(applied.amount, 5);
  assert.equal(p1[0].currentHealth, 10);
  p1[0]._dead = false;
  p1[0].hero._instanceId = 'different-golem';
  applied = applyPayloadToTarget({ action: 'damage', value: 5 }, target, null, boards);
  assert.equal(applied.amount, 5);
});

test('Soul Link shares round-start damage with its applier', async () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(golem);
  p1[3] = tile(dummy, { effects: [EFFECTS.Poison] });
  p2[0] = tile(dummy);
  applyEffectsToTile(p1[3], [EFFECTS.SoulLink], null, { boardName: 'p1Board', index: 4, tile: p1[4] });
  const result = await run(p1, p2);
  assert.equal(result.p1Board[3].currentHealth, 29);
  assert.equal(result.p1Board[4].currentHealth, 12);
});

test('Battle Orders excludes caster and random attacks cover exact requested ranges', () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(hero('kingID')); p1[0] = tile(dummy); p1[8] = tile(dummy); p2[0] = tile(dummy);
  const boards = { p1Board: p1, p2Board: p2 };
  const caster = { boardName: 'p1Board', index: 4, tile: p1[4] };
  assert.deepEqual(new Set(resolveTargets(SPELLS.battleOrders.spec.targets, caster, boards).map(t => t.index)), new Set([0, 8]));
  assert.equal(SPELLS.battleOrders.spec.post.deltaEnergy, 1);
  assert.equal(SPELLS.enchantStamina.spec.formula.value, 1);
  assert.equal(SPELLS.enchantStamina.animation, 'Healing_2x2_4frames');
  const random = Math.random;
  try {
    for (const [id, expected] of [['experimentalToxin', [2, 3, 4, 5]], ['rngSlash', [4, 5, 6]]]) {
      const outcomes = [];
      for (let i = 0; i < expected.length; i++) {
        Math.random = () => (i + 0.1) / expected.length;
        outcomes.push(buildPayloadFromSpec(SPELLS[id].spec, caster, boards).perTargetPayloads[0].value);
      }
      assert.deepEqual(outcomes, expected);
    }
  } finally { Math.random = random; }
});

test('Clobber attacks the slowest enemy and Eat Brains drains a column', async () => {
  const p1 = board(), p2 = board();
  p1[2] = tile(zombie);
  p2[0] = tile({ ...dummy, speed: 2 }, { currentEnergy: 5 });
  p2[1] = tile({ ...dummy, speed: 1 }, { currentEnergy: 5 });
  p2[3] = tile({ ...dummy, speed: 3 }, { currentEnergy: 5 });
  let result = await run(p1, p2, { fullRound: true });
  assert.equal(result.p2Board[1].currentHealth, 25);
  assert.equal(result.p2Board[0].currentHealth, 30);

  p1[2] = null;
  p1[1] = tile(zombie, { currentEnergy: 2 });
  result = await run(p1, p2, { fullRound: true });
  assert.equal(result.p2Board[0].currentEnergy, 5);
  assert.equal(result.p2Board[1].currentEnergy, 4);
  assert.equal(result.p2Board[3].currentEnergy, 8);
});

test('Battle Orders grants energy to other allies in a real cast', async () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(hero('kingID'), { currentEnergy: 3 });
  p1[0] = tile(dummy);
  p1[8] = tile(dummy);
  p2[0] = tile(dummy);
  const result = await run(p1, p2, { fullRound: true });
  assert.equal(result.p1Board[4].currentEnergy, 0);
  assert.equal(result.p1Board[0].currentEnergy, 2);
  assert.equal(result.p1Board[8].currentEnergy, 2);
});

test('Enchant Stamina heals its target and applies Regen', async () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(hero('enchantressID'), { effects: [{ name: 'Existing', kind: 'buff' }] });
  p1[3] = tile(dummy, { currentHealth: 10 });
  p2[0] = tile(dummy);
  const result = await run(p1, p2, { fullRound: true });
  assert.equal(result.p1Board[3].currentHealth, 11);
  assert.ok(result.p1Board[3].effects.some(effect => effect.name === 'Regen'));
});

test('Disease casts on its owner and pulses on the following round', async () => {
  const p1 = board(), p2 = board();
  p1[0] = tile(zombie);
  p2[0] = tile(dummy);
  p2[3] = tile({ ...dummy, id: 'enemy2' });
  p2[8] = tile({ ...dummy, id: 'enemy3' });
  const first = await run(p1, p2, { fullRound: true });
  assert.ok(first.p1Board[0].effects.some(effect => effect.name === 'Disease'));
  assert.equal(first.p2Board[0].currentHealth, 30);
  const second = await run(first.p1Board, first.p2Board);
  assert.equal([0, 3, 8].filter(i => second.p2Board[i].currentHealth === 29).length, 2);
});

test('Soul Link cast shares a subsequent enemy spell after armor', async () => {
  const p1 = board(), p2 = board();
  p1[4] = tile(golem);
  p1[3] = tile({ ...dummy, armor: 1 });
  p2[0] = tile({
    ...dummy, id: 'attacker', speed: 1,
    spells: { front: { id: 'slash', cost: 1, casts: 1 } }
  });

  const result = await run(p1, p2, { fullRound: true });
  assert.ok(result.p1Board[3].effects.some(effect => effect.name === 'Soul Link'));
  assert.equal(result.p1Board[3].currentHealth, 28);
  assert.equal(result.p1Board[4].currentHealth, 11);
});

test('Soul Link shares basic attacks and does not mitigate redirected damage twice', () => {
  const p1 = board();
  p1[0] = tile({ ...golem, _towerVoidShield: 10 });
  p1[3] = tile(dummy);
  const boards = { p1Board: p1 };
  applyEffectsToTile(p1[3], [EFFECTS.SoulLink], null, { boardName: 'p1Board', index: 0, tile: p1[0] });
  const result = applyPayloadToTarget({ action: 'damage', value: 5, post: { bypassTriggers: true } }, { boardName: 'p1Board', index: 3, tile: p1[3] }, null, boards);
  assert.equal(result.amount, 2);
  assert.equal(p1[0].currentHealth, 10);
});

test('Soul Link splits final damage after shield and incoming damage modifiers', async () => {
  const p1 = board(), p2 = board();
  p1[4] = tile({ ...golem, _towerVoidShield: 10 });
  p1[3] = tile({ ...dummy, armor: 1 }, { effects: [EFFECTS.Enraged, { name: 'Void Shield' }] });
  p2[0] = tile({
    ...dummy, id: 'attacker', speed: 1,
    spells: { front: { id: 'slash', cost: 1, casts: 1 } }
  });
  const result = await run(p1, p2, { fullRound: true });
  assert.equal(result.p1Board[3].currentHealth, 28);
  assert.equal(result.p1Board[4].currentHealth, 11);
});

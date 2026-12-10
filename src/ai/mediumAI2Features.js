import { HEROES } from '../heroes.js';
import { getSpellById } from '../spells.js';
import { columnIndicesForBoard, indexToRow, resolveTargets } from '../targeting.js';

const HERO_BY_ID = new Map(HEROES.map((hero) => [hero.id, hero]));

export const getMediumAI2HeroEcv = (hero) => {
  const health = Math.max(0, Number(hero.currentHealth ?? hero.health ?? 0));
  const armor = Math.max(0, Number(hero.currentArmor ?? hero.armor ?? 0));
  return Math.sqrt(health * (health + armor * 6));
};

export const getMediumAI2RosterEcv = (roster) => roster.reduce((total, entry) => {
  const parsed = parseRosterEntry(entry);
  const hero = parsed && HERO_BY_ID.get(parsed.heroId);
  if (!hero) throw new Error(`Unknown MediumAI2 roster entry: ${entry}`);
  return total + getMediumAI2HeroEcv(hero);
}, 0);

const parseRosterEntry = (entry) => {
  const match = /^(.+)@([mr])(\d+)$/.exec(String(entry || ''));
  if (!match) return null;
  return { heroId: match[1], type: match[2] === 'm' ? 'main' : 'reserve', index: Number(match[3]) };
};

const parseSlot = (slot) => {
  const match = /^(main|reserve):(\d+)$/.exec(String(slot || ''));
  if (!match) return null;
  return { type: match[1], index: Number(match[2]) };
};

const sideForRecord = (record) => record?.side === 'player1' ? 'p1' : 'p2';
const enemySide = (side) => side === 'p1' ? 'p2' : 'p1';

const getColumn = (index, side) => [0, 1, 2].find((column) => (
  columnIndicesForBoard(column, side).includes(index)
));

const count = (entries, predicate) => entries.filter(predicate).length;

const AREA_TARGET_TYPES = new Set([
  'column', 'projectilePlus1', 'adjacent', 'adjacentToSelf', 'nearestToLastTarget',
  'frontRow', 'frontTwoRows', 'middleRow', 'backRow', 'frontmostRowWithHero',
  'backmostRowWithHero', 'rowWithHighestSumArmor', 'rowContainingHighestArmor',
  'rowContainingLowestArmor', 'rowWithMostHeroes', 'gridWithMostHeroes', 'cornerTiles',
]);
const RESOLVABLE_TARGET_TYPES = new Set([
  ...AREA_TARGET_TYPES, 'board', 'self', 'lastResolvedTarget', 'projectile', 'nearest',
  'highestEnergy', 'lowestEnergy', 'highestSpeed', 'lowestSpeed', 'highestSpeedLeastEffects',
  'leastSpeedAndArmor', 'highestArmor', 'mostArmor', 'highestHealth', 'lowestHealth',
  'leastHealth', 'leastArmor', 'furthest', 'reverseBook', 'mostBuffs', 'mostDebuffs',
  'mostMissingHealth', 'mostEffectName', 'mostBurns', 'mostPoisonEffects', 'leastEffects',
  'leastVoidShields', 'slowestInBackmostRow',
]);

const openingTargetFeatures = (hero, spell, slot, ownSide, allies, enemies, firstTurnCastable) => {
  const definition = getSpellById(spell?.id || spell?.spell);
  const targets = definition?.spec?.targets || [];
  if (!targets.length || targets.some((target) => (
    !target || !RESOLVABLE_TARGET_TYPES.has(target.type || 'projectile')
  ))) return {};

  const targetsForSide = (side) => targets.filter((target) => (
    target.type !== 'self' && (target.side || 'enemy') === side
  ));
  const enemyTargets = targetsForSide('enemy');
  const allyTargets = targetsForSide('ally');
  const isArea = (descriptors) => descriptors.some((target) => (
    AREA_TARGET_TYPES.has(target.type) || Number(target.max || 0) > 1
  )) || descriptors.filter((target) => target.type !== 'lastResolvedTarget').length > 1;
  const hasArea = isArea(enemyTargets) || isArea(allyTargets);
  const singleProjectile = !hasArea && firstTurnCastable
    && enemyTargets.some((target) => (target.type || 'projectile') === 'projectile');
  if (!hasArea && !singleProjectile) return {};

  const makeBoard = (entries) => {
    const board = Array(9).fill(null);
    entries.filter((entry) => entry.type === 'main').forEach((entry) => {
      board[entry.index] = { hero: HERO_BY_ID.get(entry.heroId) || { id: entry.heroId } };
    });
    return board;
  };
  const ownBoard = makeBoard(allies);
  const enemyBoard = makeBoard(enemies);
  ownBoard[slot.index] = { hero };
  const boards = ownSide === 'p1'
    ? { p1Board: ownBoard, p2Board: enemyBoard }
    : { p1Board: enemyBoard, p2Board: ownBoard };
  const resolved = resolveTargets(targets, {
    boardName: ownSide, index: slot.index, tile: ownBoard[slot.index],
  }, boards, null, { bypassTriggers: !!definition.spec.post?.bypassTriggers });
  const countTargets = (side) => new Set(resolved.filter((target) => target.board === side)
    .map((target) => target.index)).size;
  const features = {};
  if (singleProjectile) {
    features.firstTurnProjectileTargetAvailable = countTargets(enemySide(ownSide)) > 0 ? 1 : 0;
  }
  if (hasArea) {
    const spellId = spell.id || spell.spell;
    const readiness = firstTurnCastable ? 'ready' : 'notReady';
    if (enemyTargets.length && !enemyTargets.some((target) => target.type === 'board')) {
      features[`openingAoeEnemyTargets:${spellId}:${readiness}`] = countTargets(enemySide(ownSide));
    }
    if (allyTargets.length && !allyTargets.some((target) => target.type === 'board')) {
      features[`openingAoeAllyTargets:${spellId}:${readiness}`] = countTargets(ownSide);
    }
  }
  return features;
};

export const extractMediumAI2PositionFeatures = (record) => {
  const slot = parseSlot(record?.startingSlot);
  if (!slot) return {};
  const ownSide = sideForRecord(record);
  const opposingSide = enemySide(ownSide);
  const allies = (record?.allies || []).map(parseRosterEntry).filter(Boolean);
  const enemies = (record?.enemies || []).map(parseRosterEntry).filter(Boolean);
  const hero = HERO_BY_ID.get(record?.heroId);
  const row = slot.type === 'main' ? indexToRow(slot.index, ownSide) : null;
  const column = slot.type === 'main' ? getColumn(slot.index, ownSide) : null;
  const targetColumn = column == null ? null : 2 - column;
  const targetRow = row;
  const spellRow = row === 0 ? 'front' : row === 1 ? 'middle' : row === 2 ? 'back' : null;
  const spell = spellRow ? hero?.spells?.[spellRow] : null;
  const firstTurnCastable = spell
    ? Number(hero?.currentEnergy ?? hero?.energy ?? 0) + Number(hero?.currentSpeed ?? hero?.speed ?? 0) >= Number(spell.cost || 0)
    : false;

  const allyMain = allies.filter((entry) => entry.type === 'main');
  const enemyMain = enemies.filter((entry) => entry.type === 'main');
  const targetFeatures = slot.type === 'main'
    ? openingTargetFeatures(hero, spell, slot, ownSide, allies, enemies, firstTurnCastable)
    : {};
  return {
    allyMainCount: allyMain.length,
    enemyMainCount: enemyMain.length,
    allyReserveCount: count(allies, (entry) => entry.type === 'reserve'),
    enemyReserveCount: count(enemies, (entry) => entry.type === 'reserve'),
    allyColumnCount: column === null ? 0 : count(allyMain, (entry) => getColumn(entry.index, ownSide) === column),
    enemyTargetColumnCount: targetColumn === null ? 0 : count(enemyMain, (entry) => getColumn(entry.index, opposingSide) === targetColumn),
    allyRowCount: row === null ? 0 : count(allyMain, (entry) => indexToRow(entry.index, ownSide) === row),
    enemyTargetRowCount: targetRow === null ? 0 : count(enemyMain, (entry) => indexToRow(entry.index, opposingSide) === targetRow),
    firstTurnCastable: firstTurnCastable ? 1 : 0,
    ...targetFeatures,
  };
};

export const getMediumAI2FeatureKeys = (features) => Object.entries(features || [])
  .filter(([, value]) => Number.isFinite(Number(value)))
  .map(([name, value]) => `${name}:${Number(value)}`);

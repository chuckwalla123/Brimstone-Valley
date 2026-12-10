import { indexToRow } from './targeting.js';
import { getSpellById } from './spells.js';
import { buildPayloadFromSpec } from './spell.js';

export function resolveDraftSpellPreview({ hero, side, index, boards, gameMode, enemiesKnown = true }) {
  const row = ['front', 'middle', 'back'][indexToRow(index, side)];
  const spell = getSpellById(hero?.spells?.[row]?.id);
  if (!spell?.spec) return null;

  const snapshot = {
    p1Board: (boards.p1Board || []).slice(),
    p2Board: (boards.p2Board || []).slice(),
    p3Board: (boards.p3Board || []).slice(),
  };
  const board = snapshot[`${side}Board`];
  if (!board || !board[index]) return null;
  board[index] = { ...board[index], hero };
  const caster = { boardName: `${side}Board`, index, tile: board[index] };
  const descriptors = spell.spec.targets || [];
  const isEnemy = d => d && d.type !== 'self' && (d.side || 'enemy') === 'enemy';
  const enemy = descriptors.map((desc, index) => ({ desc, index })).filter(item => isEnemy(item.desc));
  const other = descriptors.map((desc, index) => ({ desc, index })).filter(item => item.desc && !isEnemy(item.desc));
  const targets = [];
  const primaryTargets = [];
  const secondaryTargets = [];
  const append = (items, options = {}) => {
    if (!items.length) return;
    const payload = buildPayloadFromSpec({ ...spell.spec, targets: items.map(item => item.desc) }, caster, snapshot, null, options);
    const seenByBoard = new Map();
    payload.targets.forEach((target, i) => {
      if (!target) return;
      const descriptor = items[payload._descriptorIndexForTarget?.[i]];
      if (!descriptor) return;
      const count = seenByBoard.get(target.board) || 0;
      const secondary = spell.animationSecondary && !spell.secondaryAnimationOnPhaseOnly
        && (descriptor.index > 0 || (descriptor.desc.type === 'projectilePlus1' && count > 0));
      seenByBoard.set(target.board, count + 1);
      targets.push(target);
      (secondary ? secondaryTargets : primaryTargets).push(target);
    });
  };
  if (!enemiesKnown) {
    append(other);
  } else if (gameMode === 'ffa3') {
    append(other, { forceAllySide: side });
    for (const enemySide of ['p1', 'p2', 'p3']) {
      if (enemySide !== side && snapshot[`${enemySide}Board`].some(tile => tile?.hero && !tile._dead)) {
        append(enemy, { forceEnemySide: enemySide });
      }
    }
  } else {
    append(descriptors.map((desc, index) => ({ desc, index })).filter(item => item.desc));
  }
  return { spell, targets, primaryTargets, secondaryTargets, enemyTargetsUnavailable: !enemiesKnown && enemy.length > 0 };
}

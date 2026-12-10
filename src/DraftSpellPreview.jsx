import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useAnimations from './animations/useAnimations';
import { SPELL_CONFIG } from './spellConfigs';
import { columnIndicesForBoard, indexToColumn, indexToRow } from './targeting';
import getAssetPath from './utils/assetPath';
import { resolveDraftSpellPreview } from './draftSpellPreview.js';

const ROW_TYPES = new Set([
  'rowContainingHighestArmor', 'rowContainingLowestArmor', 'frontmostRowWithHero',
  'backmostRowWithHero', 'frontTwoRows', 'backRow', 'rowWithHighestSumArmor', 'rowWithMostHeroes'
]);

function center(side, index) {
  const element = document.querySelector(`[data-draft-preview-token="${side}:${index}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2 + window.scrollX, y: rect.top + rect.height / 2 + window.scrollY };
}

export default function DraftSpellPreview({ preview, boards, gameMode, enemiesKnown = true }) {
  const { play, remove } = useAnimations();
  const latest = useRef({ boards, gameMode, enemiesKnown });
  latest.current = { boards, gameMode, enemiesKnown };
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    if (!preview) return undefined;
    const activeAnimations = new Set();
    let noticeTimer;
    const run = () => {
      const { hero, side, index } = preview;
      const result = resolveDraftSpellPreview({ hero, side, index, ...latest.current });
      if (!result) return;
      const { spell, targets, primaryTargets, secondaryTargets, enemyTargetsUnavailable } = result;
      const caster = center(side, index);
      if (!caster) return;
      setNotice(null);
      if (enemyTargetsUnavailable || targets.length === 0) {
        setNotice({ point: caster, text: enemyTargetsUnavailable ? 'Enemy targets unavailable' : 'MISS' });
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => setNotice(null), 1400);
      }
      if (!spell.animation || targets.length === 0) return;
      const config = SPELL_CONFIG[spell.animation];
      if (!config) {
        console.warn(`Missing animation configuration for draft preview: ${spell.animation}`);
        return;
      }
      const scale = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
      const casterScale = spell.animationScaleToCaster
        ? Math.max(1, Number(hero.spriteScale || 1)) * Math.max(0.1, Number(spell.animationScaleMultiplier || 1))
        : 1;
      const props = {
        sprite: getAssetPath(config.file), frames: config.frames, cols: config.cols, rows: config.rows,
        size: Math.round((config.maxDisplaySize || 96) * scale * casterScale)
      };
      const origin = {
        x: caster.x + Number(spell.animationAnchorNudgeX || 0),
        y: caster.y + Number(spell.animationAnchorNudgeY || 0)
      };
      const duration = Number(spell.spec.animationMs || 1200);
      const emit = (from, to, animationProps = props, name = spell.animation) => {
        if (!from || !to) return;
        const key = play({ name, from, to, duration, props: animationProps });
        if (key != null) activeAnimations.add(key);
      };
      const types = (spell.animationSecondary ? [spell.spec.targets?.[0]] : spell.spec.targets || []).map(d => d?.type);
      const sides = [...new Set(primaryTargets.map(target => target.board))];
      if (types.includes('board')) {
        for (const targetSide of sides) {
          const first = center(targetSide, 0);
          const last = center(targetSide, 8);
          if (!first || !last) continue;
          const mid = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
          const boardProps = spell.animationBoardCenterSingle ? props : {
            ...props, size: Math.max(Math.abs(last.x - first.x), Math.abs(last.y - first.y)) + 100 * scale
          };
          emit(spell.animationBoardTravel ? origin : mid, mid, boardProps);
        }
      } else if (types.some(type => ROW_TYPES.has(type))) {
        for (const targetSide of sides) {
          const firstTarget = primaryTargets.find(target => target.board === targetSide);
          const row = indexToRow(firstTarget.index, targetSide);
          const anchors = Array.from({ length: 9 }, (_, i) => i)
            .filter(i => indexToRow(i, targetSide) === row)
            .map(i => center(targetSide, i)).filter(Boolean)
            .sort((a, b) => b.y - a.y || a.x - b.x);
          if (anchors.length) emit(anchors[0], anchors[anchors.length - 1]);
        }
      } else if (types.includes('column')) {
        for (const targetSide of sides) {
          const firstTarget = primaryTargets.find(target => target.board === targetSide);
          const col = indexToColumn(firstTarget.index, targetSide);
          const anchors = columnIndicesForBoard(col, targetSide).map(i => center(targetSide, i)).filter(Boolean);
          if (!anchors.length) continue;
          const first = anchors[0];
          const last = anchors[anchors.length - 1];
          const dx = origin.x - first.x;
          const dy = origin.y - first.y;
          const distance = Math.hypot(dx, dy) || 1;
          emit({ x: first.x + dx / distance * 120, y: first.y + dy / distance * 120 }, last);
        }
      } else {
        const seen = new Set();
        for (const target of primaryTargets) {
          const token = `${target.board}:${target.index}`;
          if (seen.has(token)) continue;
          seen.add(token);
          const destination = center(target.board, target.index);
          const inplace = spell.animationPlacement === 'inplace' || spell.spec.formula?.type === 'heal';
          emit(inplace ? destination : origin, destination);
        }
      }
      if (secondaryTargets.length && spell.animationSecondary) {
        const secondaryConfig = SPELL_CONFIG[spell.animationSecondary];
        if (!secondaryConfig) {
          console.warn(`Missing secondary animation configuration for draft preview: ${spell.animationSecondary}`);
        } else {
          const secondaryProps = {
            sprite: getAssetPath(secondaryConfig.file), frames: secondaryConfig.frames,
            cols: secondaryConfig.cols, rows: secondaryConfig.rows,
            size: Math.round((secondaryConfig.maxDisplaySize || 96) * scale)
          };
          for (const target of secondaryTargets) {
            const destination = center(target.board, target.index);
            emit(destination, destination, secondaryProps, spell.animationSecondary);
          }
        }
      }
    };
    run();
    const interval = setInterval(run, 5000);
    return () => {
      clearInterval(interval);
      clearTimeout(noticeTimer);
      activeAnimations.forEach(remove);
      setNotice(null);
    };
  }, [preview, play, remove]);

  if (!notice) return null;
  return createPortal(
    <div className="bp-float" style={{
      position: 'absolute', left: notice.point.x, top: notice.point.y,
      color: '#cfd8dc', zIndex: 1001, whiteSpace: 'nowrap'
    }}>{notice.text}</div>,
    document.body
  );
}

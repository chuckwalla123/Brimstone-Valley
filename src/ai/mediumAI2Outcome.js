import { HEROES } from '../heroes.js';
import { indexToRow } from '../targeting.js';

const HERO_BY_ID = new Map(HEROES.filter((hero) => hero && hero.draftable !== false)
  .map((hero) => [hero.id, hero]));
const PRIOR_GAMES = 50;
const ITERATIONS = 200;
const LEARNING_RATE = 0.5;
const MAX_ADJUSTMENT = 8;

const rosterFeatures = (state) => {
  const features = new Map();
  const add = (key, value) => features.set(key, (features.get(key) || 0) + value);
  const sides = ['player1', 'player2'].map((side) => {
    const prefix = side === 'player1' ? 'p1' : 'p2';
    const sign = side === 'player1' ? -1 : 1;
    const entries = [
      ...state[`${prefix}Main`].flatMap((tile, index) => tile?.hero
        ? [{ hero: tile.hero.id, row: indexToRow(index, prefix) }] : []),
      ...state[`${prefix}Reserve`].flatMap((tile) => tile?.hero
        ? [{ hero: tile.hero.id, row: 'reserve' }] : []),
    ];
    for (const entry of entries) {
      add(`hero|${entry.hero}`, sign / Math.sqrt(14));
      add(`row|${entry.hero}|${entry.row}`, sign / Math.sqrt(14));
    }
    for (let first = 0; first < entries.length; first += 1) {
      for (let second = first + 1; second < entries.length; second += 1) {
        const pair = [entries[first].hero, entries[second].hero].sort();
        add(`ally|${pair[0]}|${pair[1]}`, sign / Math.sqrt(42));
      }
    }
    return entries;
  });
  for (const first of sides[0]) {
    for (const second of sides[1]) {
      const pair = [first.hero, second.hero].sort();
      add(`enemy|${pair[0]}|${pair[1]}`, (second.hero === pair[0] ? 1 : -1) / 7);
    }
  }
  return features;
};

const stateFromGame = (game, gameIndex) => {
  if (!game?.players || new Set(Object.values(game.players)).size !== 2
    || !['medium', 'medium2'].every((name) => Object.values(game.players).includes(name))) {
    throw new Error(`Invalid match-training players at game ${gameIndex}`);
  }
  const state = {
    p1Main: Array.from({ length: 9 }, () => ({ hero: null })),
    p1Reserve: Array.from({ length: 2 }, () => ({ hero: null })),
    p2Main: Array.from({ length: 9 }, () => ({ hero: null })),
    p2Reserve: Array.from({ length: 2 }, () => ({ hero: null })),
  };
  const used = new Set();
  for (const [player, prefix] of [['player1', 'p1'], ['player2', 'p2']]) {
    const picks = game.picks?.[game.players[player]];
    if (!Array.isArray(picks) || picks.length !== 7) throw new Error(`Invalid match-training roster at game ${gameIndex}`);
    for (const pick of picks) {
      const hero = HERO_BY_ID.get(pick?.hero);
      if (!hero || used.has(hero.id) || !['main', 'reserve'].includes(pick.slotType)
        || !Number.isInteger(pick.slotIndex)) {
        throw new Error(`Invalid match-training pick at game ${gameIndex}`);
      }
      const board = state[`${prefix}${pick.slotType === 'main' ? 'Main' : 'Reserve'}`];
      if (pick.slotIndex < 0 || pick.slotIndex >= board.length || board[pick.slotIndex].hero) {
        throw new Error(`Invalid match-training slot at game ${gameIndex}`);
      }
      used.add(hero.id);
      board[pick.slotIndex] = { hero };
    }
    if (state[`${prefix}Main`].filter((tile) => tile.hero).length !== 5) {
      throw new Error(`Invalid match-training formation at game ${gameIndex}`);
    }
  }
  return state;
};

const sigmoid = (value) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, value))));

export const buildMediumAI2OutcomeModel = (report, scoreBase) => {
  if (report?.options?.opponent !== 'medium2' || !Array.isArray(report.games)) {
    throw new Error('Match training requires a Medium versus MediumAI2 report');
  }
  const samples = [];
  let unfinished = 0;
  report.games.forEach((game, index) => {
    if (game?.outcome === 'unfinished') {
      unfinished += 1;
      return;
    }
    const state = stateFromGame(game, index + 1);
    if (![game.players.player1, game.players.player2, 'draw'].includes(game.outcome)) {
      throw new Error(`Invalid match-training outcome at game ${index + 1}`);
    }
    const margin = scoreBase(state);
    if (!Number.isFinite(margin)) throw new Error(`Invalid ledger score at game ${index + 1}`);
    samples.push({
      margin, features: rosterFeatures(state),
      target: game.outcome === 'draw' ? 0.5 : game.outcome === game.players.player2 ? 1 : 0,
    });
  });
  if (!samples.length) throw new Error('Match training requires at least one finished game');
  const scale = Math.max(10, Math.sqrt(samples.reduce((sum, sample) => sum + sample.margin ** 2, 0) / samples.length));
  if (!Number.isFinite(scale)) throw new Error('Match training produced an invalid ledger scale');
  const regularization = Math.min(1, PRIOR_GAMES / samples.length);
  const weights = new Map();
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const gradients = new Map();
    for (const sample of samples) {
      let correction = 0;
      for (const [key, value] of sample.features) correction += (weights.get(key) || 0) * value;
      const cap = MAX_ADJUSTMENT / scale;
      const logit = sample.margin / scale + Math.max(-cap, Math.min(cap, correction));
      const residual = Math.abs(correction) < cap ? sigmoid(logit) - sample.target : 0;
      for (const [key, value] of sample.features) {
        gradients.set(key, (gradients.get(key) || 0) + residual * value / samples.length);
      }
    }
    for (const [key, gradient] of gradients) {
      const weight = weights.get(key) || 0;
      const updated = weight - LEARNING_RATE * (gradient + regularization * weight);
      if (!Number.isFinite(updated)) throw new Error(`Match training produced an invalid weight: ${key}`);
      weights.set(key, updated);
    }
  }
  return { scale, maxAdjustment: MAX_ADJUSTMENT, weights, games: samples.length, unfinished };
};

export const scoreMediumAI2OutcomeAdjustment = (state, model) => {
  if (!model) return 0;
  const count = (board) => board.filter((tile) => tile?.hero).length;
  if (count(state.p1Main) !== 5 || count(state.p1Reserve) !== 2
    || count(state.p2Main) !== 5 || count(state.p2Reserve) !== 2) return 0;
  let adjustment = 0;
  for (const [key, value] of rosterFeatures(state)) adjustment += (model.weights.get(key) || 0) * value;
  return Math.max(-model.maxAdjustment, Math.min(model.maxAdjustment, model.scale * adjustment));
};

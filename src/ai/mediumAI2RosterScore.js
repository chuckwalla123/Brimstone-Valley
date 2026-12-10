import { scoreMediumAI2StartingValue } from './mediumAI2Scorer.js';
import { getMediumAI2HeroEcv } from './mediumAI2Features.js';
import { scoreMediumAI2OutcomeAdjustment } from './mediumAI2Outcome.js';

export const boardsFor = (state, player) => player === 'player1'
  ? [state.p1Main, state.p1Reserve]
  : [state.p2Main, state.p2Reserve];

export const roster = (state, player) => {
  const [main, reserve] = boardsFor(state, player);
  return [
    ...main.flatMap((tile, index) => tile?.hero ? [`${tile.hero.id}@m${index}`] : []),
    ...reserve.flatMap((tile, index) => tile?.hero ? [`${tile.hero.id}@r${index}`] : []),
  ];
};

export const scoreMediumAI2Roster = (state, model, pool = []) => {
  const rosters = { player1: roster(state, 'player1'), player2: roster(state, 'player2') };
  const availableEcvMean = pool.length
    ? pool.reduce((sum, hero) => sum + getMediumAI2HeroEcv(hero), 0) / pool.length
    : undefined;
  const scoreSide = (player, opponent) => {
    const [main, reserve] = boardsFor(state, player);
    const heroes = [...main, ...reserve].flatMap((tile) => tile?.hero ? [tile.hero] : []);
    const totalEcv = heroes.reduce((sum, hero) => sum + getMediumAI2HeroEcv(hero), 0);
    return [main, reserve].reduce((total, board, boardIndex) => total + board.reduce((sum, tile, slotIndex) => {
      if (!tile?.hero) return sum;
      return sum + scoreMediumAI2StartingValue(model, {
        hero: tile.hero, slotType: boardIndex === 0 ? 'main' : 'reserve', slotIndex,
      }, {
        side: player, allies: rosters[player], enemies: rosters[opponent],
        alliedEcv: totalEcv - getMediumAI2HeroEcv(tile.hero),
        alliedCount: heroes.length - 1,
        availableEcvMean,
      }).meanWorth;
    }, 0), 0);
  };
  return scoreSide('player2', 'player1') - scoreSide('player1', 'player2')
    + scoreMediumAI2OutcomeAdjustment(state, model.outcomeModel);
};

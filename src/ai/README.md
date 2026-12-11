# AI Module

This directory contains all AI opponent logic for single-player mode.

## Structure

```
src/ai/
  ├── index.js           # Main export - getAI(difficulty) function
  ├── superEasyAI.js     # ✅ Implemented - Random decisions
  ├── easyAI.js          # 🚧 TODO - Basic strategic decisions
  ├── mediumAI.js        # Tactical EasyAI wrapper with simulation + synergy
  └── hardAI.js          # 🚧 TODO - Advanced predictive analysis
```

## Usage

```javascript
import { getAI } from './ai';

const ai = getAI('super-easy');
const decision = ai.makeMovementDecision(p2Board, p2ReserveBoard, movement);
```

## AI Interface

Each AI module exports the following functions:

### `makeBanDecision(availableHeroes)`
Returns a hero to ban during the draft phase.
- **Parameters**: `availableHeroes` - Array of heroes that can be banned
- **Returns**: Hero object or null

### `makePickDecision(availableHeroes, playerBoard)`
Returns a hero and slot to pick during the draft phase.
- **Parameters**: 
  - `availableHeroes` - Array of heroes that can be picked
  - `playerBoard` - Current board state
- **Returns**: `{ hero, slotIndex }` or null

### `makeMovementDecision(p2Board, p2ReserveBoard, movement)`
Returns a move decision during the battle movement phase.
- **Parameters**:
  - `p2Board` - P2's main board array
  - `p2ReserveBoard` - P2's reserve board array
  - `movement` - Movement hook object with phase info
- **Returns**: `{ sourceId, destinationId }` or null

### `getThinkingDelay()`
Returns the delay in milliseconds before the AI makes a decision.
- **Returns**: Number (milliseconds)

## Difficulty Levels

### Super Easy (✅ Implemented)
- **Strategy**: Completely random decisions
- **Draft**: Random bans and picks
- **Movement**: Random swaps
- **Thinking Delay**: 1000ms
- **Target Audience**: Complete beginners learning the game

### Easy (🚧 TODO)
- **Strategy**: Basic strategic awareness
- **Draft**: Prefer heroes with higher stats
- **Movement**: Move damaged heroes to reserve, keep healthy heroes forward
- **Thinking Delay**: 800ms
- **Target Audience**: Players familiar with basic mechanics

### Medium
- **Strategy**: EasyAI+ candidate scoring combined with simulations
- **Draft**: Start with the top seven EasyAI+ hero-and-placement candidates with distinct active spells, plus available removal heroes. A bounded beam explores up to 10 draft actions, retaining up to 20 root-diverse states using EasyAI+ and tactical continuation choices, then completes the draft greedily. Simulate up to four opening rounds per distinct roster with a full EasyAI+ movement phase before each round and choose the best worst-case win/ECV result. Simulations run through a bounded worker pool.
- **Movement**: Simulate up to two EasyAI+ moves per hero with distinct destination-row spells. At the first opposing move after each candidate, branch the top three EasyAI+ responses; continue the sequence and up to four battle rounds, prioritizing wins and avoiding losses before comparing ECV. If every simulated score falls within 0.025 and Medium has the final movement action, defer to the full EasyAI+ movement choice so saturated losing forecasts do not produce arbitrary no-ops or minor repositioning.
- **Thinking Delay**: 600ms
- **Target Audience**: Intermediate players

#### Movement diagnostics

To inspect why MediumAI selected a movement candidate, run this once in the
browser developer console before the movement phase:

```js
window.__BRIMSTONE_MEDIUM_AI_DIAGNOSTICS__ = true;
```

The console will then show the exact board and reserve state, each shortlisted
EasyAI+ move, and its simulated MediumAI score. Set the flag to `false` to stop
the diagnostic output.

#### Draft branch diagnostics

To see each retained final draft roster that MediumAI sends to battle simulation,
run this once in the browser developer console before a Player 2 pick:

```js
window.__BRIMSTONE_MEDIUM_AI_DRAFT_DIAGNOSTICS__ = true;
```

The console table includes the candidate’s selected row and every retained
Player 1 and Player 2 roster from the bounded draft beam. Set the flag to
`false` to stop this diagnostic output.

For classic MediumAI2 picks and bans, the same flag prints `[MediumAI2] pick
candidates` or `[MediumAI2] ban candidates` in the main browser console after
the workers finish. Expand the group to see root candidates in ledger ranking
order. The table marks searched candidates, their final ledger search scores
(Player 2 worth minus Player 1 worth, plus any outcome correction), and the selected choice; unsearched
candidates have no final score. A second table shows one representative
completed roster per searched root, not every branch explored. Search statistics include
the total and accepted completed drafts and branches, completed search depth,
branched action indexes, elapsed time, worker count, and whether the time budget
stopped a deeper iteration or left shortlisted roots unsearched. Totals can
include work from an unfinished iteration that
was not used for the final choice; accepted counts include all completed
iterations, not only the final iteration.

#### MediumAI2 data collection

`npm run generate:medium2-data -- --source mixed --games 10 --max-rounds 40 --out medium2-data.json`
`npm run generate:medium2-data -- --source random --games 50 --max-rounds 40 --out medium2-data.json`
`npm run generate:medium2-data -- --source random --games 50 --max-rounds 40 --out medium2-data.json --append`
collects per-hero training records from both random-roster and MediumAI-draft
battles. Each record includes the hero's starting slot, both starting rosters,
realized damage and healing, dynamic effect-removal value, unresolved effect
value, starting ECV, and final ECV. Total worth adds starting ECV (including
for heroes who died) to damage, healing, removal, and unresolved-effect values;
final ECV is reported separately, not added again. Unresolved effect value is
the estimated remaining value of an owned friendly buff or enemy debuff still
on a living hero when collection stops, using the dynamic effect evaluator's
up-to-six-turn horizon. It is an estimate, not realized future damage or healing.
The generator checkpoints the output file periodically. Version 1 and 2 reports
use different accounting and cannot be appended to version 3 reports; generate
a new report instead. Damage and healing by raised skeletons are credited to
their summoner, and damage to summoned units is credited to the attacker.

Older draft-based training games may reflect incorrect Elementalist positional
bonuses. The existing model is not automatically retrained after the fix;
collect fresh games and rebuild the model to replace affected training data.

New random-roster games draw both teams from one shared pool, so a hero cannot
appear on both sides. Appending preserves all existing records, including older
games that may contain mirror picks. To append 500 legal random games to the
existing V3 report, run:

`npm run generate:medium2-data -- --source random --games 500 --out medium2-data-v3.json --append`

#### Experimental match-outcome correction

`npm run generate:medium2-match-training` plays 50 MediumAI2 versus Medium
games and saves a separate `medium2-match-training.json` report. The game count,
seed, and output path can be overridden:

`npm run generate:medium2-match-training -- --games 100 --seed 42 --out another-matches.json`

The command checkpoints after each game and refuses to overwrite an existing
report.

To explicitly include those results when rebuilding the model, run:

`npm run build:medium2 -- --matchups medium2-match-training.json`

The existing V3 ledger file is not changed. The build trains a regularized
win/loss/draw correction using completed rosters, hero rows, allied pairs, and
opposing pairs; unfinished games are excluded. It adds at most eight ledger
points in either direction to a completed draft, and does not change incomplete
draft scores or individual hero values. The correction is experimental: test it
on fresh paired seeds rather than the matches used to train it.

Running `npm run build:medium2` without `--matchups` rebuilds the baseline model
without the correction. Deleting the match report alone does not remove a
correction from an already-built model; rebuild without the option to remove it.

#### Loss diagnostics

`npm run diagnose:medium2-losses -- --out loss-diagnostics.json` replays each
MediumAI2 loss in `medium2-match-training.json` (deterministically, from the
saved picks and seed). It checks the replay reproduces the original result, then
reports per-hero actual versus expected worth, round of death, casts, and own
effects removed by the enemy. It also replays up to `--alternatives` (default 8)
random rearrangements of MediumAI2's heroes whose ledger score is within
`--tolerance` (default 3) of the original, and labels each loss as `formation`,
`formation-partial`, `early-kill`, `effects-removed`, `underperformance-other`,
or `other`. It runs 1 loss at a time by default (`--workers`; higher values use much more memory). Results are appended to `<out>.partial.jsonl` as each loss finishes, and rerunning with the same `--out` resumes from it. Alternatives are the best-scoring of 600 sampled rearrangements; only those within `--tolerance` count toward the cause label. It refuses to overwrite an existing output file. Each replayed battle
takes about a minute, so use `--max-games` for a quick check.

#### Medium 2 formation repair

After the ledger search picks a hero and slot, MediumAI2 re-decides only the slot: up to 4 other same-type slots within 3 ledger points are each completed with EasyAI+ picks and replayed in the Medium draft battle simulation, and the best simulated result wins (ties keep the ledger slot). This targets the formation losses the diagnostics found. Pass `formationRepair: false` in `makePickDecision` options to disable it.

#### Medium 2 experimental draft

Select **Medium 2 (Experimental)** to use a ledger-only classic draft. It
ranks legal hero-and-slot picks and opponent threats, retaining up to 100 root
picks or bans. Pick shortlists include candidates valuable to the
opponent so that the AI can draft a hero to deny it. There is no formation
repair or battle or EasyAI+ movement simulation in this draft.

Each root gets a complete greedy ledger draft. Iterative adversarial search then
expands up to three picks or bans per selected action, maximizing final ledger
advantage for Player 2 and minimizing it for Player 1. For a pick, it first
prioritizes the next opposing pick, then the next action and allied response;
for a ban it starts with the next action. Other actions are added as time
permits. Unexpanded actions are completed greedily. A cheap
ledger-based screen retains every hero's best estimated
placement and ten additional placements before exact roster scoring. A deeper
iteration is used only if it finishes for every searched root, so a timeout
cannot favor candidates examined first. Root candidates run in parallel across
up to eight browser workers, limited by reported hardware concurrency. Each
worker uses a 20-second search budget; startup and result transfer add overhead.
If the budget expires before all roots have a greedy completion, the AI compares
only completed roots at depth zero and logs a warning identifying the reduced
coverage. If no root completes, the search reports an error instead. Diagnostics
show the actual coverage and completed depth. Search is bounded and can miss
counters, especially in early drafts. Movement remains the same as Medium.
Other game modes use Medium's draft.

The model shrinks sparse hero-and-slot results toward hero-row, hero, and
global priors. It also learns capped, sample-shrunk residual adjustments for
specific allied and opposing heroes from complete recorded rosters. These are
correlations in the training data, not proof of a counter or synergy.
Formation adjustments are learned separately per hero, capped
and shrunk toward zero when examples are sparse. For projectile spells with
enough starting energy and speed to cast on turn one, a feature uses combat
targeting rules to indicate whether the starting board has a target; the model
learns its effect on total battle worth rather than applying a fixed penalty.
For non-full-board area spells with resolvable targeting, it also counts distinct
starting-board targets separately for enemies and allies. Those counts are
learned per hero and spell, with separate values for whether the spell can cast
on turn one. Instead of learning each count independently, the model fits an
uncapped, unshrunk linear adjustment per additional target from observed
battle worth, centered on the observed average count. At least two different
counts are needed to learn a trend; the data can yield a negative trend.
These are starting-board estimates, not guarantees of a cast or hit: earlier
actions and effects may change the board. A small or random-only
training set can produce noisy choices; higher predicted worth is not
necessarily a higher win rate. Medium remains available for comparison.

The model also learns a per-hero relationship between battle worth and the
starting ECV of the other six teammates, including reserves. It reconstructs
their ECV from recorded roster IDs and current hero stats; it does not infer
whether a particular teammate can actually intercept an attack. The learned
adjustment is shrunk toward zero for sparse data and capped. During an
incomplete draft, known teammates count fully and empty slots are filled with
the hero's historical average teammate ECV, adjusted by 25% of the difference
between that average and the remaining pool's average ECV. This is an estimate,
not a guarantee that any available hero will remain draftable. Rebuilding from
existing version 3 reports is sufficient; new battle runs are not required.

After generating or appending games, rebuild the model from the repository root:

```powershell
npm run build:medium2
```

By default this reads `medium2-data-v3.json` and updates the model bundled with
the game. To use a different accumulated version 3 report, run
`npm run build:medium2 -- --input your-data.json`. Rebuild/reload the application
afterwards. Invalid or older reports fail the build without replacing the
existing model. The generator's `--append` flag updates a report; it does not
automatically rebuild the model.
Builds recompute formation features from the saved starting rosters, including
for older version 3 records.

EasyAI+ evaluates armor-based damage effects against the actual target's current
armor. Its movement scorer estimates up to three future pulses, capped by the
target's current health; target-dependent damage is not counted again in the
generic effect-pressure profile.

EasyAI uses calibrated resolved effect values. EasyAI+ instead evaluates effect
diagnostic equations with live target ECV, expected survival, and row spell-value
context; this includes valuing stolen buffs as both an enemy removal and a caster gain.

EasyAI+ resolves Gryphon and Zombie spell targets with the combat targeting
rules for draft picks and movement. Disease is valued as up to six rounds of damage to its currently
selected enemies, capped by each enemy's current health; armor does not reduce
its flat damage. Active Disease is scored only on the main board. Cannibalize
is worth one health per existing main-board corpse, counted once; if both sides
have a Zombie, the evaluator treats the unknown priority as an even contest.

### Medium vs. EasyAI+ benchmark

From the repository root, run `npm run simulate:medium-vs-easyplus -- --games 10`.
Change `10` to the desired game count. The command plays full classic games without
animation or AI thinking delays. Medium always plays as Player 2; EasyAI+ plays as
Player 1 using mirrored decisions, so the results are not side-balanced.

Optional arguments: `--seed 20261107` sets the starting seed, `--max-rounds 60`
sets the battle-round limit, and `--out results.json` saves a detailed JSON report.
Games that reach the round limit without a winner are reported as unfinished.

### Tower mini-boss spell simulations

Run `npm run simulate:tower-bosses -- --games 10 --seed 42` to play seeded
headless battles against each floor 5–30 mini-boss. `--games` is per boss;
`--level 15` and `--boss boss_dragon_elder` optionally select a floor or boss.
`--max-rounds 30` caps each battle, and `--out results.json` writes a JSON report
without overwriting an existing file.

Each game uses five randomly selected heroes with one random tower augment per
previous level, rolled at that reward level and distributed within the
then-current per-hero cap. Bosses use their configured fixed and level-weighted
random augments. Both sides use EasyAI+ movement, with a random starting board;
these are sampled AI-versus-AI scenarios, not a reconstruction of a player run.
The report lists each team's augment rolls and, for every boss row, the rounds
with casts available, rounds affordable based on current energy plus speed,
rounds selected, and actual cast events. Affordability does not predict
mid-round energy changes. Selection includes the randomly assigned opening row,
and does not guarantee a cast.

### Medium vs. MediumAI2 benchmark

From the repository root, run `npm run simulate:medium-vs-medium2` for 50
classic games. Each pair uses the same seeded 30-hero draft pool with the AIs
on opposite sides. Both AIs draft and use Medium movement; Player 1 decisions
are mirrored into the AI's Player 2 perspective. The JSON report records
individual games and win counts and is updated after each completed game.
Games that reach the round limit are unfinished, not draws.

The command writes `medium-vs-medium2-results.json` and refuses to overwrite an
existing report. For a different run, use for example
`npm run simulate:medium-vs-medium2 -- --games 2 --seed 42 --max-rounds 60 --out another-results.json`.
Even game counts balance the sides. The seed fixes each draft pool, but
time-limited parallel searches may vary between runs. This benchmark can take a
long time.
npm run simulate:medium-vs-medium2 -- --games 100 --seed 777 --out repair-test.json
### Hard (🚧 TODO)
- **Strategy**: Advanced predictive analysis
- **Draft**: Meta-game awareness, ban counters, synergy analysis
- **Movement**: Predict opponent moves, multi-turn planning
- **Thinking Delay**: 400ms
- **Target Audience**: Experienced players seeking challenge

## Integration Points

### DraftBoard.jsx
```javascript
import { getAI } from './ai';

useEffect(() => {
  if (aiDifficulty && currentAction.player === 'player2') {
    const ai = getAI(aiDifficulty);
    const decision = currentAction.type === 'ban' 
      ? ai.makeBanDecision(availableHeroes)
      : ai.makePickDecision(availableHeroes, player2Board);
    // Execute decision...
  }
}, [aiDifficulty, currentAction]);
```

### BattlePhase.jsx
```javascript
import { getAI } from './ai';

useEffect(() => {
  if (aiDifficulty && gameState === 'movement') {
    const ai = getAI(aiDifficulty);
    const decision = ai.makeMovementDecision(p2Board, p2ReserveBoard, movement);
    if (decision) {
      movement.handleSwapById(decision.sourceId, decision.destinationId);
    }
  }
}, [aiDifficulty, gameState, movement]);
```

## Development Roadmap

1. **Phase 1** (✅ Complete): Super Easy AI - Random decisions
2. **Phase 2** (Next): Easy AI - Basic strategic decisions
3. **Phase 3**: Medium AI - Tactical synergy-based decisions
4. **Phase 4**: Hard AI - Advanced predictive AI

Each phase builds on the previous, with increasing complexity in decision-making algorithms.

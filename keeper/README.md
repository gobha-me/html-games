# Keeper

Keep the light on Skerry Rock through a black, fog-bound night. The Teeth stay
fixed on the north-east chart; a trawler approaches seeded hazards, followed
by seeded trawler and coaster traffic. Find endangered ships with the beam
and broadcast the horn early enough for
their crews to turn away. Failure stays with you until morning.

## How to play

Open `keeper/` from the arcade using a static server at the repository root.
Select **Take the watch**. The first watch lasts three real minutes; the
unwarned trawler reaches the seeded hazards after its warning window. The
default 12-second sweep guarantees at least four passes before the last safe
warning time.
Slowing or holding deliberately trades those chances for attention elsewhere.

- **← / A**, **→ / D**: slow / accelerate clockwise rotation (30–6 seconds
  per revolution; default 12). Release to keep the selected speed.
- **Space**, held: clutch the lens on its current bearing.
- **H**, held: sound the broadcast horn. Every ship in fog-limited audible
  range hears it, even off-beam. Endangered captains turn after a seeded crew
  delay; safe ships hold course. Last-second warnings can still end in a wreck.
- **K**, keyed: flash the directed signal lamp at the vessel in the beam.
  Short presses are dots, long presses dashes; the live strip decodes your
  keying. Leave 3 dot-units between letters and 7 to send. `WHAT` and `STEER`
  wait for a second word. `ROCKS` warns only the lit ship, without a trust
  penalty. Ships blink replies at 8 WPM; **?** offers 5 WPM and an optional
  alphabet reference card. Hold Space to keep the recipient lit until sending.
- **Esc / P**: pause. **?**: controls. Focus loss also pauses and releases keys.
- **L**: open / close the keeper’s paper log, including from the title or dawn
  card to review saved pages. The watch pauses while it is open. Choose an
  observed vessel and an optional preset note, then **Enter in the log**.
  Time and current beam bearing are automatic. **Esc / P** also closes the page;
  returning to a paused card keeps the watch paused. Horn, lamp and steering
  presses are ignored while writing; release and press again after closing.
- **Mute horn** silences audio without changing the warning mechanic.

Controls appear on the title card and briefly over the watch (eight seconds,
or until first input), as well as the persistent bottom bar and **?** card.

The faint dotted marks are the keeper's chart, not visible rocks. A ship's hull
is visible only in the cone or a fading 1.5-second remembered image. Running
lights can show within half the fog reach. False alarms reduce captain trust,
slowing reactions and making warnings less likely to be followed. Each press
is one broadcast; holding sustains the sound without warning newly arriving
ships. Only a reef impact within 120 seconds counts as danger. Trust recovers
by 1% per simulated second. The fourth blast in under 20 seconds makes skippers
ignore horns for 30 seconds; ignored blasts also erode trust and do not extend
that window. Expanding rings show each blast even when muted; dashed, dim rings
mean it was ignored. The HUD shows current skipper trust. The Morse
lamp addresses only the vessel lit when the message finishes.

In scripted encounters, dark launches slow in the beam and flee after more
than three continuous seconds of light. A lifeboat repeats `SOS`: illuminate
it and send `K`, `R` or `AR` while keeping it in the beam to rescue it. Any
lit tick resets its 24-second loss timer; light alone does not complete rescue.
A coaster may ask `WHAT LIGHT` after one continuous second in the beam;
answer `SKR` for its `R` acknowledgement.

## Tech

Vanilla HTML/CSS/ES modules, Canvas 2D, a pure deterministic seeded simulation,
and a synthesized WebAudio horn. No build step or runtime dependencies.
Respects reduced motion by stopping fog drift. Designed for desktop ≥1280×720.

From `keeper/` (Node ^22.22 or ≥24.8):

```sh
npm ci
npm run lint
npm run test:coverage
npx playwright install chromium
npm run test:e2e
```

Playwright serves the repository root with `python3 -m http.server` on port
8124. Its explicit `?e2e=1` mode, only under browser automation, exposes
`window.__keeper` with read-only seed/state snapshots and a simulation advance
helper. It does not exist during normal play. Tests use real keyboard input;
the helper compresses the wait for dawn without altering the course or outcome.

## Status

Issue #108: first playable, one trawler / one three-minute watch. Start, pause,
controls, restart, safe/wrecked dawn summary, and a versioned last-watch record
in localStorage. Invalid or inaccessible storage never prevents play. In-progress
resume, additional nights, and ambient
wind/sea audio belong to later milestones. The full design is in
[docs/DESIGN.md](docs/DESIGN.md); this milestone intentionally shortens the night.
Issue #118 adds pure sweep-budget helpers, schedule rejection on load/start,
a retuned radial trawler and a fast-ship engine-cue stub for #115. The five
night pass minima are defined; additional nights and engine audio remain future work.
Issue #120 adds deterministic rudder/Nomoto hull physics, broadcast horns for
the fleet, physical PONR budgeting, and smooth rendered turns. Four hull types
are tuned and tested.
Issue #109 completes the foghorn trust/recovery and spam rules, with muted-play
visual rings and a trust readout.
Issue #110 adds the pure International Morse decoder, directed signal lamp,
live strip, ship replies, incoming-speed setting and optional reference card.
Issue #111 adds dark-launch flight and reef immunity, distress drift/repeating
SOS/directed rescue, a separate lost tally, and coaster identification asks.
Specialty ships are available through the pure `specialtyApproach` schedule
builder documented in DESIGN §6; default traffic stays trawlers/coasters until
the mystery-night scripts (#114). The watch remains 180 seconds.
Issue #112 adds the assembled keeper’s log. Choices come only from this watch’s
`everSeen` vessels, including vessels already departed or lost; old entries
never unlock unseen choices on a replay. Notes are the keeper’s own observations,
not automatic encounter facts. The `keeper.log.v1` localStorage document holds
`{ version: 1, entries }`; each entry stores seed, night, simulation seconds,
current beam bearing, observed vessel id/type and a preset note. It is separate
from `keeper.record.v1` and survives restarting the watch. Invalid or unsupported
documents open a fresh page; blocked storage or quota errors keep entries for
the current visit and show a status message. Later mystery scripts and endings
remain future work.
The kspawn pacing change adds seeded arrivals from 24–36 seconds onward,
with jittered gaps, at most three overlapping active windows, separated
bearings and independent warning budgets. Traffic stops arriving by 120
seconds; clear outbound ships never cross reefs. Observed fleet outcomes persist in
the morning record. All pacing tunables are documented in DESIGN §6.

The Teeth are three fixed reef discs on every chart. Each seed/night adds
3–7 deterministic hazards with at least 20 m clearance from the Teeth. The
opening trawler approaches a seeded hazard outside their north-east quadrant
so its full warning window fits within fog reach.
Warned honest captains take the smallest physically clear course change, then
resume their off-chart destinations. A ship is safe only after heading outward
beyond 600 m; a clear hull still underway at dawn is not a saved outcome. Dawn
counts only ships observed in the beam or by running lights, and reports
unseen arrivals separately. Rejected spawn slots no longer end traffic.

## File layout

- `index.html`, `css/keeper.css` — interface and layout.
- `js/physics.js` — pure hull dynamics, tactical diameter, horn broadcast and PONR.
- `js/morse.js` — pure Morse alphabet, adaptive decoder, vocabulary and reply timing.
- `js/sim.js` — seeded world, beam, perception, horn reaction, collisions, dawn.
- `js/main.js` — keyboard, browser clock, panels, storage adapter.
- `js/renderer.js`, `js/audio.js` — canvas and horn adapters.
- `js/keys.js` — shared bindings and control labels.
- `js/record.js` — defensive versioned morning-record parser.
- `js/log.js` — pure observation choices, entry assembly and versioned log parser.
- `tests/`, `e2e/` — adversarial Node tests and Playwright browser tests.

## Mutation gate

The mutate scope remains `keeper/js/**/*.js`, using the existing
`^js\/.+\.js$` regex after stripping `keeper/` (including nested directories).
The PR workflow, `.github/workflows/keeper-mutation.yml`, runs on pull requests
to main with workflow-level `paths: ['keeper/js/**']`. Out-of-scope PRs skip
that workflow. Inside a running workflow, zero targets **fail**; they never
produce a successful skip. The planner fetches the base branch, explicitly
computes `git merge-base origin/<base> HEAD`, then diffs that merge base against
HEAD with `--diff-filter=ACMR`. Fetch, merge-base and diff failures are fatal.
Deleted files are excluded from the mutate list; a deletion-only run fails
closed on zero targets.

`perTest` is a **speed change**, selecting tests by the tap runner's per-file
coverage. It does not loosen the gate: scope and minimum stay unchanged at
90%, with `high = low = break = 90`, `timeoutMS = 60000`, `timeoutFactor = 2`,
and the other base settings unchanged. Score remains
`100 * (Killed + TimedOut) / (Killed + TimedOut + Survived + NoCoverage)`.
`NoCoverage` counts against the score. A missing, unparseable or zero-scored
report fails closed.

Each mutated file gets one shard. Both workflows initially allow 120 minutes
per shard, below GitHub's 360-minute ceiling: perTest and file-level splitting
remove the original whole-scope/whole-suite bottleneck, while allowing the
unchanged 30-minute dry run plus substantial mutation time. This is a starting
budget, **not a measured runtime claim**. Up to 12 shards run in parallel,
which fits all nine current files in one wave. The always-running aggregate
requires successful plan/shard jobs and every expected JSON report. Missing,
unexpected, duplicate or empty shards fail; mutant identities use file,
mutator name, start/end location and replacement, never the run-local id.
The score is pooled across all shards (never an average of shard scores).
Stryker's unchanged thresholds also apply within each shard.

The main-only baseline workflow runs the full scope every Wednesday at
04:17 UTC (`17 4 * * 3`), away from the busy top of the hour, and supports
`workflow_dispatch`. Its explicit fixed partitions live in
`scripts/mutation/lib.mjs`; planning fails unless they exactly match all
tracked in-scope files, so additions cannot escape the baseline. Failure,
cancellation or missing results triggers an always-running issue job that
opens or comments on an open issue labelled
`keeper-mutation-baseline-blocking`, using only the workflow's GITHUB_TOKEN.
Only that job has `issues: write`. After fixing the cause, run a successful
full baseline and close the blocking issue manually; success does not
silently close an unresolved incident.

CI's `keeper-mutation-baseline-gate` runs on **every pull request**, with
`issues: read` and `actions: read` (plus checkout's `contents: read`). It fails
if a labelled blocking issue is open, the latest baseline on main is absent,
its conclusion is anything other than `success`, or its creation time is
more than eight days old. Eight days allows one day of scheduling slack for
the weekly cron. Queued/in-progress and cancelled latest runs also block;
an earlier success never masks them. API failures fail closed.

**Owner setup:** these jobs block merging only after branch protection is
configured. The PR aggregate check is named `keeper-mutation-aggregate`.
GitHub leaves required checks from an entirely path-filtered workflow
**pending** on out-of-scope PRs. To handle that correctly, require
`keeper-mutation-baseline-gate` universally: for PRs matching the mutation
workflow's path filter, that job also waits for the same head SHA's PR
workflow and verifies its `keeper-mutation-aggregate` job succeeded. Thus
the aggregate is required through this bridge for in-scope PRs. Do **not**
add the path-filtered aggregate as an unconditional required status check;
that would strand out-of-scope PRs. The bridge fails on failed/cancelled runs,
missing aggregates, incomplete file lists, or a 135-minute wait expiry. Its
150-minute job budget accommodates the 120-minute parallel shard budget,
planning, aggregation and polling. Re-run the CI gate after resolving a
baseline incident or completing a delayed mutation run.

**Bootstrap:** merge this setup first, run the baseline on **main** via
`workflow_dispatch`, confirm it is green, then enable the required check.
Enabling protection before that first successful baseline blocks every PR.
The gate-only test command is `npm run test:gate`; its tests belong under
`scripts/test/`, outside Stryker's `tests/*.test.mjs` suite. Pure gate exports
and their input/return contracts are documented at the top of
`scripts/mutation/lib.mjs`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MYSTERY, PREVIOUS_PAGES, resolveEnding } from '../js/mystery.js';
import {
  LOG_KEY, LOG_VERSION,
  revealedThings, notesFor, assembleEntry, endingFor, parseLog,
} from '../js/log.js';
import { SAVE_KEY, serializeSave, parseSave } from '../js/save.js';
import { RECORD_KEY } from '../js/record.js';
import {
  NIGHT_SECONDS, NIGHT_PASSES, SPAWN, TRAFFIC, TEETH, CLEAR_MARGIN,
  fogAt, fogReach, planSpawns, planMystery,
  createState, step, nextNight, restartNight,
  bearingTo, validateSchedule, wreckage, wreckagePerception, encounterRecord,
} from '../js/sim.js';
import { keyingFor } from '../js/morse.js';
import { createRenderer } from '../js/renderer.js';

const HOLD = Object.freeze({ hold: true });
const gap = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function keyMorseMessage(state, text, { aimAtId = null } = {}) {
  let current = state;
  let elapsed = 0;
  for (const { on, off } of keyingFor(text)) {
    if (on > elapsed) {
      current = step(current, HOLD, (on - elapsed) / 1000);
    }
    current = step(current, { hold: true, lamp: true }, (off - on) / 1000);
    elapsed = off;
  }
  if (aimAtId !== null) {
    const target = current.ships.find((candidate) => candidate.id === aimAtId);
    current = { ...current, beam: bearingTo(target) };
  }
  return step(current, HOLD, 1.05);
}

function jumpToTime(state, targetTime) {
  const night = state.nightParams.night;
  const ships = state.schedule
    .filter((a) => a.spawnTime <= targetTime)
    .map((a) => {
      const existing = state.ships.find((s) => s.id === a.id);
      if (existing) return existing;
      const t0 = Math.max(0, a.spawnTime - 0.01);
      const probe = { ...state, time: t0, fog: fogAt(night, t0), ships: [state.trawler] };
      return step(probe, {}, a.spawnTime - t0).ships.find((s) => s.id === a.id);
    });
  return {
    ...state,
    time: targetTime,
    fog: fogAt(night, targetTime),
    ships,
    trawler: ships[0],
  };
}

function fastDawnState(seed, { night = 1, runId = 'fast-dawn' } = {}) {
  const s = jumpToTime(createState(seed, { night, runId }), NIGHT_SECONDS - 0.05);
  return step(s, {}, 0.1);
}

test('mystery.js, log.js, save.js, and sim.js are pure modules with no DOM, storage, wall clock, or Math.random access', () => {
  const script = `
    for (const name of ['Date', 'window', 'document', 'localStorage', 'performance', 'navigator']) {
      Object.defineProperty(globalThis, name, {
        get() { throw new Error(name + ' accessed in pure module'); },
        configurable: true,
      });
    }
    Math.random = () => { throw new Error('Math.random called in pure module'); };
    const mystery = await import(${JSON.stringify(new URL('../js/mystery.js', import.meta.url).href)});
    const log = await import(${JSON.stringify(new URL('../js/log.js', import.meta.url).href)});
    const save = await import(${JSON.stringify(new URL('../js/save.js', import.meta.url).href)});
    const sim = await import(${JSON.stringify(new URL('../js/sim.js', import.meta.url).href)});

    if (mystery.resolveEnding({ launchWrecked: true }) !== 'Lost') throw new Error('bad resolveEnding');
    let state = sim.createState(108, { night: 4, runId: 'pure-run' });
    state = sim.step(state, {}, 185);
    const crate = sim.wreckage(state);
    if (!crate || crate.id !== mystery.MYSTERY.crate) throw new Error('missing crate');
    state.beam = sim.bearingTo(crate);
    state = sim.step(state, { hold: true }, 0.05);
    const view = sim.wreckagePerception(state);
    if (!view.hull || view.opacity !== 1) throw new Error('crate perception failed');
    const entry = log.assembleEntry(state, mystery.MYSTERY.crate, '', []);
    if (!entry || entry.what.type !== 'crate') throw new Error('crate log failed');
    const rawSave = save.serializeSave(state);
    if (!save.parseSave(rawSave)) throw new Error('save round-trip failed');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('MYSTERY and PREVIOUS_PAGES are frozen, match the #114 contract, and never reference dynamic player state', () => {
  assert.equal(Object.isFrozen(MYSTERY), true);
  assert.deepEqual(MYSTERY, {
    launch: 'mystery-launch',
    distress: 'mystery-distress',
    coaster: 'mystery-coaster',
    skipper: 'mystery-skipper',
    crate: 'mystery-crate',
    hour: 480,
    finalHour: 380,
  });
  assert.throws(() => { MYSTERY.hour = 0; }, TypeError);

  assert.equal(Object.isFrozen(PREVIOUS_PAGES), true);
  assert.equal(PREVIOUS_PAGES.length, 4);
  assert.throws(() => { PREVIOUS_PAGES.push('extra'); }, TypeError);

  const combined = PREVIOUS_PAGES.join('\n');
  assert.deepEqual(PREVIOUS_PAGES, [
    'Before your appointment · 04:40 · A launch without running lights. Entered it in the station log.',
    'Before your appointment · Next watch, 04:40 · The dark launch again. Same course. No answer to the lamp.',
    'Before your appointment · Last page · Keep the light turning. Leave a line for the next keeper.',
    'The remaining pages are blank.',
  ]);
  for (const dynamicTerm of ['Report', 'Silence', 'Lost', 'ROCKS', 'WHO KEEPS', 'same boat as before', 'Night 1', 'Night 5']) {
    assert.equal(combined.includes(dynamicTerm), false, `PREVIOUS_PAGES must not leak ${dynamicTerm}`);
  }
});

test('resolveEnding satisfies the 32-row truth table, Lost precedence, launchNights set/range bounds, and type strictness', () => {
  assert.equal(resolveEnding(), 'Silence');
  for (const badFacts of [null, undefined, false, true, 0, 1, 'Report', []]) {
    assert.equal(resolveEnding(badFacts), 'Silence');
  }

  for (const launchWrecked of [false, true]) {
    for (const hasAllLaunches of [false, true]) {
      for (const distressAnswered of [false, true]) {
        for (const distressLogged of [false, true]) {
          for (const crateLogged of [false, true]) {
            const facts = {
              launchWrecked,
              launchNights: hasAllLaunches ? [1, 2, 3, 4, 5] : [1, 2, 3, 4],
              distressAnswered,
              distressLogged,
              crateLogged,
            };
            const expected = launchWrecked
              ? 'Lost'
              : (hasAllLaunches && distressAnswered && distressLogged && crateLogged ? 'Report' : 'Silence');
            assert.equal(resolveEnding(facts), expected, JSON.stringify(facts));
          }
        }
      }
    }
  }

  // Lost takes unconditional precedence when launchWrecked === true, even with corrupt other fields.
  assert.equal(resolveEnding({ launchWrecked: true, launchNights: null, distressAnswered: 'no' }), 'Lost');

  // Unordered and duplicate valid nights [1..5] with Set.size === 5 still resolve to Report.
  const baseReport = {
    launchWrecked: false,
    launchNights: [5, 3, 1, 4, 2],
    distressAnswered: true,
    distressLogged: true,
    crateLogged: true,
  };
  assert.equal(resolveEnding(baseReport), 'Report');
  assert.equal(resolveEnding({ ...baseReport, launchNights: [1, 2, 3, 4, 5, 5, 1] }), 'Report');

  // Invalid launchNights shapes, out-of-range nights, or Set.size !== 5 resolve to Silence.
  for (const badNights of [
    null,
    undefined,
    '12345',
    new Set([1, 2, 3, 4, 5]),
    [],
    [1, 2, 3, 4],
    [1, 2, 3, 4, 4],
    [0, 1, 2, 3, 4],
    [0, 1, 2, 3, 4, 5],
    [1, 2, 3, 4, 6],
    [1, 2, 3, 4, 5, 6],
    [-1, 1, 2, 3, 4, 5],
    [1, 2, 3, 4, 5.5],
    [1, 2, 3, 4, NaN],
    [1, 2, 3, 4, Infinity],
    [1, 2, 3, 4, '5'],
  ]) {
    assert.equal(resolveEnding({ ...baseReport, launchNights: badNights }), 'Silence', `badNights ${String(badNights)}`);
  }

  // Strict boolean checks: truthy non-booleans or missing launchWrecked never trigger Report or Lost.
  for (const badPatch of [
    { launchWrecked: 1 },
    { launchWrecked: 'true' },
    { launchWrecked: null },
    { launchWrecked: undefined },
    { launchWrecked: 0 },
    { distressAnswered: 1 },
    { distressAnswered: 'true' },
    { distressLogged: 1 },
    { distressLogged: 'true' },
    { crateLogged: 1 },
    { crateLogged: 'true' },
  ]) {
    assert.equal(resolveEnding({ ...baseReport, ...badPatch }), 'Silence', JSON.stringify(badPatch));
  }
});

test('planMystery and createState validate inputs, reserve 5-night story encounters, and respect all schedule budgets', () => {
  for (const badSeed of [-1, 0x100000000, 1.5, NaN, Infinity, null, '108', undefined]) {
    assert.throws(() => planMystery(badSeed), RangeError);
  }
  for (const badNight of [0, -1, 6, 1.5, NaN, null, '1']) {
    assert.throws(() => planMystery(108, { night: badNight }), RangeError);
  }
  assert.deepEqual(planMystery(108), planMystery(108, { night: 1 }));

  for (const badOpts of [
    { mystery: 1 },
    { mystery: 'true' },
    { mystery: null },
    { runId: '' },
    { runId: 'r'.repeat(81) },
    { runId: 123 },
    { runId: null },
  ]) {
    assert.throws(() => createState(108, badOpts), { name: 'TypeError', message: 'Invalid story or run identity' });
  }
  assert.equal(createState(108, { runId: 'a' }).run.id, 'a');
  assert.equal(createState(108, { runId: 'r'.repeat(80) }).run.id.length, 80);
  assert.equal(createState(108, { mystery: false }).story, null);
  assert.deepEqual(createState(108, { mystery: false }).schedule.slice(1), planSpawns(108));

  const reach = fogReach(0.16);
  for (const seed of [0, 1, 7, 42, 108, 4242, 0xffffffff]) {
    const night1Plan = planMystery(seed, { night: 1 });
    const night2Plan = planMystery(seed, { night: 2 });
    const launch1 = night1Plan.find((s) => s.id === MYSTERY.launch);
    const launch2 = night2Plan.find((s) => s.id === MYSTERY.launch);
    assert.equal(launch1.bearing, launch2.bearing, `seed ${seed}: Night 1 and 2 launch share identical bearing`);
    assert.equal(launch1.spawnTime, MYSTERY.hour);
    assert.equal(launch2.spawnTime, MYSTERY.hour);

    for (let night = 1; night <= NIGHT_PASSES.length; night += 1) {
      const schedule = planMystery(seed, { night });
      assert.equal(schedule[0].id, 'trawler');
      assert.equal(schedule[0].spawnTime, 0);
      assert.deepEqual(
        validateSchedule(schedule, { night, fogReach: reach, phase0: 285 }),
        { ok: true, violations: [] },
        `seed ${seed} night ${night}`,
      );

      for (let i = 1; i < schedule.length; i += 1) {
        assert.ok(schedule[i].spawnTime >= schedule[i - 1].spawnTime, 'sorted by spawnTime');
      }

      for (const time of schedule.flatMap((s) => [s.spawnTime, s.exitTime])) {
        const active = schedule.filter((s) => s.spawnTime <= time && s.exitTime >= time);
        assert.ok(active.length <= SPAWN.maxActive, `seed ${seed} night ${night}: active ${active.length} at ${time}`);
        const threats = active.filter((s) => s.threatening);
        assert.ok(threats.length <= TRAFFIC.maxThreats, `seed ${seed} night ${night}: threats ${threats.length} at ${time}`);
      }

      for (let i = 0; i < schedule.length; i += 1) {
        for (let j = i + 1; j < schedule.length; j += 1) {
          if (schedule[i].spawnTime <= schedule[j].exitTime && schedule[j].spawnTime <= schedule[i].exitTime) {
            assert.ok(
              gap(schedule[i].bearing, schedule[j].bearing) >= SPAWN.minBearingGap,
              `seed ${seed} night ${night}: bearing gap < 20`,
            );
          }
        }
      }

      const launch = schedule.find((s) => s.id === MYSTERY.launch);
      assert.ok(launch);
      assert.equal(launch.type, 'speedboat');
      assert.equal(launch.smuggler, true);
      if (night < 5) {
        assert.equal(launch.spawnTime, 480);
        assert.equal(launch.spawnRange, 390);
        assert.equal(launch.threatening, false);
      } else {
        assert.equal(launch.spawnTime, 380);
        assert.equal(launch.spawnRange, reach);
        assert.equal(launch.speed, 3);
        assert.equal(launch.approachThrottle, 0.5);
        assert.equal(launch.threatening, true);
        assert.equal(launch.rockbound, true);
        assert.equal(launch.pnrRange, 26 + CLEAR_MARGIN);
      }

      if (night === 2) {
        const coaster = schedule.find((s) => s.id === MYSTERY.coaster);
        assert.ok(coaster);
        assert.equal(coaster.type, 'coaster');
        assert.equal(coaster.spawnTime, 210);
        assert.equal(coaster.spawnRange, 390);
        assert.equal(coaster.bearing, ((schedule[0].bearing + 180) % 360 + 360) % 360);
        assert.equal(coaster.question, 'WHAT LIGHT');
        assert.equal(coaster.threatening, false);
      }
      if (night === 3) {
        const distress = schedule.find((s) => s.id === MYSTERY.distress);
        assert.ok(distress);
        assert.equal(distress.type, 'lifeboat');
        assert.equal(distress.distress, true);
        assert.equal(distress.spawnTime, 480);
        assert.equal(distress.spawnRange, 360);
        assert.equal(distress.bearing, bearingTo(TEETH[0]));
        assert.ok(gap(launch.bearing, distress.bearing) >= 120);
      }
      if (night === 4) {
        const skipper = schedule.find((s) => s.id === MYSTERY.skipper);
        assert.ok(skipper);
        assert.equal(skipper.type, 'trawler');
        assert.equal(skipper.spawnTime, 210);
        assert.equal(skipper.spawnRange, 390);
        assert.equal(skipper.bearing, ((schedule[0].bearing + 180) % 360 + 360) % 360);
        assert.equal(skipper.question, 'WHO KEEPS');
        assert.equal(skipper.threatening, false);
      }
    }
  }
});

test('sim.js mystery encounter mechanics: Night 2/4 questions, Night 3 choice, Night 5 rockbound light/ROCKS/wreck, and nextNight/restartNight', () => {
  // Night 1 launch ignores Morse ROCKS in <3s of light because it is not rockbound.
  let n1 = createState(108, { night: 1, runId: 'fast-sim' });
  n1.time = 479.95;
  n1.fog = fogAt(1, n1.time);
  n1 = step(n1, {}, 0.1);
  const n1Launch = n1.ships.find((s) => s.id === MYSTERY.launch);
  assert.ok(n1Launch);
  n1 = step({ ...n1, beam: bearingTo(n1Launch) }, HOLD, 0.05);
  assert.equal(n1.ships.find((s) => s.id === MYSTERY.launch).everSeen, true);
  assert.deepEqual(notesFor(n1, MYSTERY.launch, []), ['', 'no name visible', 'running dark']);
  const n1Entry = assembleEntry(n1, MYSTERY.launch, 'running dark', []);
  assert.notEqual(n1Entry, null);
  assert.equal(notesFor(n1, MYSTERY.launch, [n1Entry]).includes('same boat as before'), false);
  const n1Rocks = keyMorseMessage({ ...n1, beam: (n1.beam + 90) % 360 }, 'ROCKS', { aimAtId: MYSTERY.launch });
  assert.equal(n1Rocks.morse.lastMessage.recipient, MYSTERY.launch);
  assert.equal(n1Rocks.ships.find((s) => s.id === MYSTERY.launch).response, 'none');

  // Night 2 mystery-coaster asks WHAT LIGHT at 210s and replies R to SKR.
  let n2 = createState(108, { night: 2, runId: 'fast-sim' });
  n2.time = 209.95;
  n2.fog = fogAt(2, n2.time);
  n2 = step(n2, {}, 0.1);
  const coaster = n2.ships.find((s) => s.id === MYSTERY.coaster);
  assert.equal(coaster.askedLight, true);
  assert.deepEqual(coaster.reply.flashes, keyingFor('WHAT LIGHT', 8));
  n2 = keyMorseMessage({ ...n2, beam: bearingTo(coaster) }, 'SKR');
  assert.equal(n2.morse.lastMessage.recipient, MYSTERY.coaster);
  assert.deepEqual(n2.ships.find((s) => s.id === MYSTERY.coaster).reply.flashes, keyingFor('R', 8));

  // Night 3 simultaneous launch + distress lifeboat: first illuminated fixes story.choice.
  let n3 = createState(108, { night: 3, runId: 'fast-sim' });
  n3.time = 479.95;
  n3.fog = fogAt(3, n3.time);
  n3 = step(n3, {}, 0.1);
  const launch3 = n3.ships.find((s) => s.id === MYSTERY.launch);
  const distress3 = n3.ships.find((s) => s.id === MYSTERY.distress);
  let launchFirst = step({ ...n3, beam: bearingTo(launch3) }, HOLD, 0.05);
  assert.equal(launchFirst.story.choice, 'launch');
  launchFirst = step({ ...launchFirst, beam: bearingTo(distress3) }, HOLD, 0.05);
  assert.equal(launchFirst.story.choice, 'launch');

  let distressFirst = step({ ...n3, beam: bearingTo(distress3) }, HOLD, 0.05);
  assert.equal(distressFirst.story.choice, 'distress');
  distressFirst = step({ ...distressFirst, beam: bearingTo(launch3) }, HOLD, 0.05);
  assert.equal(distressFirst.story.choice, 'distress');

  // Night 4 mystery-skipper flashes WHO KEEPS at 210s with askedLight === false.
  let n4 = createState(108, { night: 4, runId: 'fast-sim' });
  n4.time = 209.95;
  n4.fog = fogAt(4, n4.time);
  n4 = step(n4, {}, 0.1);
  const skipper = n4.ships.find((s) => s.id === MYSTERY.skipper);
  assert.equal(skipper.askedLight, false);
  assert.deepEqual(skipper.reply.flashes, keyingFor('WHO KEEPS', 8));

  // Night 5 rockbound launch at 380s: >3s light flees, <3s Morse ROCKS flees, <3s Morse WHO does not flee, unwarned wrecks at <=26m.
  let n5 = createState(108, { night: 5, runId: 'fast-sim' });
  n5.time = 379.95;
  n5.fog = fogAt(5, n5.time);
  n5 = step(n5, {}, 0.1);
  const launch5 = n5.ships.find((s) => s.id === MYSTERY.launch);
  n5 = step({ ...n5, beam: bearingTo(launch5) }, HOLD, 0.05);

  const n5Light = step(n5, HOLD, 3.05);
  assert.equal(n5Light.ships.find((s) => s.id === MYSTERY.launch).response, 'flee');

  const n5Who = keyMorseMessage({ ...n5, beam: (n5.beam + 90) % 360 }, 'WHO', { aimAtId: MYSTERY.launch });
  assert.equal(n5Who.morse.lastMessage.recipient, MYSTERY.launch);
  assert.equal(n5Who.ships.find((s) => s.id === MYSTERY.launch).response, 'none');

  const n5Rocks = keyMorseMessage({ ...n5, beam: (n5.beam + 90) % 360 }, 'ROCKS', { aimAtId: MYSTERY.launch });
  const morseLaunch = n5Rocks.ships.find((s) => s.id === MYSTERY.launch);
  assert.equal(n5Rocks.morse.lastMessage.recipient, MYSTERY.launch);
  assert.ok(morseLaunch.litSeconds < 3);
  assert.equal(morseLaunch.response, 'flee');
  assert.equal(morseLaunch.reply, null);

  // Unwarned rockbound launch wrecks on lighthouse rock when dist <= 26m.
  let n5Wreck = { ...n5, beam: (n5.beam + 180) % 360 };
  n5Wreck.ships = n5Wreck.ships.map((s) => (
    s.id === MYSTERY.launch ? { ...s, x: s.x * 0.07, y: s.y * 0.07 } : s
  ));
  n5Wreck = step(n5Wreck, HOLD, 4);
  const wreckedLaunch = n5Wreck.ships.find((s) => s.id === MYSTERY.launch);
  assert.equal(wreckedLaunch.status, 'wrecked');
  assert.notEqual(wreckedLaunch.wreckedAt, null);
  assert.equal(encounterRecord(n5Wreck).launchWrecked, true);

  // nextNight and restartNight preserve run.id, append/preserve encounters, and increment attempt.
  const n1Dawn = fastDawnState(108, { night: 1, runId: 'fast-sim' });
  const advancedN2 = nextNight(n1Dawn);
  assert.equal(advancedN2.run.id, 'fast-sim');
  assert.equal(advancedN2.run.attempt, 0);
  assert.equal(advancedN2.run.encounters.length, 1);
  const retriedN2 = restartNight(advancedN2);
  assert.equal(retriedN2.run.id, 'fast-sim');
  assert.equal(retriedN2.run.attempt, 1);
  assert.equal(retriedN2.run.encounters.length, 1);
});

test('wreckage, wreckagePerception, revealedThings, notesFor, assembleEntry, and renderer enforce strict observation gating', () => {
  // Crate is absent before Night 4, when story is null, and on Night 4 before 180s.
  for (const night of [1, 2, 3, 5]) {
    const s = step({ ...createState(108, { night }), time: 199.95, fog: fogAt(night, 199.95) }, {}, 0.05);
    assert.equal(wreckage(s), null);
    assert.deepEqual(wreckagePerception(s), { hull: null, opacity: 0 });
  }
  const nonMysteryN4 = step({ ...createState(108, { night: 4, mystery: false }), time: 199.95, fog: fogAt(4, 199.95) }, {}, 0.05);
  assert.equal(wreckage(nonMysteryN4), null);
  assert.deepEqual(wreckagePerception(nonMysteryN4), { hull: null, opacity: 0 });

  let night4 = step({ ...createState(108, { night: 4 }), time: 179.9, fog: fogAt(4, 179.9) }, {}, 0.05);
  assert.equal(wreckage(night4), null);
  assert.equal(revealedThings(night4).some((t) => t.id === MYSTERY.crate), false);

  // At exact t = 180s, crate exists in water but is unlit and unseen -> hull is null, not in revealedThings.
  night4 = { ...createState(108, { night: 4 }), time: 180, fog: fogAt(4, 180), beam: 0 };
  assert.deepEqual(wreckage(night4), { id: MYSTERY.crate, type: 'crate', x: 180, y: -205 });
  assert.deepEqual(wreckagePerception(night4), { hull: null, opacity: 0 });
  assert.equal(revealedThings(night4).some((t) => t.id === MYSTERY.crate), false);
  assert.equal(assembleEntry(night4, MYSTERY.crate, ''), null);

  // Drift formula at t = 280s: x = 180 - 100*0.04 = 176, y = -205 + 100*0.025 = -202.5.
  const drift280 = wreckage({ ...night4, time: 280 });
  assert.equal(drift280.x, 176);
  assert.equal(drift280.y, -202.5);

  // Illuminate crate at t = 180s -> crateSeen = true, opacity = 1, hull exposed.
  night4.beam = bearingTo(wreckage(night4));
  night4 = step(night4, HOLD, 0.05);
  assert.equal(night4.story.crateSeen, true);
  assert.equal(night4.story.crateAfterimage, 1.5);
  const litPerception = wreckagePerception(night4);
  assert.equal(litPerception.opacity, 1);
  assert.deepEqual(litPerception.hull, wreckage(night4));
  assert.ok(revealedThings(night4).some((t) => t.id === MYSTERY.crate && t.type === 'crate'));

  // Swing beam away: afterimage decays over 1.5s, then hull becomes null while crateSeen stays true.
  night4.beam = (night4.beam + 180) % 360;
  const fading = step(night4, HOLD, 0.75);
  const fadingPerception = wreckagePerception(fading);
  assert.ok(Math.abs(fadingPerception.opacity - 0.15) < 1e-6);
  assert.deepEqual(fadingPerception.hull, night4.story.crateLastSeen);

  const expired = step(fading, HOLD, 0.8);
  assert.equal(expired.story.crateAfterimage, 0);
  assert.deepEqual(wreckagePerception(expired), { hull: null, opacity: 0 });
  assert.equal(expired.story.crateSeen, true);
  assert.ok(revealedThings(expired).some((t) => t.id === MYSTERY.crate));

  // Renderer draws crate iff wreckagePerception(state).hull is non-null.
  const ops = [];
  const canvas = {
    width: 1280,
    height: 720,
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    getContext: () => ({
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textAlign: '',
      setTransform() {},
      fillRect(x, y, w, h) {
        if (this.fillStyle === '#9c8d6d') ops.push({ type: 'crateFill', x, y, w, h, alpha: this.globalAlpha });
      },
      strokeRect(x, y, w, h) {
        if (this.strokeStyle === '#302e25') ops.push({ type: 'crateStroke', x, y, w, h, alpha: this.globalAlpha });
      },
      save() {},
      restore() {},
      translate(x, y) { ops.push({ type: 'translate', x, y }); },
      rotate() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      arc() {},
      ellipse() {},
      closePath() {},
      clip() {},
      fill() {},
      stroke() {},
      fillText() {},
      setLineDash() {},
      createRadialGradient() { return { addColorStop() {} }; },
    }),
  };
  Object.defineProperty(globalThis, 'window', { value: { devicePixelRatio: 1 }, configurable: true, writable: true });
  const renderer = createRenderer(canvas);
  renderer.draw(expired, true);
  assert.equal(ops.some((op) => op.type === 'crateFill'), false, 'unlit expired crate is never drawn');

  ops.length = 0;
  renderer.draw(fading, true);
  const fillOp = ops.find((op) => op.type === 'crateFill');
  const strokeOp = ops.find((op) => op.type === 'crateStroke');
  assert.ok(fillOp && strokeOp, 'afterimage crate is drawn');
  assert.deepEqual({ x: fillOp.x, y: fillOp.y, w: fillOp.w, h: fillOp.h }, { x: -5, y: -4, w: 10, h: 8 });
  assert.deepEqual({ x: strokeOp.x, y: strokeOp.y, w: strokeOp.w, h: strokeOp.h }, { x: -3, y: -2, w: 6, h: 4 });
  assert.ok(Math.abs(fillOp.alpha - fadingPerception.opacity) < 1e-6);

  // Adversarial notesFor gating: test every vessel type, distress flag, and recognition provenance condition.
  const baseN2 = createState(108, { night: 2, runId: 'run-notes' });
  baseN2.run.mornings = [{ night: 1, safe: 1, wrecked: 0, unseen: 0, lost: 0, logged: 1, cumulativeWrecks: 0, relieved: false }];
  baseN2.run.encounters = [{
    night: 1, attempt: 0, launchSeen: true, launchWrecked: false,
    distressSeen: false, distressAnswered: false, crateSeen: false, choice: null,
  }];
  baseN2.ships = [
    { ...baseN2.trawler, id: 'trawler', type: 'trawler', everSeen: true, distress: false },
    { ...baseN2.trawler, id: MYSTERY.launch, type: 'speedboat', everSeen: true, smuggler: true, distress: false },
    { ...baseN2.trawler, id: 'other-launch', type: 'speedboat', everSeen: true, smuggler: true, distress: false },
    { ...baseN2.trawler, id: 'plain-lifeboat', type: 'lifeboat', everSeen: true, distress: false },
    { ...baseN2.trawler, id: MYSTERY.distress, type: 'lifeboat', everSeen: true, distress: true },
  ];
  const validPriorLaunchEntry = {
    seed: 108, night: 1, time: 480, bearing: 100,
    what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'running dark',
    runId: 'run-notes', attempt: 0,
  };

  assert.deepEqual(notesFor(baseN2, 'unseen-id', [validPriorLaunchEntry]), []);
  assert.deepEqual(notesFor(baseN2, 'trawler', [validPriorLaunchEntry]), ['', 'no name visible']);
  assert.deepEqual(notesFor(baseN2, 'plain-lifeboat', [validPriorLaunchEntry]), ['', 'no name visible']);
  assert.deepEqual(notesFor(baseN2, MYSTERY.distress, [validPriorLaunchEntry]), ['', 'no name visible', 'signalled SOS']);
  assert.deepEqual(
    notesFor(baseN2, 'other-launch', [validPriorLaunchEntry]),
    ['', 'no name visible', 'running dark'],
    'non-mystery speedboat never gets same boat as before',
  );
  assert.deepEqual(
    notesFor(baseN2, MYSTERY.launch, [validPriorLaunchEntry]),
    ['', 'no name visible', 'running dark', 'same boat as before'],
  );

  // Forged or mismatched prior entries must NOT unlock 'same boat as before'.
  for (const badHistory of [
    null,
    'not-an-array',
    [],
    [{ ...validPriorLaunchEntry, runId: null }],
    [{ ...validPriorLaunchEntry, runId: 'other-run' }],
    [{ ...validPriorLaunchEntry, seed: 999 }],
    [{ ...validPriorLaunchEntry, attempt: 1 }],
    [{ ...validPriorLaunchEntry, night: 2, time: 480 }],
    [{ ...validPriorLaunchEntry, time: 479.999 }],
    [{ ...validPriorLaunchEntry, what: { id: MYSTERY.launch, type: 'trawler' } }],
    [{ ...validPriorLaunchEntry, what: { id: 'other-launch', type: 'speedboat' } }],
  ]) {
    assert.deepEqual(
      notesFor(baseN2, MYSTERY.launch, badHistory),
      ['', 'no name visible', 'running dark'],
      `history ${JSON.stringify(badHistory)} must not unlock recognition`,
    );
    assert.equal(assembleEntry(baseN2, MYSTERY.launch, 'same boat as before', badHistory), null);
  }

  // If encounter history says launchSeen was false on Night 1, a forged Night 1 log entry cannot unlock recognition.
  const unseenEncounterState = structuredClone(baseN2);
  unseenEncounterState.run.encounters[0].launchSeen = false;
  assert.deepEqual(notesFor(unseenEncounterState, MYSTERY.launch, [validPriorLaunchEntry]), ['', 'no name visible', 'running dark']);

  // Even if state.run.encounters contains current/future nights (night >= state.nightParams.night), entry.night < state.nightParams.night blocks recognition.
  const sameOrFutureEncounterState = structuredClone(baseN2);
  sameOrFutureEncounterState.run.encounters = [
    { night: 2, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 3, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
  ];
  assert.deepEqual(
    notesFor(sameOrFutureEncounterState, MYSTERY.launch, [
      { ...validPriorLaunchEntry, night: 2, time: 480 },
      { ...validPriorLaunchEntry, night: 3, time: 480 },
    ]),
    ['', 'no name visible', 'running dark'],
  );

  // revealedThings fallback to state.trawler, non-array ships guard, and id/type boundary checks.
  assert.deepEqual(
    revealedThings({ trawler: { id: 'trawler', type: 'trawler', everSeen: true }, story: null }),
    [{ id: 'trawler', type: 'trawler' }],
  );
  assert.deepEqual(revealedThings({ ships: 'not-an-array', story: null }), []);
  assert.deepEqual(
    revealedThings({
      ships: [
        { id: '', type: 'trawler', everSeen: true },
        { id: 'x'.repeat(81), type: 'trawler', everSeen: true },
        { id: 123, type: 'trawler', everSeen: true },
        { id: 'ok-80'.padEnd(80, 'a'), type: 'trawler', everSeen: true },
        { id: 'bad-type', type: 'submarine', everSeen: true },
        { id: 'unseen', type: 'trawler', everSeen: false },
        { id: 'truthy-seen', type: 'trawler', everSeen: 1 },
      ],
      story: null,
    }),
    [{ id: 'ok-80'.padEnd(80, 'a'), type: 'trawler' }],
  );
});

test('endingFor and parseLog reject contradictory, future, wrong-run, abandoned-attempt, boundary-timestamp, and oversized logs', () => {
  const dawn5 = createState(108, { night: 5, runId: 'run-ending' });
  dawn5.time = NIGHT_SECONDS;
  dawn5.phase = 'dawn';
  dawn5.fog = fogAt(5, NIGHT_SECONDS);
  dawn5.run.mornings = [1, 2, 3, 4].map((night) => ({
    night, safe: 5, wrecked: 0, unseen: 1, lost: 0, logged: 2, cumulativeWrecks: 0, relieved: false,
  }));
  dawn5.run.encounters = [
    { night: 1, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 2, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 3, attempt: 1, launchSeen: true, launchWrecked: false, distressSeen: true, distressAnswered: true, crateSeen: false, choice: 'distress' },
    { night: 4, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: true, choice: null },
  ];
  dawn5.ships.push({
    ...dawn5.trawler,
    id: MYSTERY.launch,
    type: 'speedboat',
    smuggler: true,
    rockbound: true,
    everSeen: true,
    status: 'safe',
  });

  const completeEntries = [
    { seed: 108, night: 1, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'running dark', runId: 'run-ending', attempt: 0 },
    { seed: 108, night: 2, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'run-ending', attempt: 0 },
    { seed: 108, night: 3, time: 480, bearing: 40, what: { id: MYSTERY.distress, type: 'lifeboat' }, note: 'signalled SOS', runId: 'run-ending', attempt: 1 },
    { seed: 108, night: 3, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'run-ending', attempt: 1 },
    { seed: 108, night: 4, time: 180, bearing: 135, what: { id: MYSTERY.crate, type: 'crate' }, note: '', runId: 'run-ending', attempt: 0 },
    { seed: 108, night: 4, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'run-ending', attempt: 0 },
    { seed: 108, night: 5, time: 380, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'run-ending', attempt: 0 },
  ];

  // Exact lower time boundaries (480, 480, 480, 180, 380) resolve to Report.
  assert.equal(endingFor(dawn5, completeEntries), 'Report');

  // Guard before Night 5 or before dawn phase.
  assert.equal(endingFor({ ...dawn5, phase: 'night' }, completeEntries), null);
  for (const night of [1, 2, 3, 4]) {
    assert.equal(endingFor({ ...dawn5, nightParams: { ...dawn5.nightParams, night } }, completeEntries), null);
  }
  assert.equal(endingFor(dawn5, null), 'Silence');
  assert.equal(endingFor(dawn5, 'corrupt'), 'Silence');

  // Strict timestamp boundaries in timelyEvidence: 1ms before arrival is rejected as fabricated evidence.
  for (const [index, earlyTime] of [[0, 479.999], [1, 479.999], [2, 479.999], [3, 479.999], [4, 179.999], [5, 479.999], [6, 379.999]]) {
    const mutated = structuredClone(completeEntries);
    mutated[index].time = earlyTime;
    assert.equal(endingFor(dawn5, mutated), 'Silence', `entry ${index} at t=${earlyTime} must be rejected`);
  }

  // Wrong night for distress or crate, wrong hull type, wrong runId, legacy null runId, wrong seed, or abandoned attempt (Night 3 attempt 0 vs 1).
  for (const mutate of [
    (es) => { es[2].night = 2; },
    (es) => { es[4].night = 3; es[4].attempt = 1; es[4].time = 480; },
    (es) => { es[0].what.type = 'trawler'; },
    (es) => { es[2].what.type = 'speedboat'; },
    (es) => { es[4].what.type = 'lifeboat'; },
    (es) => { es[6].runId = 'other-run'; },
    (es) => { es[6].runId = null; },
    (es) => { es[6].seed = 109; },
    (es) => { es[2].attempt = 0; },
    (es) => { es[3].attempt = 0; },
    (es) => { es[6].bearing = 360; },
  ]) {
    const copy = structuredClone(completeEntries);
    mutate(copy);
    assert.equal(endingFor(dawn5, copy), 'Silence');
  }

  // Contradictory state vs log: logged distress SOS without actual rescue/sighting, or logged crate/launch without sighting.
  for (const stateMutate of [
    (s) => { s.run.encounters[2].distressAnswered = false; },
    (s) => { s.run.encounters[2].distressSeen = false; },
    (s) => { s.run.encounters[3].crateSeen = false; },
    (s) => { s.run.encounters[0].launchSeen = false; },
    (s) => { s.ships.find((v) => v.id === MYSTERY.launch).everSeen = false; },
  ]) {
    const stateCopy = structuredClone(dawn5);
    stateMutate(stateCopy);
    assert.equal(endingFor(stateCopy, completeEntries), 'Silence');
  }

  // Future entry timestamp on the current watch is rejected by currentEntries.
  const midNight2 = createState(108, { night: 2, runId: 'run-ending' });
  midNight2.time = 485;
  midNight2.run.encounters = [dawn5.run.encounters[0]];
  midNight2.ships.push({ ...midNight2.trawler, id: MYSTERY.launch, type: 'speedboat', everSeen: true });
  const futureN2Entry = {
    seed: 108, night: 2, time: 490, bearing: 10,
    what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'running dark',
    runId: 'run-ending', attempt: 0,
  };
  // Even if night 1 was not logged, a future night 2 entry is filtered out by entry.time <= state.time.
  const midNight3 = createState(108, { night: 3, runId: 'run-ending' });
  midNight3.time = 481;
  midNight3.run.encounters = [
    { ...dawn5.run.encounters[0], launchSeen: false },
    dawn5.run.encounters[1],
  ];
  midNight3.ships.push({ ...midNight3.trawler, id: MYSTERY.launch, type: 'speedboat', everSeen: true });
  assert.equal(
    notesFor(midNight3, MYSTERY.launch, [
      { ...futureN2Entry, night: 3, time: 490 },
    ]).includes('same boat as before'),
    false,
  );

  // parseLog v1 vs v2 bounds: 1,000,000 char ceiling, 10,000 entry ceiling, v1 crate rejection, v2 runId/attempt validation.
  const emptyV2 = JSON.stringify({ version: 2, entries: [] });
  const exactMillion = emptyV2 + ' '.repeat(1_000_000 - emptyV2.length);
  assert.deepEqual(parseLog(exactMillion), { version: 2, entries: [] });
  assert.equal(parseLog(exactMillion + ' '), null);

  assert.equal(
    parseLog(JSON.stringify({
      version: 1,
      entries: [{ seed: 108, night: 4, time: 200, bearing: 10, what: { id: MYSTERY.crate, type: 'crate' }, note: '' }],
    })),
    null,
    'version 1 logs must reject crate entries',
  );

  for (const badV2Entry of [
    { ...completeEntries[0], runId: '' },
    { ...completeEntries[0], runId: 'r'.repeat(81) },
    { ...completeEntries[0], runId: 123 },
    { ...completeEntries[0], runId: undefined },
    { ...completeEntries[0], attempt: -1 },
    { ...completeEntries[0], attempt: 1.5 },
    { ...completeEntries[0], attempt: '0' },
    { ...completeEntries[0], attempt: null },
  ]) {
    assert.equal(parseLog(JSON.stringify({ version: 2, entries: [badV2Entry] })), null);
  }

  const compactEntry = {
    seed: 0, night: 1, time: 0, bearing: 0, what: { id: 'a', type: 'trawler' }, note: '',
  };
  const tenThousand = Array.from({ length: 10_000 }, () => compactEntry);
  const raw10k = JSON.stringify({ version: 1, entries: tenThousand });
  assert.ok(raw10k.length <= 1_000_000);
  assert.equal(parseLog(raw10k).entries.length, 10_000);
  const raw10001 = JSON.stringify({
    version: 1,
    entries: Array.from({ length: 10_001 }, () => compactEntry),
  });
  assert.ok(raw10001.length <= 1_000_000);
  assert.equal(parseLog(raw10001), null, 'entries.length > 10_000 is rejected');
});

test('determinism across seeds/inputs, mid-night 3–5 save/resume equality, legacy v1 save migration, and v2 story/encounter validation', () => {
  // Same seed + inputs -> identical state and schedule.
  const runOnce = () => {
    let s = createState(108, { night: 3, runId: 'det-run' });
    s.time = 479.95;
    s.fog = fogAt(3, s.time);
    s = step(s, {}, 0.1);
    const distress = s.ships.find((ship) => ship.id === MYSTERY.distress);
    s = step({ ...s, beam: bearingTo(distress) }, HOLD, 0.05);
    return keyMorseMessage(s, 'R');
  };
  assert.deepEqual(runOnce(), runOnce());

  // Mid-night save/resume on Nights 3, 4, and 5 equals uninterrupted stepping.
  for (const night of [3, 4, 5]) {
    let state = createState(108, { night, runId: `resume-n${night}` });
    state.run.mornings = Array.from({ length: night - 1 }, (_, idx) => ({
      night: idx + 1, safe: 4, wrecked: 0, unseen: 2, lost: 0, logged: 1, cumulativeWrecks: 0, relieved: false,
    }));
    state.run.encounters = Array.from({ length: night - 1 }, (_, idx) => ({
      night: idx + 1, attempt: 0, launchSeen: true, launchWrecked: false,
      distressSeen: idx + 1 === 3, distressAnswered: idx + 1 === 3, crateSeen: idx + 1 === 4,
      choice: idx + 1 === 3 ? 'distress' : null,
    }));

    if (night === 3) {
      state = jumpToTime(state, 479.95);
      state = step(state, {}, 0.1);
      const distress = state.ships.find((s) => s.id === MYSTERY.distress);
      state = step({ ...state, beam: bearingTo(distress) }, { hold: true, lamp: true }, 0.1);
    } else if (night === 4) {
      state = jumpToTime(state, 185);
      state = step({ ...state, beam: bearingTo(wreckage(state)) }, HOLD, 0.05);
      state = step(state, {}, 0.4);
      assert.ok(state.story.crateAfterimage > 0 && state.story.crateAfterimage < 1.5);
    } else {
      state = jumpToTime(state, 379.95);
      state = step(state, {}, 0.1);
      const launch = state.ships.find((s) => s.id === MYSTERY.launch);
      state = step({ ...state, beam: bearingTo(launch) }, HOLD, 3.1);
      assert.equal(state.ships.find((s) => s.id === MYSTERY.launch).response, 'flee');
    }

    const saved = parseSave(serializeSave(state));
    assert.deepEqual(saved, state, `night ${night} mid-watch round-trip`);
    const uninterruptedNext = step(state, {}, 2);
    const resumedNext = step(saved, {}, 2);
    assert.deepEqual(resumedNext, uninterruptedNext, `night ${night} resumed stepping equals uninterrupted stepping`);
  }

  // Legacy v1 save migration: preserves exact non-mystery schedule, sets story = null and run.id = 'legacy-<seed>'.
  const v1Base = createState(108, { night: 2, mystery: false });
  v1Base.run.mornings = [
    { night: 1, safe: 4, wrecked: 1, unseen: 2, lost: 0, logged: 0, cumulativeWrecks: 1, relieved: false },
  ];
  const v1Snapshot = structuredClone(v1Base);
  delete v1Snapshot.trawler;
  delete v1Snapshot.story;
  v1Snapshot.run = { mornings: v1Base.run.mornings };
  const rawV1 = JSON.stringify({ version: 1, state: v1Snapshot });
  const migrated = parseSave(rawV1);
  assert.notEqual(migrated, null);
  assert.equal(migrated.story, null);
  assert.equal(migrated.run.id, 'legacy-108');
  assert.equal(migrated.run.attempt, 0);
  assert.deepEqual(migrated.run.encounters, [{
    night: 1, attempt: 0, launchSeen: false, launchWrecked: false,
    distressSeen: false, distressAnswered: false, crateSeen: false, choice: null,
  }]);
  const retriedLegacy = restartNight(migrated);
  assert.equal(retriedLegacy.story, null, 'restartNight preserves mystery: false for migrated v1 saves');
  assert.equal(retriedLegacy.run.attempt, 1);

  // Reject malformed v1 payloads (e.g. containing story or extra run keys).
  assert.equal(parseSave(JSON.stringify({ version: 1, state: { ...v1Snapshot, story: null } })), null);
  assert.equal(parseSave(JSON.stringify({ version: 1, state: { ...v1Snapshot, run: { mornings: [], id: 'x' } } })), null);
  assert.equal(parseSave(JSON.stringify({ version: 1, state: { ...v1Snapshot, run: { mornings: 'bad' } } })), null);

  // Exhaustive v2 validStory and validEncounters rejection checks.
  const validN4 = jumpToTime(createState(108, { night: 4, runId: 'v2-check' }), 185);
  validN4.run.mornings = [1, 2, 3].map((night) => ({
    night, safe: 3, wrecked: 0, unseen: 2, lost: 0, logged: 0, cumulativeWrecks: 0, relieved: false,
  }));
  validN4.run.encounters = [
    { night: 1, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 2, attempt: 0, launchSeen: false, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 3, attempt: 1, launchSeen: true, launchWrecked: false, distressSeen: true, distressAnswered: true, crateSeen: false, choice: 'distress' },
  ];
  validN4.story = { version: 1, choice: null, crateSeen: true, crateAfterimage: 0.5, crateLastSeen: { x: 180, y: -205 } };
  assert.notEqual(parseSave(serializeSave(validN4)), null);

  const basePayload = () => JSON.parse(serializeSave(validN4));
  for (const mutate of [
    (s) => { s.run.id = ''; },
    (s) => { s.run.id = 'x'.repeat(81); },
    (s) => { s.run.attempt = -1; },
    (s) => { s.run.attempt = 1.5; },
    (s) => { s.run.encounters = 'not-array'; },
    (s) => { s.run.encounters.pop(); },
    (s) => { s.run.encounters[0].extra = 1; },
    (s) => { s.run.encounters[0].night = 9; },
    (s) => { s.run.encounters[0].attempt = -1; },
    (s) => { s.run.encounters[0].launchSeen = 1; },
    (s) => { s.run.encounters[0].launchWrecked = true; },
    (s) => { s.run.encounters[2].choice = 'invalid'; },
    (s) => { s.run.encounters[0].choice = 'launch'; },
    (s) => { s.run.encounters[0].distressSeen = true; },
    (s) => { s.run.encounters[0].distressAnswered = true; },
    (s) => { s.run.encounters[2].distressSeen = false; s.run.encounters[2].distressAnswered = true; },
    (s) => { s.run.encounters[0].crateSeen = true; },
    (s) => { s.story.version = 2; },
    (s) => { s.story.extra = 1; },
    (s) => { s.story.choice = 'bad'; },
    (s) => { s.story.choice = 'launch'; },
    (s) => { s.story.crateSeen = 'true'; },
    (s) => { s.story.crateAfterimage = -0.01; },
    (s) => { s.story.crateAfterimage = 1.51; },
    (s) => { s.story.crateLastSeen = { x: 1e7, y: 0 }; },
    (s) => { s.story.crateSeen = true; s.story.crateLastSeen = null; },
    (s) => { s.story.crateSeen = false; s.story.crateLastSeen = { x: 0, y: 0 }; s.story.crateAfterimage = 0; },
    (s) => { s.story.crateSeen = false; s.story.crateLastSeen = null; s.story.crateAfterimage = 0.1; },
    (s) => {
      s.time = 179;
      s.fog = fogAt(4, 179);
      s.ships = s.ships.filter((ship) => ship.spawnTime <= 179);
    },
  ]) {
    const p = basePayload();
    mutate(p.state);
    assert.equal(parseSave(JSON.stringify(p)), null);
  }
});

let bootCounter = 0;
async function bootController({
  initialStorage = {},
  search = '?e2e=1&seed=108',
  webdriver = true,
  throwGetKeys = [],
  throwSetKeys = [],
} = {}) {
  const elements = new Map();
  const listeners = new Map();
  const docListeners = new Map();
  let activeElement = null;
  let lastFocusOptions = null;
  let rafCallback = null;

  function makeClassList() {
    const set = new Set();
    return {
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name); else set.delete(name);
        return next;
      },
      contains: (name) => set.has(name),
    };
  }

  function makeElement(id, tag = 'div') {
    const elListeners = new Map();
    const attrs = new Map();
    return {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      open: false,
      scrollLeft: 0,
      scrollWidth: 42,
      width: 1280,
      height: 720,
      children: [],
      classList: makeClassList(),
      appendChild(child) {
        this.children.push(child);
        if (this.tagName === 'SELECT' && this.children.length === 1 && this.value === '') {
          this.value = child.value ?? '';
        }
        return child;
      },
      replaceChildren(...next) {
        this.children = [...next];
        if (this.tagName === 'SELECT') {
          this.value = this.children[0]?.value ?? '';
        }
      },
      setAttribute(name, val) { attrs.set(name, String(val)); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      dispatchEvent(event) {
        for (const fn of elListeners.get(event.type) ?? []) fn(event);
        return !event.defaultPrevented;
      },
      click() { this.dispatchEvent({ type: 'click', preventDefault() {} }); },
      focus(opts) { activeElement = this; lastFocusOptions = opts ?? null; },
      blur() { if (activeElement === this) activeElement = null; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      getContext() {
        return {
          fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, font: '', textAlign: '',
          setTransform() {}, fillRect() {}, strokeRect() {}, save() {}, restore() {},
          translate() {}, rotate() {}, beginPath() {}, moveTo() {}, lineTo() {},
          quadraticCurveTo() {}, arc() {}, ellipse() {}, closePath() {}, clip() {},
          fill() {}, stroke() {}, fillText() {}, setLineDash() {},
          createRadialGradient() { return { addColorStop() {} }; },
        };
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; },
    };
  }

  const ids = [
    ['sea', 'canvas'], ['night-label', 'span'], ['clock', 'time'], ['bearing', 'p'],
    ['lens-state', 'span'], ['horn-state', 'span'], ['trust-state', 'span'],
    ['lamp-state', 'span'], ['morse-symbols', 'output'], ['morse-text', 'output'], ['morse-delivery', 'span'],
    ['start-panel', 'div'], ['title-controls', 'ul'], ['schedule-error', 'p'],
    ['resume-saved', 'button'], ['start', 'button'], ['save-status', 'p'], ['previous-record', 'p'],
    ['pause-panel', 'div'], ['pause-save-status', 'p'], ['resume', 'button'],
    ['help-panel', 'div'], ['controls-list', 'ul'], ['incoming-wpm', 'select'], ['show-reference', 'input'], ['close-help', 'button'],
    ['dawn-panel', 'div'], ['morning-label', 'p'], ['dawn-title', 'h2'], ['summary', 'p'],
    ['record-status', 'p'], ['dawn-save-status', 'p'], ['next-night', 'button'], ['restart', 'button'], ['new-run', 'button'],
    ['log-panel', 'dialog'], ['log-title', 'h2'], ['log-guidance', 'p'], ['log-form', 'form'],
    ['log-stamp', 'p'], ['log-what', 'select'], ['log-empty', 'p'], ['log-note', 'select'],
    ['add-log-entry', 'button'], ['log-status', 'p'], ['log-no-entries', 'p'], ['log-entries', 'ol'], ['previous-pages', 'ol'], ['close-log', 'button'],
    ['watch-controls', 'aside'], ['watch-controls-list', 'ul'],
    ['morse-reference', 'aside'], ['morse-alphabet', 'div'],
    ['controls-hint', 'p'], ['help', 'button'], ['mute', 'button'],
  ];
  for (const [id, tag] of ids) elements.set(id, makeElement(id, tag));
  elements.get('incoming-wpm').value = '8';
  elements.get('previous-record').hidden = true;
  elements.get('resume-saved').hidden = true;
  elements.get('morse-reference').hidden = true;

  const store = new Map(Object.entries(initialStorage));
  Object.defineProperty(globalThis, 'window', {
    value: {
      devicePixelRatio: 1,
      location: { search },
      matchMedia: () => ({ matches: false }),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(event) {
        for (const fn of listeners.get(event.type) ?? []) fn(event);
        return !event.defaultPrevented;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      hidden: false,
      get activeElement() { return activeElement; },
      getElementById(id) { return elements.get(id) ?? null; },
      createElement(tag) { return makeElement('', tag); },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatchEvent(event) {
        for (const fn of docListeners.get(event.type) ?? []) fn(event);
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: { webdriver }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => {
        if (throwGetKeys.includes(k)) throw new Error(`getItem(${k}) blocked`);
        return store.has(k) ? store.get(k) : null;
      },
      setItem: (k, v) => {
        if (throwSetKeys.includes(k)) throw new Error(`setItem(${k}) quota`);
        store.set(k, String(v));
      },
      removeItem: (k) => { store.delete(k); },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (fn) => { rafCallback = fn; return 1; },
    configurable: true,
    writable: true,
  });

  const mainUrl = new URL(`../js/main.js?mystery=${++bootCounter}`, import.meta.url);
  await import(mainUrl.href);

  return {
    $: (id) => elements.get(id),
    store,
    get activeElement() { return activeElement; },
    get lastFocusOptions() { return lastFocusOptions; },
    get rafCallback() { return rafCallback; },
    keeper: globalThis.window.__keeper,
    keydown(code, extra = {}) {
      let prevented = false;
      globalThis.window.dispatchEvent({
        type: 'keydown',
        code,
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault() { prevented = true; },
        ...extra,
      });
      return prevented;
    },
    keyup(code) {
      globalThis.window.dispatchEvent({ type: 'keyup', code });
    },
  };
}

test('main.js renders previous keeper pages, refreshes Night 5 ending from Silence to Report on dawn log close, gates Lost wreck text on everSeen, and prioritizes relief', async () => {
  // Build a Night 5 dawn state where Nights 1–4 are complete and Night 5 launch was seen and saved, but not yet logged.
  const night5Dawn = fastDawnState(108, { night: 5, runId: 'ui-ending-run' });
  night5Dawn.run.mornings = [1, 2, 3, 4].map((night) => ({
    night, safe: 5, wrecked: 0, unseen: 1, lost: 0, logged: 1, cumulativeWrecks: 0, relieved: false,
  }));
  night5Dawn.run.encounters = [
    { night: 1, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 2, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 3, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: true, distressAnswered: true, crateSeen: false, choice: 'distress' },
    { night: 4, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: true, choice: null },
  ];
  const launch5 = night5Dawn.ships.find((s) => s.id === MYSTERY.launch);
  launch5.everSeen = true;
  launch5.status = 'safe';
  launch5.wreckedAt = null;

  const priorEntries = [
    { seed: 108, night: 1, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'running dark', runId: 'ui-ending-run', attempt: 0 },
    { seed: 108, night: 2, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'ui-ending-run', attempt: 0 },
    { seed: 108, night: 3, time: 480, bearing: 40, what: { id: MYSTERY.distress, type: 'lifeboat' }, note: 'signalled SOS', runId: 'ui-ending-run', attempt: 0 },
    { seed: 108, night: 3, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'ui-ending-run', attempt: 0 },
    { seed: 108, night: 4, time: 180, bearing: 135, what: { id: MYSTERY.crate, type: 'crate' }, note: '', runId: 'ui-ending-run', attempt: 0 },
    { seed: 108, night: 4, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'ui-ending-run', attempt: 0 },
  ];

  const app = await bootController({
    initialStorage: {
      [SAVE_KEY]: serializeSave(night5Dawn),
      [LOG_KEY]: JSON.stringify({ version: LOG_VERSION, entries: priorEntries }),
    },
  });

  // Previous keeper's pages are rendered at startup.
  assert.deepEqual(
    app.$('previous-pages').children.map((li) => li.textContent),
    [...PREVIOUS_PAGES],
  );

  // Review morning 5 -> initially Silence because Night 5 launch is not yet logged.
  app.$('resume-saved').click();
  assert.equal(app.keeper.mode, 'dawn');
  assert.equal(app.$('dawn-title').textContent, 'Silence');
  assert.equal(
    app.$('record-status').textContent,
    'At relief, you close the station log. There is no complete account to hand over.',
  );

  // Open log from dawn, log the revealed Night 5 launch with 'same boat as before', close log -> refreshes to Report!
  app.keydown('KeyL');
  assert.equal(app.keeper.mode, 'log');
  app.$('log-what').value = MYSTERY.launch;
  app.$('log-what').dispatchEvent({ type: 'change' });
  assert.deepEqual(
    app.$('log-note').children.map((o) => o.value),
    ['', 'no name visible', 'running dark', 'same boat as before'],
  );
  app.$('log-note').value = 'same boat as before';
  app.$('log-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  app.keydown('KeyL');
  assert.equal(app.keeper.mode, 'dawn');
  assert.equal(app.$('dawn-title').textContent, 'Report');
  assert.equal(
    app.$('record-status').textContent,
    'At relief, you hand over the station log. The entries form an account in your own hand.',
  );

  // Lost with unseen launch wreck omits 'The launch is on the rocks.'; Lost with seen launch wreck includes it.
  const unseenLostDawn = structuredClone(night5Dawn);
  const unseenLaunch = unseenLostDawn.ships.find((s) => s.id === MYSTERY.launch);
  unseenLaunch.everSeen = false;
  unseenLaunch.status = 'wrecked';
  unseenLaunch.wreckedAt = 495;
  const unseenLostApp = await bootController({
    initialStorage: { [SAVE_KEY]: serializeSave(unseenLostDawn) },
  });
  unseenLostApp.$('resume-saved').click();
  assert.equal(unseenLostApp.$('dawn-title').textContent, 'Lost');
  assert.equal(
    unseenLostApp.$('record-status').textContent,
    'At relief, you leave the last page open. The watch is over.',
  );

  const seenLostDawn = structuredClone(unseenLostDawn);
  seenLostDawn.ships.find((s) => s.id === MYSTERY.launch).everSeen = true;
  seenLostDawn.ships.find((s) => s.id === MYSTERY.launch).lastSeen = {
    x: seenLostDawn.ships.find((s) => s.id === MYSTERY.launch).x,
    y: seenLostDawn.ships.find((s) => s.id === MYSTERY.launch).y,
    heading: seenLostDawn.ships.find((s) => s.id === MYSTERY.launch).heading,
    status: 'wrecked',
  };
  const seenLostApp = await bootController({
    initialStorage: { [SAVE_KEY]: serializeSave(seenLostDawn) },
  });
  seenLostApp.$('resume-saved').click();
  assert.equal(seenLostApp.$('dawn-title').textContent, 'Lost');
  assert.equal(
    seenLostApp.$('record-status').textContent,
    'At relief, you leave the last page open. The watch is over. The launch is on the rocks.',
  );

  // 3 cumulative wrecks on Night 5 -> Relieved of duty takes precedence over mystery endings.
  const relievedN5Dawn = structuredClone(seenLostDawn);
  relievedN5Dawn.run.mornings[0].wrecked = 2;
  relievedN5Dawn.run.mornings[0].cumulativeWrecks = 2;
  relievedN5Dawn.run.mornings[1].cumulativeWrecks = 2;
  relievedN5Dawn.run.mornings[2].cumulativeWrecks = 2;
  relievedN5Dawn.run.mornings[3].cumulativeWrecks = 2;
  const relievedApp = await bootController({
    initialStorage: {
      [SAVE_KEY]: serializeSave(relievedN5Dawn),
      [RECORD_KEY]: JSON.stringify({
        version: 3, seed: 108, night: 5, safe: 5, wrecked: 1, unseen: 1, lost: 0, logged: 0, cumulativeWrecks: 3, relieved: true,
      }),
    },
  });
  relievedApp.$('resume-saved').click();
  assert.equal(relievedApp.$('dawn-title').textContent, 'Relieved of duty');
  assert.match(relievedApp.$('record-status').textContent, /The Board has relieved you after three observed wrecks/);
});

test('main.js: seed query bounds, storage error fallbacks, HUD states, Morse delivery preview, controls, and event lifecycle', async () => {
  // 1. Seed parameter bounds and non-webdriver opt-out.
  assert.equal((await bootController({ search: '?e2e=1&seed=0' })).keeper.seed, 0);
  assert.equal((await bootController({ search: '?e2e=1&seed=4294967295' })).keeper.seed, 0xffffffff);
  assert.equal((await bootController({ search: '?e2e=1&seed=-1' })).keeper.seed, 108);
  assert.equal((await bootController({ search: '?e2e=1&seed=4294967296' })).keeper.seed, 108);
  assert.equal((await bootController({ search: '?e2e=1&seed=1.5' })).keeper.seed, 108);
  assert.equal((await bootController({ search: '?e2e=1' })).keeper.seed, 108);
  assert.equal((await bootController({ search: '?e2e=1&seed=7', webdriver: false })).keeper, undefined);

  // 2. Legacy v2 record display & storage getItem/setItem error resilience.
  const v2RecApp = await bootController({
    initialStorage: {
      [RECORD_KEY]: JSON.stringify({ version: 2, seed: 108, safe: 3, wrecked: 1, unseen: 2 }),
      [LOG_KEY]: '{corrupt-log',
      [SAVE_KEY]: '{corrupt-save',
    },
  });
  assert.equal(v2RecApp.$('previous-record').hidden, false);
  assert.equal(v2RecApp.$('previous-record').textContent, 'Last watch: 3 safe · 1 wrecked');
  assert.equal(v2RecApp.$('save-status').textContent, 'The saved watch could not be read. Take a fresh watch.');
  assert.equal(v2RecApp.store.has(SAVE_KEY), false);
  v2RecApp.keydown('KeyL');
  assert.equal(v2RecApp.$('log-status').textContent, 'The saved log could not be read. A fresh page is ready.');
  assert.equal(v2RecApp.activeElement.id, 'log-title');
  assert.deepEqual(v2RecApp.lastFocusOptions, { preventScroll: true });
  v2RecApp.$('log-panel').dispatchEvent({ type: 'cancel', preventDefault() {} });
  assert.equal(v2RecApp.keeper.mode, 'start');

  const blockedStorageApp = await bootController({
    throwGetKeys: [RECORD_KEY, LOG_KEY, SAVE_KEY],
    throwSetKeys: [RECORD_KEY, LOG_KEY, SAVE_KEY],
  });
  assert.equal(blockedStorageApp.$('previous-record').hidden, true);
  assert.equal(blockedStorageApp.$('save-status').textContent, 'This browser cannot save your watch. Keep this page open to continue.');
  blockedStorageApp.keydown('KeyL');
  assert.equal(blockedStorageApp.$('log-status').textContent, 'This browser cannot keep the log. Entries remain for this visit.');
  blockedStorageApp.$('close-log').click();
  assert.equal(blockedStorageApp.keeper.mode, 'start');

  // 3. Controls lists, Morse alphabet, HUD states, live Morse preview, delivery states, and dawn singular/plural + record quota error.
  assert.equal(blockedStorageApp.$('controls-list').children.length, 8);
  assert.equal(blockedStorageApp.$('title-controls').children.length, 8);
  assert.equal(blockedStorageApp.$('watch-controls-list').children.length, 8);
  assert.ok(blockedStorageApp.$('controls-hint').textContent.includes('    /    '));
  assert.equal(blockedStorageApp.$('morse-alphabet').children.length, 36);
  assert.equal(blockedStorageApp.$('morse-alphabet').children[0].textContent, 'A .-');
  assert.equal(blockedStorageApp.$('morse-alphabet').children[35].textContent, '9 ----.');

  // Start watch -> mode 'play', focus blurred, watch-controls visible at time < 8.
  blockedStorageApp.$('start').click();
  assert.equal(blockedStorageApp.keeper.mode, 'play');
  assert.equal(blockedStorageApp.activeElement, null);
  assert.equal(blockedStorageApp.$('night-label').textContent, 'Night 01 / First watch');
  assert.equal(blockedStorageApp.$('watch-controls').classList.contains('is-faded'), false);
  assert.equal(blockedStorageApp.$('watch-controls').getAttribute('aria-hidden'), 'false');
  assert.equal(blockedStorageApp.$('lens-state').textContent, 'Lens turning clockwise');
  assert.equal(blockedStorageApp.$('horn-state').textContent, 'Horn silent');
  assert.equal(blockedStorageApp.$('horn-state').classList.contains('sounding'), false);
  assert.equal(blockedStorageApp.$('lamp-state').textContent, '○ Lamp shuttered');
  assert.equal(blockedStorageApp.$('morse-symbols').textContent, '—');
  assert.equal(blockedStorageApp.$('morse-text').textContent, 'Key K to signal');
  assert.equal(blockedStorageApp.$('morse-delivery').textContent, 'Directed to the vessel in the beam');

  // Hold Space, H, and K -> live Morse preview & horn/lamp/lens HUD states.
  blockedStorageApp.keydown('Space');
  blockedStorageApp.keydown('KeyH');
  blockedStorageApp.keydown('KeyK');
  assert.equal(blockedStorageApp.$('watch-controls').classList.contains('is-faded'), true);
  assert.equal(blockedStorageApp.$('watch-controls').getAttribute('aria-hidden'), 'true');
  assert.equal(blockedStorageApp.$('lens-state').textContent, 'Lens held');
  blockedStorageApp.keeper.advance(0.1);
  assert.equal(blockedStorageApp.$('horn-state').textContent, 'Horn sounding');
  assert.equal(blockedStorageApp.$('horn-state').classList.contains('sounding'), true);
  assert.equal(blockedStorageApp.$('lamp-state').textContent, '● Lamp open');
  assert.equal(blockedStorageApp.$('lamp-state').classList.contains('sounding'), true);
  assert.equal(blockedStorageApp.$('morse-symbols').textContent, '·');
  assert.equal(blockedStorageApp.$('morse-text').textContent, 'E');
  assert.equal(blockedStorageApp.$('morse-symbols').scrollLeft, 42);
  assert.equal(blockedStorageApp.$('morse-text').scrollLeft, 42);
  assert.equal(blockedStorageApp.$('morse-delivery').textContent, 'Keying…');

  // Release K and advance past 7u gap with no vessel in beam -> 'Sent · no vessel in beam'.
  blockedStorageApp.keyup('KeyK');
  blockedStorageApp.keyup('KeyH');
  blockedStorageApp.keyup('Space');
  blockedStorageApp.keeper.advance(1.5);
  assert.equal(blockedStorageApp.$('morse-delivery').textContent, 'Sent · no vessel in beam');

  // Sweep until trawler is lit, then key and send a dot -> 'Sent · vessel in beam'.
  while (!blockedStorageApp.keeper.state.trawler.everSeen && blockedStorageApp.keeper.state.time < 30) {
    blockedStorageApp.keeper.advance(0.05);
  }
  blockedStorageApp.keydown('Space');
  blockedStorageApp.keydown('KeyK');
  blockedStorageApp.keeper.advance(0.1);
  blockedStorageApp.keyup('KeyK');
  blockedStorageApp.keeper.advance(1.5);
  assert.equal(blockedStorageApp.$('morse-delivery').textContent, 'Sent · vessel in beam');
  blockedStorageApp.keyup('Space');

  // Open log when trawler is revealed -> focus is 'log-what', submit with quota error -> visit-only message.
  blockedStorageApp.keydown('KeyL');
  assert.equal(blockedStorageApp.activeElement.id, 'log-what');
  blockedStorageApp.$('log-note').value = 'no name visible';
  blockedStorageApp.$('log-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  assert.equal(blockedStorageApp.$('log-status').textContent, 'Entry added for this visit. This browser could not save the log.');
  assert.equal(blockedStorageApp.$('log-no-entries').hidden, true);
  // Submit with invalid whatId -> validation message.
  blockedStorageApp.$('log-what').value = 'nonexistent';
  blockedStorageApp.$('log-form').dispatchEvent({ type: 'submit', preventDefault() {} });
  assert.equal(
    blockedStorageApp.$('log-status').textContent,
    'Choose a vessel revealed during this watch and a note from the list.',
  );
  blockedStorageApp.keydown('Escape');
  assert.equal(blockedStorageApp.keeper.mode, 'play');

  // Toggle help, show-reference, incoming-wpm, mute, pause/resume, blur/visibilitychange, and RAF frame.
  blockedStorageApp.$('help').click();
  assert.equal(blockedStorageApp.keeper.mode, 'help');
  assert.equal(blockedStorageApp.activeElement.id, 'close-help');
  blockedStorageApp.$('show-reference').checked = true;
  blockedStorageApp.$('show-reference').dispatchEvent({ type: 'change' });
  assert.equal(blockedStorageApp.$('morse-reference').hidden, false);
  blockedStorageApp.$('incoming-wpm').value = '5';
  blockedStorageApp.$('incoming-wpm').dispatchEvent({ type: 'change' });
  assert.equal(blockedStorageApp.keeper.state.settings.incomingWpm, 5);
  blockedStorageApp.$('close-help').click();
  assert.equal(blockedStorageApp.keeper.mode, 'play');

  blockedStorageApp.$('mute').click();
  assert.equal(blockedStorageApp.$('mute').getAttribute('aria-pressed'), 'true');
  assert.equal(blockedStorageApp.$('mute').textContent, 'Unmute horn');
  blockedStorageApp.$('mute').click();
  assert.equal(blockedStorageApp.$('mute').getAttribute('aria-pressed'), 'false');
  assert.equal(blockedStorageApp.$('mute').textContent, 'Mute horn');

  // Modifier keys and repeat keydowns are ignored; Escape pauses and resumes.
  assert.equal(blockedStorageApp.keydown('KeyP', { ctrlKey: true }), false);
  assert.equal(blockedStorageApp.keydown('KeyP', { metaKey: true }), false);
  assert.equal(blockedStorageApp.keydown('KeyP', { altKey: true }), false);
  assert.equal(blockedStorageApp.keydown('KeyP', { repeat: true }), true);
  assert.equal(blockedStorageApp.keeper.mode, 'play');
  blockedStorageApp.keydown('KeyP');
  assert.equal(blockedStorageApp.keeper.mode, 'pause');
  assert.equal(blockedStorageApp.activeElement.id, 'resume');
  assert.equal(blockedStorageApp.keydown('Space'), false, 'Space does not preventDefault outside play mode');
  blockedStorageApp.$('resume').click();
  assert.equal(blockedStorageApp.keeper.mode, 'play');

  globalThis.window.dispatchEvent({ type: 'blur' });
  assert.equal(blockedStorageApp.keeper.mode, 'pause');
  blockedStorageApp.keydown('KeyP');
  assert.equal(blockedStorageApp.keeper.mode, 'play');
  globalThis.document.hidden = true;
  globalThis.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(blockedStorageApp.keeper.mode, 'pause');
  blockedStorageApp.keydown('KeyP');

  // RAF frame callback advances play time capped at 0.1s per frame.
  const tBefore = blockedStorageApp.keeper.state.time;
  blockedStorageApp.rafCallback(1000);
  assert.equal(blockedStorageApp.keeper.state.time, tBefore);
  blockedStorageApp.rafCallback(1500);
  assert.ok(Math.abs(blockedStorageApp.keeper.state.time - (tBefore + 0.1)) < 1e-6);

  // Advance to Night 1 dawn from t = 539.95s with throwSetKeys: [RECORD_KEY] -> appends record storage error message.
  const nearDawnN1 = jumpToTime(createState(108, { night: 1, runId: 'near-dawn' }), NIGHT_SECONDS - 0.05);
  const recordErrApp = await bootController({
    initialStorage: { [SAVE_KEY]: serializeSave(nearDawnN1) },
    throwSetKeys: [RECORD_KEY],
  });
  recordErrApp.$('resume-saved').click();
  recordErrApp.keeper.advance(0.1);
  assert.equal(recordErrApp.keeper.mode, 'dawn');
  assert.match(recordErrApp.$('record-status').textContent, /This browser could not keep the morning record\.$/);
});

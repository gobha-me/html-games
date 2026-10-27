import test from 'node:test';
import assert from 'node:assert/strict';
import { MYSTERY } from '../js/mystery.js';
import { notesFor, assembleEntry, endingFor } from '../js/log.js';
import { serializeSave, parseSave } from '../js/save.js';
import {
  NIGHT_SECONDS,
  createState, step, summary, nextNight, restartNight,
  bearingTo, isLit, wreckage, encounterRecord,
} from '../js/sim.js';
import { keyingFor } from '../js/morse.js';

const HOLD = Object.freeze({ hold: true });

function stepWithWarnings(state, targetTime, extraInput = {}) {
  let current = state;
  // Warn the opening trawler at t = 40s on Nights 1–3 so cumulative observed wrecks stay < 3 across the 5-night run.
  if (current.time < 40 && targetTime >= 40 && current.phase === 'night' && current.nightParams.night <= 3) {
    current = step(current, extraInput, 40 - current.time);
    current = step(current, { ...extraInput, horn: true }, 0.05);
  }
  if (current.time < targetTime - 1e-8 && current.phase === 'night') {
    current = step(current, extraInput, targetTime - current.time);
  }
  return current;
}

function aimBeamTo(state, targetBearing) {
  const delta = ((targetBearing - state.beam + 360) % 360) / state.speed;
  return stepWithWarnings(state, state.time + delta);
}

function spotVessel(state, shipId) {
  let current = state;
  for (let i = 0; i < 1000; i += 1) {
    const ship = current.ships.find((candidate) => candidate.id === shipId);
    if (ship && isLit(current, ship)) {
      return step(current, HOLD, 0.02);
    }
    current = step(current, {}, 0.05);
  }
  assert.fail(`Failed to spot vessel ${shipId}`);
}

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

test('real simulation reaches Report (>3s light and Morse ROCKS), Silence, and Lost across five nights, and mid-night 3–5 save/resume equals uninterrupted stepping', () => {
  const entries = [];
  let state = createState(108, { runId: 'sim-five-nights' });

  // Night 1: spot and log mystery-launch at 04:40 (480s).
  state = stepWithWarnings(state, 480.05);
  state = spotVessel(state, MYSTERY.launch);
  assert.deepEqual(notesFor(state, MYSTERY.launch, entries), ['', 'no name visible', 'running dark']);
  const n1Entry = assembleEntry(state, MYSTERY.launch, 'running dark', entries);
  assert.notEqual(n1Entry, null);
  entries.push(n1Entry);
  assert.equal(
    notesFor(state, MYSTERY.launch, entries).includes('same boat as before'),
    false,
    'same-night log entry never unlocks same boat as before on Night 1',
  );
  state = stepWithWarnings(state, NIGHT_SECONDS);
  assert.equal(endingFor(state, entries), null, 'endingFor is null before Night 5');
  state = nextNight(state);

  // Night 2: mystery-coaster asks WHAT LIGHT at 210s and replies R to SKR; mystery-launch returns at 480s.
  state = stepWithWarnings(state, 210.05);
  const coaster = state.ships.find((s) => s.id === MYSTERY.coaster);
  assert.ok(coaster);
  assert.equal(coaster.askedLight, true);
  assert.deepEqual(coaster.reply.flashes, keyingFor('WHAT LIGHT', 8));
  state = spotVessel(state, MYSTERY.coaster);
  state = keyMorseMessage(state, 'SKR');
  assert.equal(state.morse.lastMessage.recipient, MYSTERY.coaster);
  assert.deepEqual(state.ships.find((s) => s.id === MYSTERY.coaster).reply.flashes, keyingFor('R', 8));

  state = stepWithWarnings(state, 480.05);
  state = spotVessel(state, MYSTERY.launch);
  assert.deepEqual(
    notesFor(state, MYSTERY.launch, entries),
    ['', 'no name visible', 'running dark', 'same boat as before'],
  );
  entries.push(assembleEntry(state, MYSTERY.launch, 'same boat as before', entries));
  state = stepWithWarnings(state, NIGHT_SECONDS);
  state = nextNight(state);

  // Night 3: simultaneous distress lifeboat at the Teeth and mystery-launch at 480s.
  // Illuminate distress lifeboat first, verify mid-night 3 save/resume equality through dawn, log SOS, answer with K, and log launch.
  const distressPlan = state.schedule.find((s) => s.id === MYSTERY.distress);
  state = stepWithWarnings(state, 470);
  state = aimBeamTo(state, distressPlan.bearing);
  state = stepWithWarnings(state, 480.05, HOLD);
  assert.equal(state.story.choice, 'distress');
  assert.deepEqual(notesFor(state, MYSTERY.distress, entries), ['', 'no name visible', 'signalled SOS']);
  entries.push(assembleEntry(state, MYSTERY.distress, 'signalled SOS', entries));

  const savedMidNight3 = parseSave(serializeSave(state));
  assert.deepEqual(savedMidNight3, state, 'Night 3 mid-watch round-trip');
  const finishNight3 = (s) => {
    let cur = keyMorseMessage(s, 'K');
    assert.equal(cur.ships.find((v) => v.id === MYSTERY.distress).status, 'safe');
    cur = spotVessel(cur, MYSTERY.launch);
    return cur;
  };
  state = finishNight3(state);
  const resumedAfterLaunch3 = finishNight3(savedMidNight3);
  entries.push(assembleEntry(state, MYSTERY.launch, 'same boat as before', entries));
  state = stepWithWarnings(state, NIGHT_SECONDS);
  assert.deepEqual(stepWithWarnings(resumedAfterLaunch3, NIGHT_SECONDS), state, 'Night 3 resumed dawn equals uninterrupted dawn');
  state = nextNight(state);

  // Night 4: reveal and log drifting crate after 180s, observe mystery-skipper WHO KEEPS at 210s, log launch at 480s, and verify mid-night 4 save/resume through dawn.
  state = stepWithWarnings(state, 185);
  const crate = wreckage(state);
  assert.notEqual(crate, null);
  state = aimBeamTo(state, bearingTo(crate));
  state = step(state, HOLD, 0.05);
  assert.equal(state.story.crateSeen, true);
  assert.deepEqual(notesFor(state, MYSTERY.crate, entries), ['', 'no name visible']);
  entries.push(assembleEntry(state, MYSTERY.crate, 'no name visible', entries));

  state = stepWithWarnings(state, 210.05);
  const skipper = state.ships.find((s) => s.id === MYSTERY.skipper);
  assert.ok(skipper);
  assert.equal(skipper.askedLight, false);
  assert.deepEqual(skipper.reply.flashes, keyingFor('WHO KEEPS', 8));

  state = stepWithWarnings(state, 480.05);
  state = spotVessel(state, MYSTERY.launch);
  entries.push(assembleEntry(state, MYSTERY.launch, 'same boat as before', entries));
  const savedMidNight4 = parseSave(serializeSave(state));
  assert.deepEqual(savedMidNight4, state, 'Night 4 mid-watch round-trip');
  state = stepWithWarnings(state, NIGHT_SECONDS);
  assert.deepEqual(stepWithWarnings(savedMidNight4, NIGHT_SECONDS), state, 'Night 4 resumed dawn equals uninterrupted dawn');
  state = nextNight(state);

  // Night 5: step once to 380.05s and spot mystery-launch, then test >3s light, <3s Morse ROCKS, Silence, Lost, and mid-night 5 save/resume.
  const night5AtLaunch = spotVessel(stepWithWarnings(state, 380.05), MYSTERY.launch);

  // Night 5 branch A: warn launch with >3s of continuous light -> Report, plus mid-night 5 save/resume equality.
  let night5Light = night5AtLaunch;
  const n5Entry = assembleEntry(night5Light, MYSTERY.launch, 'same boat as before', entries);
  assert.notEqual(n5Entry, null);
  const fullEntries = [...entries, n5Entry];
  night5Light = step(night5Light, HOLD, 3.05);
  assert.equal(night5Light.ships.find((s) => s.id === MYSTERY.launch).response, 'flee');

  const savedMidNight5 = parseSave(serializeSave(night5Light));
  assert.deepEqual(savedMidNight5, night5Light, 'Night 5 mid-watch round-trip');
  const resumedNight5Dawn = stepWithWarnings(savedMidNight5, NIGHT_SECONDS);
  night5Light = stepWithWarnings(night5Light, NIGHT_SECONDS);
  assert.deepEqual(resumedNight5Dawn, night5Light, 'Night 5 resumed dawn equals uninterrupted dawn');
  assert.equal(summary(night5Light).relieved, false);
  assert.equal(endingFor(night5Light, fullEntries), 'Report');

  // Night 5 branch B: warn launch with directed Morse ROCKS in <3s of light -> Report.
  let night5Morse = { ...night5AtLaunch, beam: (night5AtLaunch.beam + 90) % 360 };
  const morseEntry = assembleEntry(night5AtLaunch, MYSTERY.launch, 'running dark', entries);
  night5Morse = keyMorseMessage(night5Morse, 'ROCKS', { aimAtId: MYSTERY.launch });
  const morseLaunch = night5Morse.ships.find((s) => s.id === MYSTERY.launch);
  assert.equal(night5Morse.morse.lastMessage.recipient, MYSTERY.launch);
  assert.ok(morseLaunch.litSeconds < 3, `expected litSeconds < 3, got ${morseLaunch.litSeconds}`);
  assert.equal(morseLaunch.response, 'flee');
  assert.equal(morseLaunch.reply, null, 'smuggler launch flees silently without Morse reply');
  night5Morse = stepWithWarnings(night5Morse, NIGHT_SECONDS);
  assert.equal(endingFor(night5Morse, [...entries, morseEntry]), 'Report');

  // Night 5 branch C: launch saved, but log is incomplete (missing Night 5 launch or crate) -> Silence.
  assert.equal(endingFor(night5Light, entries), 'Silence');
  assert.equal(endingFor(night5Light, fullEntries.filter((e) => e.what.id !== MYSTERY.crate)), 'Silence');

  // Night 5 branch D: restart Night 5 and leave the rockbound launch unwarned -> wrecks on rock/reef -> Lost.
  const retriedNight5 = restartNight(night5Light);
  assert.equal(retriedNight5.run.attempt, 1);
  const night5Lost = stepWithWarnings(retriedNight5, NIGHT_SECONDS);
  const wreckedLaunch = night5Lost.ships.find((s) => s.id === MYSTERY.launch);
  assert.equal(wreckedLaunch.status, 'wrecked');
  assert.notEqual(wreckedLaunch.wreckedAt, null);
  assert.equal(encounterRecord(night5Lost).launchWrecked, true);
  assert.equal(endingFor(night5Lost, fullEntries), 'Lost');
});

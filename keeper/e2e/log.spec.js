import { test, expect } from '@playwright/test';
import { MYSTERY, PREVIOUS_PAGES } from '../js/mystery.js';
import { LOG_KEY, LOG_VERSION } from '../js/log.js';
import { SAVE_KEY, serializeSave } from '../js/save.js';
import { createState, step, bearingTo, wreckage, fogAt, NIGHT_SECONDS } from '../js/sim.js';

async function advance(page, seconds) {
  await page.evaluate((dt) => window.__keeper.advance(dt), seconds);
}
async function snapshot(page) {
  return page.evaluate(() => window.__keeper.state);
}

test('L opens and closes the keeper’s log, freezes the watch, cancels horn and Morse, and persists revealed sightings', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-01-01T18:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T18:00:01Z'));
  await page.goto('/keeper/?e2e=1&seed=108');
  await page.getByRole('button', { name: 'Take the watch' }).click();

  // Before any ship is lit, the sighting selector and submit button are disabled.
  await page.keyboard.press('l');
  await expect(page.locator('#log-panel')).toBeVisible();
  await expect(page.locator('#log-what')).toBeDisabled();
  await expect(page.locator('#add-log-entry')).toBeDisabled();
  await expect(page.locator('#log-empty')).toBeVisible();
  await page.keyboard.press('l');
  await expect(page.locator('#log-panel')).toBeHidden();

  // Sweep until the beam reveals the opening trawler, then hold Space + H + K and open the log.
  await page.evaluate(() => {
    while (!window.__keeper.state.trawler.everSeen && window.__keeper.state.time < 30) {
      window.__keeper.advance(0.05);
    }
  });
  await page.keyboard.down('Space');
  await page.keyboard.down('h');
  await page.keyboard.down('k');
  await advance(page, 0.1);
  expect((await snapshot(page)).horn).toBe(true);
  expect((await snapshot(page)).lamp).toBe(true);

  await page.keyboard.press('l');
  await expect(page.locator('#log-panel')).toBeVisible();
  const frozen = await snapshot(page);
  expect(frozen.horn).toBe(false);
  expect(frozen.lamp).toBe(false);
  expect(frozen.morse.events).toEqual([]);

  // While open, gameplay inputs and simulation ticks are frozen.
  await page.keyboard.press('h');
  await page.keyboard.press('k');
  await advance(page, 5);
  expect(await snapshot(page)).toEqual(frozen);

  // Record the revealed trawler with a preset note, close, and verify fresh presses are required.
  await expect(page.locator('#log-what')).toBeEnabled();
  await page.locator('#log-note').selectOption('no name visible');
  await page.locator('#add-log-entry').click();
  await expect(page.locator('#log-entries li')).toHaveCount(1);
  await expect(page.locator('#log-entries li').first()).toContainText('Trawler · no name visible');

  await page.keyboard.press('l');
  await expect(page.locator('#log-panel')).toBeHidden();
  await page.keyboard.up('Space');
  await page.keyboard.up('h');
  await page.keyboard.up('k');
  await advance(page, 1.5);
  const afterClose = await snapshot(page);
  expect(afterClose.horn).toBe(false);
  expect(afterClose.lamp).toBe(false);
  expect(afterClose.morse.lastMessage).toBeNull();
  expect(afterClose.beam).not.toBe(frozen.beam);
});

test('1280×720 mystery log pages, gated crate/recognition options, and Night 5 Silence → Report & Lost ending panels', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.clock.install({ time: new Date('2026-01-01T18:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T18:00:01Z'));

  // 1. Build a Night 4 mid-watch save at t = 181s (beam 30°, before sweeping ~139° crate) with prior Night 1–3 sightings/entries.
  let night4State = step(createState(108, { night: 4, runId: 'e2e-mystery' }), {}, 181);
  night4State.run.mornings = [1, 2, 3].map((night) => ({
    night, safe: 5, wrecked: 0, unseen: 1, lost: 0, logged: 1, cumulativeWrecks: 0, relieved: false,
  }));
  night4State.run.encounters = [
    { night: 1, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 2, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: false, choice: null },
    { night: 3, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: true, distressAnswered: true, crateSeen: false, choice: 'distress' },
  ];
  const entriesN1ToN3 = [
    { seed: 108, night: 1, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'running dark', runId: 'e2e-mystery', attempt: 0 },
    { seed: 108, night: 2, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'e2e-mystery', attempt: 0 },
    { seed: 108, night: 3, time: 480, bearing: 40, what: { id: MYSTERY.distress, type: 'lifeboat' }, note: 'signalled SOS', runId: 'e2e-mystery', attempt: 0 },
    { seed: 108, night: 3, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'e2e-mystery', attempt: 0 },
  ];

  await page.goto('/keeper/?e2e=1&seed=108');
  await page.evaluate(({ saveKey, saveRaw, logKey, logRaw }) => {
    localStorage.setItem(saveKey, saveRaw);
    localStorage.setItem(logKey, logRaw);
  }, {
    saveKey: SAVE_KEY,
    saveRaw: serializeSave(night4State),
    logKey: LOG_KEY,
    logRaw: JSON.stringify({ version: LOG_VERSION, entries: entriesN1ToN3 }),
  });
  await page.reload();
  await page.getByRole('button', { name: 'Resume night 4 →' }).click();

  // Before lighting the crate on Night 4, open the log: previous keeper's 4 pages are present, crate is absent.
  await page.keyboard.press('l');
  await expect(page.locator('#previous-pages li')).toHaveCount(4);
  for (let i = 0; i < PREVIOUS_PAGES.length; i += 1) {
    await expect(page.locator('#previous-pages li').nth(i)).toHaveText(PREVIOUS_PAGES[i]);
  }
  await expect(page.locator('#log-what option[value="mystery-crate"]')).toHaveCount(0);
  await page.keyboard.press('l');

  // Sweep the beam onto the drifting crate at (180, -205), then verify Crate · Board’s mark appears in the log.
  const crateBearing = bearingTo(wreckage(night4State));
  await page.evaluate((target) => {
    const s = window.__keeper.state;
    const delta = ((target - s.beam + 360) % 360) / s.speed;
    window.__keeper.advance(delta);
    window.__keeper.advance(0.05);
  }, crateBearing);
  expect((await snapshot(page)).story.crateSeen).toBe(true);

  await page.keyboard.press('l');
  await expect(page.locator('#log-what option[value="mystery-crate"]')).toContainText('Crate · Board’s mark');
  await page.locator('#log-what').selectOption(MYSTERY.crate);
  const crateNotes = await page.locator('#log-note option').allInnerTexts();
  expect(crateNotes).toEqual(['No note', 'no name visible']);
  await page.locator('#add-log-entry').click();
  await expect(page.locator('#log-entries li').last()).toHaveText('Night 4 · 22:05 · 042° · Crate · Board’s mark');
  await page.keyboard.press('l');

  // 2. Load Night 5 dawn where Nights 1–4 evidence is complete and Night 5 launch is seen & safe, but not yet logged.
  const night5Dawn = step(createState(108, { night: 5, runId: 'e2e-mystery' }), {}, NIGHT_SECONDS);
  night5Dawn.run.mornings = [1, 2, 3, 4].map((night) => ({
    night, safe: 5, wrecked: 0, unseen: 1, lost: 0, logged: 1, cumulativeWrecks: 0, relieved: false,
  }));
  night5Dawn.run.encounters = [
    ...night4State.run.encounters,
    { night: 4, attempt: 0, launchSeen: true, launchWrecked: false, distressSeen: false, distressAnswered: false, crateSeen: true, choice: null },
  ];
  const launch5 = night5Dawn.ships.find((s) => s.id === MYSTERY.launch);
  launch5.everSeen = true;
  launch5.status = 'safe';
  launch5.wreckedAt = null;

  const entriesN1ToN4 = [
    ...entriesN1ToN3,
    { seed: 108, night: 4, time: 185, bearing: 135, what: { id: MYSTERY.crate, type: 'crate' }, note: '', runId: 'e2e-mystery', attempt: 0 },
    { seed: 108, night: 4, time: 480, bearing: 10, what: { id: MYSTERY.launch, type: 'speedboat' }, note: 'same boat as before', runId: 'e2e-mystery', attempt: 0 },
  ];

  await page.evaluate(({ saveKey, saveRaw, logKey, logRaw }) => {
    localStorage.setItem(saveKey, saveRaw);
    localStorage.setItem(logKey, logRaw);
  }, {
    saveKey: SAVE_KEY,
    saveRaw: serializeSave(night5Dawn),
    logKey: LOG_KEY,
    logRaw: JSON.stringify({ version: LOG_VERSION, entries: entriesN1ToN4 }),
  });
  await page.reload();
  await page.getByRole('button', { name: 'Review morning 5 →' }).click();

  await expect(page.locator('#dawn-panel')).toBeVisible();
  await expect(page.locator('#dawn-title')).toHaveText('Silence');
  await expect(page.locator('#record-status')).toHaveText(
    'At relief, you close the station log. There is no complete account to hand over.',
  );

  // Open the log from Night 5 dawn, log the Night 5 launch with 'same boat as before', and close -> upgrades to Report!
  await page.keyboard.press('l');
  await page.locator('#log-what').selectOption(MYSTERY.launch);
  await page.locator('#log-note').selectOption('same boat as before');
  await page.locator('#add-log-entry').click();
  await page.keyboard.press('l');
  await expect(page.locator('#dawn-title')).toHaveText('Report');
  await expect(page.locator('#record-status')).toHaveText(
    'At relief, you hand over the station log. The entries form an account in your own hand.',
  );
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBe(0);

  // 3. Verify Lost ending panel with unseen wreck vs seen wreck.
  const lostUnseen = structuredClone(night5Dawn);
  lostUnseen.time = NIGHT_SECONDS;
  lostUnseen.fog = fogAt(5, NIGHT_SECONDS);
  const wreckShip = lostUnseen.ships.find((s) => s.id === MYSTERY.launch);
  wreckShip.everSeen = false;
  wreckShip.status = 'wrecked';
  wreckShip.wreckedAt = 495;

  await page.evaluate(({ saveKey, saveRaw }) => {
    localStorage.setItem(saveKey, saveRaw);
  }, { saveKey: SAVE_KEY, saveRaw: serializeSave(lostUnseen) });
  await page.reload();
  await page.getByRole('button', { name: 'Review morning 5 →' }).click();
  await expect(page.locator('#dawn-title')).toHaveText('Lost');
  await expect(page.locator('#record-status')).toHaveText(
    'At relief, you leave the last page open. The watch is over.',
  );

  const lostSeen = structuredClone(lostUnseen);
  const seenWreck = lostSeen.ships.find((s) => s.id === MYSTERY.launch);
  seenWreck.everSeen = true;
  seenWreck.lastSeen = { x: seenWreck.x, y: seenWreck.y, heading: seenWreck.heading, status: 'wrecked' };

  await page.evaluate(({ saveKey, saveRaw }) => {
    localStorage.setItem(saveKey, saveRaw);
  }, { saveKey: SAVE_KEY, saveRaw: serializeSave(lostSeen) });
  await page.reload();
  await page.getByRole('button', { name: 'Review morning 5 →' }).click();
  await expect(page.locator('#dawn-title')).toHaveText('Lost');
  await expect(page.locator('#record-status')).toHaveText(
    'At relief, you leave the last page open. The watch is over. The launch is on the rocks.',
  );
});

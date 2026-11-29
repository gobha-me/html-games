import { test, expect } from '@playwright/test';

const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1600, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
];
const FOG = 0.16;
const SOUTHERN_LAUNCH = { x: 0, y: 330 };

test.use({ deviceScaleFactor: 1, reducedMotion: 'reduce' });

async function openWatch(page) {
  // Set up a fixed simulation frame through the existing advance hook. The
  // game's normal draw path updates both the sea canvas and the gameplay DOM.
  await page.route((url) => url.pathname === '/keeper/js/sim.js' && !url.search, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `
      export * from './sim.js?viewport-fixture=original';
      import { step as realStep } from './sim.js?viewport-fixture=original';
      export function step(state, input, seconds) {
        return realStep(window.__viewportFrame ?? state, input, seconds);
      }
    `,
  }));

  await page.clock.install({ time: new Date('2026-01-01T18:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T18:00:01Z'));
  await page.goto('/keeper/?e2e=1');
  await page.getByRole('button', { name: 'Take the watch' }).click();
}

async function capture(page, position, { present = true, beamOffset = 0 } = {}) {
  const observation = await page.evaluate(async ({ position, present, beamOffset, fog }) => {
    const { bearingTo, createState, fogReach, installSpecialty, perception, specialtyApproach, wrapBearing }
      = await import('/keeper/js/sim.js');
    const { LAMP, toScreen } = await import('/keeper/js/renderer.js');
    const bearing = bearingTo(position);
    const range = Math.hypot(position.x, position.y);
    const empty = {
      ...createState(108), time: 12, fog, beam: wrapBearing(bearing + beamOffset), ships: [], trawler: null,
    };
    const state = present ? installSpecialty(empty, specialtyApproach({
      id: 'viewport-dark-launch', type: 'speedboat', bearing, spawnRange: range, spawnTime: empty.time,
    })) : empty;
    if (present) Object.assign(state.ships[0], position, { everSeen: true });
    window.__viewportFrame = state;
    try {
      window.__keeper.advance(0);
    } finally {
      delete window.__viewportFrame;
    }

    const drawn = window.__keeper.state;
    const canvas = document.getElementById('sea');
    const ship = drawn.ships[0];
    return {
      dimensions: { width: canvas.width, height: canvas.height },
      beam: drawn.beam,
      fogReach: fogReach(drawn.fog),
      range,
      view: ship ? perception(drawn, ship) : null,
      lamp: toScreen(LAMP, canvas),
      hull: toScreen(position, canvas),
    };
  }, { position, present, beamOffset, fog: FOG });
  expect(observation.dimensions).toEqual(page.viewportSize());
  expect(observation.view === null).toBe(!present);
  return { ...observation, image: await page.screenshot() };
}

async function changedPixels(page, empty, occupied) {
  // Keep the beam identical between frames, including its fog and HUD bearing.
  expect(empty.beam).toBe(occupied.beam);
  if (empty.image.equals(occupied.image)) return { total: 0, hull: 0, southEdge: 0 };

  return page.evaluate(async ({ images, lamp, hull }) => {
    async function readScreenshot(encoded) {
      const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    }

    const [before, after] = await Promise.all(images.map(readScreenshot));
    const { width, height } = before;
    const edgeX = lamp.x + (hull.x - lamp.x) * (height - lamp.y) / (hull.y - lamp.y);
    const hullRadiusX = 18 * width / 1280;
    const hullRadiusY = 18 * height / 720;
    const edgeRadiusX = 32 * width / 1280;
    const edgeDepth = 32 * height / 720;
    const counts = { total: 0, hull: 0, southEdge: 0 };

    // A visible cue should change several pixels by more than a rounding error.
    for (let offset = 0; offset < before.data.length; offset += 4) {
      const difference = Math.max(
        Math.abs(before.data[offset] - after.data[offset]),
        Math.abs(before.data[offset + 1] - after.data[offset + 1]),
        Math.abs(before.data[offset + 2] - after.data[offset + 2]),
      );
      if (difference < 8) continue;
      const x = (offset / 4) % width + 0.5;
      const y = Math.floor(offset / 4 / width) + 0.5;
      counts.total++;
      if (Math.abs(x - hull.x) <= hullRadiusX && Math.abs(y - hull.y) <= hullRadiusY) counts.hull++;
      if (hull.y >= height && y >= height - edgeDepth && Math.abs(x - edgeX) <= edgeRadiusX) counts.southEdge++;
    }
    return counts;
  }, { images: [empty.image.toString('base64'), occupied.image.toString('base64')], lamp: occupied.lamp, hull: occupied.hull });
}

function expectDarkLaunch(frame, position, lit) {
  expect(frame.view).toMatchObject({
    lit,
    hull: lit ? position : null,
    runningLights: false,
    signal: false,
  });
}

function expectVisibleLaunch({ hull, southEdge }) {
  expect(Math.max(hull, southEdge),
    `expected a visible hull or a south-edge indicator on the launch's bearing (hull ${hull}, edge ${southEdge} pixels)`)
    .toBeGreaterThanOrEqual(4);
}

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test('shows the hull of an on-screen lit dark launch', async ({ page }) => {
      await openWatch(page);
      const position = { x: 0, y: -250 };
      const empty = await capture(page, position, { present: false });
      const launch = await capture(page, position);
      expectDarkLaunch(launch, position, true);
      expect((await changedPixels(page, empty, launch)).hull, 'visible hull pixels').toBeGreaterThanOrEqual(4);
    });

    test('#140: shows the southern lit launch and hides it when the beam moves away', async ({ page }) => {
      await openWatch(page);
      const emptyWithBeamAway = await capture(page, SOUTHERN_LAUNCH, { present: false, beamOffset: 90 });
      const emptyWithBeamOn = await capture(page, SOUTHERN_LAUNCH, { present: false });
      const lit = await capture(page, SOUTHERN_LAUNCH);
      const unlit = await capture(page, SOUTHERN_LAUNCH, { beamOffset: 90 });

      expectDarkLaunch(lit, SOUTHERN_LAUNCH, true);
      expectDarkLaunch(unlit, SOUTHERN_LAUNCH, false);
      expect((await changedPixels(page, emptyWithBeamAway, unlit)).total, 'the unlit launch must stay hidden').toBe(0);
      expectVisibleLaunch(await changedPixels(page, emptyWithBeamOn, lit));
    });
  });
}

test('shows an oblique southern launch just inside fog reach on its own bearing', async ({ page }) => {
  await openWatch(page);
  const position = { x: 150, y: 438 };
  const empty = await capture(page, position, { present: false });
  const launch = await capture(page, position);
  expect(launch.fogReach - launch.range).toBeGreaterThan(0);
  expect(launch.fogReach - launch.range).toBeLessThan(2);
  expectDarkLaunch(launch, position, true);
  expectVisibleLaunch(await changedPixels(page, empty, launch));
});

test('keeps a dark launch just beyond fog reach hidden even when the beam points at it', async ({ page }) => {
  await openWatch(page);
  const position = { x: 150, y: 442 };
  const empty = await capture(page, position, { present: false });
  const launch = await capture(page, position);
  expect(launch.range - launch.fogReach).toBeGreaterThan(0);
  expect(launch.range - launch.fogReach).toBeLessThan(2);
  expectDarkLaunch(launch, position, false);
  expect((await changedPixels(page, empty, launch)).total, 'there must be no cue beyond fog reach').toBe(0);
});

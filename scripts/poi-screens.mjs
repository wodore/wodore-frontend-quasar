/**
 * POI / presence screenshot matrix — cartography review captures.
 *
 * Drives the Wodore app through a grid of {scene × zoom × device × overlay
 * state}, waits until the map is IDLE (splash gone, style + tiles loaded,
 * nothing moving), asserts the camera and saves a full-resolution PNG per
 * cell. The output is what a style review needs: the SAME views before and
 * after a backend style change, comparable one by one, plus a manifest with
 * the served POI layers (floors, icon ladders, overlap flags) so a reviewer
 * knows WHAT produced a frame.
 *
 * Usage:
 *   node scripts/poi-screens.mjs [--base URL] [--out DIR] [--tag NAME]
 *       [--scenes bern,zurich,…] [--zooms 12,13,14,15,16,17]
 *       [--devices mobile,desktop] [--overlays none,accommodations]
 *       [--basemap SLUG] [--dark] [--lang de|en] [--sheet] [--mapy]
 *
 *   --mapy      also capture Mapy.com (the Mapy.cz successor — the owner's
 *               reference cartography) at the same scenes/zooms into
 *               `<out>/mapy/`; best-effort, never fails the run.
 *   --base      app origin (default http://localhost:5430 — the lane dev
 *               server). The app's API host is baked at build time, so the
 *               captures show whatever backend THAT dev server talks to.
 *   --tag       label for the run (default "run"); output dir defaults to
 *               `.poi-screens/<tag>-<timestamp>/`.
 *   --scenes    comma list of SCENES keys (default: all).
 *   --zooms     comma list of integer zooms (default 12–17).
 *   --devices   mobile (360×800 CSS @3 — the owner's phone aspect) and/or
 *               desktop (1440×900 @1).
 *   --overlays  comma list of overlay STATES, one pass each: `none` (all
 *               overlays off → the basemap's PASSIVE presence is what
 *               renders) or `+slug+slug` (the listed overlays active, their
 *               presence replaced) — e.g. `none,accommodations` runs a
 *               presence pass and an accommodations-overlay pass;
 *               `restaurant+transport-stops` runs both overlays together.
 *               `-` = no app pass at all (reference-only run with --mapy).
 *   --sheet     also write per-(overlay,device) contact sheets (sheet.html →
 *               SHEET.png) — a human index only; reviewers and vision agents
 *               work from the individual full-res PNGs.
 *
 * Output: `<out>/<overlay-state>/<scene>/z<ZZ>-<device>.png`,
 *         `<out>/manifest.json` (every capture: file, camera, asserted,
 *         duration) and `<out>/layers-<device>.json` (the POI layers of the
 *         served basemap + overlays: minzoom, icon-size ladder, overlap
 *         flags, filter — the "size and when" facts under review).
 *
 * One page per (device × overlay pass): the app boots once, every further
 * view is a `jumpTo` on the dev map handle — a frame costs ~2s, not a boot.
 *
 * Env: POI_SCREENS_CHROMIUM_ARGS — extra Chromium flags (`|`-separated), e.g.
 *      `--host-resolver-rules=MAP home 100.64.0.1` when the machine cannot
 *      resolve the MagicDNS name the preview's API/tile URLs carry.
 *
 * Exit code 1 when any capture could not be asserted (never trust a
 * wrong-state frame — the visual-verification rule).
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync, readFileSync } from 'fs';
import { resolve } from 'path';

// ── args ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const list = (name, fallback) =>
  String(opt(name, fallback))
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

const BASE = (opt('base', 'http://localhost:5430') || '').replace(/\/+$/, '');
const TAG = opt('tag', 'run');
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = resolve(opt('out', `.poi-screens/${TAG}-${TS}`));
const SCENES_WANTED = list('scenes', '');
const ZOOMS = list('zooms', '12,13,14,15,16,17').map(z => Number.parseInt(z, 10));
const DEVICES = list('devices', 'mobile,desktop');
// `-` = reference-only run (--mapy): no app pass.
const OVERLAY_PASSES = list('overlays', 'none,accommodations').filter(p => p !== '-');
const BASEMAP = opt('basemap', '');
const DARK = flag('dark');
const LANG = opt('lang', 'en');
const SHEET = flag('sheet');
const MAPY = flag('mapy');
const SETTLE_MS = Number(opt('settle', '2500'));
const BOOT_SETTLE_MS = Number(opt('boot-settle', '6000'));

if (!BASE.startsWith('http')) {
  console.error('poi-screens: --base must be an http(s) origin');
  process.exit(2);
}
if (ZOOMS.some(z => Number.isNaN(z))) {
  console.error('poi-screens: --zooms must be integers');
  process.exit(2);
}

// ── scenes ──────────────────────────────────────────────────────────────
// Centers chosen for POI density: the Bern frame mirrors the owner's
// 2026-12-24 phone screenshot (Neufeld / Lorraine / Mattenhof at z14).
const SCENES = {
  // Bern: the HB station area — the old centre (Lorraine, on the Aare)
  // showed water at z16–17 and nothing to judge there (advisor note).
  bern: { lat: 46.949, lng: 7.4392, label: 'Bern (HB / old town)' },
  zurich: { lat: 47.3769, lng: 8.5417, label: 'Zürich HB' },
  basel: { lat: 47.5596, lng: 7.5886, label: 'Basel SBB / center' },
  lucerne: { lat: 47.0502, lng: 8.3093, label: 'Luzern center' },
  interlaken: { lat: 46.686, lng: 7.863, label: 'Interlaken (Höheweg)' },
  eyholz: { lat: 46.296186, lng: 7.9156, label: 'Eyholz / Brigerbad (Valais)' },
  kandersteg: { lat: 46.4947, lng: 7.674, label: 'Kandersteg (alpine village)' },
};
const sceneKeys = SCENES_WANTED.length ? SCENES_WANTED : Object.keys(SCENES);
for (const key of sceneKeys) {
  if (!SCENES[key]) {
    console.error(`poi-screens: unknown scene "${key}" (known: ${Object.keys(SCENES).join(', ')})`);
    process.exit(2);
  }
}

const DEVICE_SPECS = {
  // The owner's phone: 1080×2400 at DPR 3 ≈ 360×800 CSS — same aspect as
  // the device screenshot the review started from.
  mobile: {
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};

// ── storage presets ─────────────────────────────────────────────────────
// The map stores persist through Capacitor Preferences, whose web driver
// keeps every key under `CapacitorStorage.<key>` with the JSON text of the
// value (services/storage.ts mirrors that into a memory cache at boot). A
// plain `localStorage.setItem('overlays', …)` is invisible to the app —
// the first overlay/theme presets of this script were silently ignored.
const overlayPass = pass => (pass === 'none' ? [] : pass.split('+').filter(Boolean));

// NOTE: addInitScript serializes this function into the page — it must not
// reference anything from this module (the first version closed over
// STORAGE_PREFIX and threw a ReferenceError in the page, silently applying
// no preset at all). Keep the prefix literal inline.
function initScript({ overlays, basemap, dark, lang }) {
  const set = (k, v) => window.localStorage.setItem('CapacitorStorage.' + k, JSON.stringify(v));
  // 'overlays' holds one {name (= catalog slug), active, show} per catalog
  // overlay; the store adopts the persisted flags on its FIRST catalog
  // application (anything not listed stays inactive).
  set(
    'overlays',
    overlays.map(name => ({ name, active: true, show: true }))
  );
  if (basemap) set('basemapName', basemap);
  let settings;
  try {
    settings =
      JSON.parse(window.localStorage.getItem('CapacitorStorage.wodore:userSettings') || '{}') || {};
  } catch {
    settings = {};
  }
  settings.ui = { ...(settings.ui || {}), language: lang, theme: dark ? 'dark' : 'light' };
  set('wodore:userSettings', settings);
}

/** true once the map is idle AND the app has revealed it (splash gone). */
const IDLE = () => {
  const m = window.__wodoreMap;
  if (!m) return false;
  const splash = document.querySelector('.wd-splash:not(.wd-splash--out)');
  if (splash || document.body.classList.contains('wd-booting')) return false;
  if (!m.isStyleLoaded() || m.isMoving() || m.isZooming() || m.isRotating()) return false;
  try {
    return m.loaded() && (typeof m.areTilesLoaded !== 'function' || m.areTilesLoaded());
  } catch {
    return false;
  }
};

// ── capture ─────────────────────────────────────────────────────────────
// Extra Chromium flags, `|`-separated (flag values may contain spaces),
// e.g. on a machine that cannot resolve the Tailscale MagicDNS name the
// preview's API/tile URLs carry:
//   POI_SCREENS_CHROMIUM_ARGS="--host-resolver-rules=MAP home 100.64.0.1"
const CHROMIUM_ARGS = (process.env.POI_SCREENS_CHROMIUM_ARGS || '').split('|').filter(Boolean);
let browser = await chromium.launch({ args: CHROMIUM_ARGS });
const failures = [];
const captures = [];

/** Boot the app once per page (deep link = the first view of the pass). */
async function openPage(context, zoom, lat, lng, overlays) {
  const page = await context.newPage();
  // ?gpuTier=3 forces the vector path: headless Chromium reports a
  // SwiftShader (software) GPU, the app's GPU-tier detection then picks
  // the weak-GPU RASTER basemap with generic fallback markers — a frame
  // of that shows nothing about the vector styles under review.
  await page.goto(`${BASE}/?gpuTier=3#map=${zoom}/${lat}/${lng}`, {
    waitUntil: 'load',
    timeout: 60_000,
  });
  await page.waitForSelector('.maplibregl-canvas', { timeout: 30_000 });
  // The app reveals its map on a ladder (8s/20s caps, WdMapView
  // scheduleReveal) — a frame taken before `wd-splash--out` shows the
  // brand splash, not the map (the first smoke run did exactly that).
  // __wodoreMap is the dev-only map handle (WdMapView, QUASAR_DEV).
  await page.waitForFunction(IDLE, null, { timeout: 60_000, polling: 250 });
  if (overlays.length) {
    // Overlay passes: the catalog arrives AFTER the first idle, the active
    // overlays' style documents are fetched and spliced in a beat later —
    // wait until every requested overlay's layers exist, then for idle again.
    await page.waitForFunction(
      slugs => slugs.every(s => window.__wodoreMap.getStyle().layers.some(l => l.id === `wd-${s}`)),
      overlays,
      { timeout: 60_000, polling: 250 }
    );
    await page.waitForFunction(IDLE, null, { timeout: 60_000, polling: 250 });
  }
  // Sprites, fonts and the catalog-driven restyle land after the first
  // idle; the boot frame gets a longer settle than the jumpTo frames.
  await page.waitForTimeout(BOOT_SETTLE_MS);
  return page;
}

async function captureView(page, { pass, scene, zoom, device, file, boot }) {
  const { lat, lng } = SCENES[scene];
  const url = `${BASE}/#map=${zoom}/${lat}/${lng}`;
  const started = Date.now();
  try {
    if (!boot) {
      await page.evaluate(
        ({ z, la, ln }) => window.__wodoreMap.jumpTo({ center: [ln, la], zoom: z }),
        { z: zoom, la: lat, ln: lng }
      );
      // jumpTo is instantaneous; idle re-arms once the new tiles render
      await page.waitForFunction(IDLE, null, { timeout: 60_000, polling: 250 });
    }
    // sprites/fonts/labels arrive after the first idle; give them a beat
    await page.waitForTimeout(SETTLE_MS);
    const state = await page.evaluate(() => {
      const m = window.__wodoreMap;
      const c = m.getCenter();
      return { lat: c.lat, lng: c.lng, zoom: m.getZoom(), style: m.getStyle().name || '' };
    });
    const okLat = Math.abs(state.lat - lat) < 0.004;
    const okLng = Math.abs(state.lng - lng) < 0.006;
    const okZoom = Math.abs(state.zoom - zoom) < 0.05;
    const asserted = okLat && okLng && okZoom;
    await page.screenshot({ path: file, fullPage: true });
    captures.push({
      file,
      pass,
      scene,
      zoom,
      device,
      url,
      asserted,
      camera: state,
      ms: Date.now() - started,
    });
    if (!asserted) {
      failures.push({
        file,
        reason: `camera drifted: got ${state.zoom.toFixed(2)}/${state.lat.toFixed(4)}/${state.lng.toFixed(4)}`,
      });
    }
    console.log(
      `${asserted ? 'ok ' : 'BAD'} ${pass.padEnd(26)} ${scene.padEnd(11)} z${String(zoom).padEnd(2)} ${device.padEnd(7)} ${Date.now() - started}ms`
    );
    return true;
  } catch (err) {
    const reason = String(err && err.message ? err.message : err).split('\n')[0];
    failures.push({ file, reason });
    console.log(
      `ERR ${pass.padEnd(26)} ${scene.padEnd(11)} z${String(zoom).padEnd(2)} ${device.padEnd(7)} ${reason}`
    );
    return false;
  }
}

/** The POI layers of the served documents — the "size and when" facts. */
async function dumpLayers(page, file) {
  const layers = await page.evaluate(() => {
    const m = window.__wodoreMap;
    const style = m.getStyle() || { layers: [], sources: {}, sprite: [] };
    const L = l => l.layout || {};
    const pick = l => ({
      id: l.id,
      type: l.type,
      minzoom: l.minzoom,
      maxzoom: l.maxzoom,
      source: l.source,
      filter: l.filter,
      layout: {
        'icon-image': L(l)['icon-image'],
        'icon-size': L(l)['icon-size'],
        'icon-allow-overlap': L(l)['icon-allow-overlap'],
        'icon-ignore-placement': L(l)['icon-ignore-placement'],
        'icon-padding': L(l)['icon-padding'],
        'symbol-sort-key': L(l)['symbol-sort-key'],
        'text-field': L(l)['text-field'],
        'text-size': L(l)['text-size'],
        'text-anchor': L(l)['text-anchor'],
        'text-offset': L(l)['text-offset'],
        'text-variable-anchor': L(l)['text-variable-anchor'],
        'text-radial-offset': L(l)['text-radial-offset'],
        'text-allow-overlap': L(l)['text-allow-overlap'],
        'text-optional': L(l)['text-optional'],
      },
    });
    const id = l => String(l.id);
    const isPoi = l =>
      l.type === 'symbol' &&
      (id(l).startsWith('wd-basemap-') ||
        id(l).startsWith('wd-accommodations') ||
        /^wd-(restaurant|health_and_emergency|outdoor_services|groceries|shopping|tourism|services|finance|utilities|automotive)$/.test(
          id(l)
        ) ||
        id(l).startsWith('transport-stops'));
    return {
      styleName: (style && style.name) || '',
      sprites: (style.sprite || []).map(s => (typeof s === 'string' ? s : `${s.id} → ${s.url}`)),
      sources: Object.fromEntries(
        Object.entries(style.sources)
          .filter(([key]) => /wd-|transit|geoplaces/.test(key))
          .map(([key, s]) => [
            key,
            { type: s.type, tiles: s.tiles, minzoom: s.minzoom, maxzoom: s.maxzoom },
          ])
      ),
      layers: style.layers.filter(isPoi).map(pick),
    };
  });
  writeFileSync(file, JSON.stringify(layers, null, 2));
}

/** Mapy.com (the Mapy.cz successor) at the same views — the owner's
 *  cartographic reference. URL contract: `?x=<lng>&y=<lat>&z=<zoom>` on
 *  the base map (`zakladni`). Mapy counts zoom on 256 px tiles, MapLibre on
 *  512 px: Mapy zN shows the scale of MapLibre z(N−1), so a MapLibre zoom
 *  Z is captured as Mapy z(Z+1) (advisor-verified via the scale bars).
 *  Cookie banner + "Open in app" popup are dismissed; the frame is the MAP
 *  canvas region (their sidebar is not part of the comparison).
 *  Best-effort: a failure here is reported but never fails the run. */
async function captureMapy(zoom, scene, device, file) {
  const { lat, lng } = SCENES[scene];
  const mapyZoom = zoom + 1;
  const context = await browser.newContext({ ...DEVICE_SPECS[device], locale: 'en-US' });
  const page = await context.newPage();
  try {
    await page.goto(`https://mapy.com/en/zakladni?x=${lng}&y=${lat}&z=${mapyZoom}`, {
      waitUntil: 'load',
      timeout: 60_000,
    });
    await page.waitForSelector('canvas', { timeout: 30_000 });
    // The consent banner renders a beat after load — wait for it, then
    // refuse; the "Open in app" popup (desktop) closes via its × button.
    await page.waitForTimeout(2500);
    await page
      .getByText('Refuse', { exact: true })
      .first()
      .click({ timeout: 8000 })
      .catch(() => {});
    for (const sel of ['[aria-label="Close"]', '[aria-label="close"]', 'button:has-text("×")']) {
      const el = page.locator(sel).first();
      if (await el.count()) await el.click({ timeout: 1500 }).catch(() => {});
    }
    await page.waitForTimeout(5000);
    const box = await page.locator('canvas').first().boundingBox();
    await page.screenshot({ path: file, clip: box || undefined, fullPage: !box });
    captures.push({
      file,
      pass: 'mapy',
      scene,
      zoom,
      mapyZoom,
      device,
      url: page.url(),
      asserted: true,
      ms: 0,
    });
    console.log(
      `ok  mapy                          ${scene.padEnd(11)} z${String(zoom).padEnd(2)} ${device.padEnd(7)}`
    );
  } catch (err) {
    const reason = String(err && err.message ? err.message : err).split('\n')[0];
    console.log(
      `ERR mapy                          ${scene.padEnd(11)} z${String(zoom).padEnd(2)} ${device.padEnd(7)} ${reason}`
    );
  } finally {
    await context.close();
  }
}

mkdirSync(OUT, { recursive: true });
console.log(
  `poi-screens → ${OUT}\nbase=${BASE} zooms=${ZOOMS.join(',')} devices=${DEVICES.join(',')} passes=${OVERLAY_PASSES.join(',')}`
);

for (const device of DEVICES) {
  const spec = DEVICE_SPECS[device];
  if (!spec) {
    console.error(`poi-screens: unknown device "${device}"`);
    process.exit(2);
  }
  for (const pass of OVERLAY_PASSES) {
    const context = await browser.newContext({
      ...spec,
      colorScheme: DARK ? 'dark' : 'light',
      locale: LANG === 'de' ? 'de-CH' : 'en-US',
    });
    await context.addInitScript(initScript, {
      overlays: overlayPass(pass),
      basemap: BASEMAP,
      dark: DARK,
      lang: LANG,
    });
    const dir = `${OUT}/${pass}`;
    mkdirSync(dir, { recursive: true });
    const first = SCENES[sceneKeys[0]];
    let page = await openPage(context, ZOOMS[0], first.lat, first.lng, overlayPass(pass));
    let booted = false;
    for (const scene of sceneKeys) {
      mkdirSync(`${dir}/${scene}`, { recursive: true });
      for (const zoom of ZOOMS) {
        const file = `${dir}/${scene}/z${String(zoom).padStart(2, '0')}-${device}.png`;
        const ok = await captureView(page, { pass, scene, zoom, device, file, boot: !booted });
        booted = true;
        if (!ok) {
          // A frame that never went idle (a style reload mid-run, a source
          // stuck loading) leaves the page unreliable — reboot on the next
          // view instead of chaining timeouts.
          await page.close().catch(() => {});
          const next = SCENES[scene];
          page = await openPage(context, zoom, next.lat, next.lng, overlayPass(pass));
          booted = false;
        }
      }
    }
    try {
      await dumpLayers(page, `${OUT}/layers-${device}-${pass}.json`);
    } catch (err) {
      console.log(
        `WARN layers dump failed: ${String(err && err.message ? err.message : err).split('\n')[0]}`
      );
    }
    await page.close();
    await context.close();
  }
}
await browser.close();

if (MAPY) {
  const b2 = await chromium.launch({ args: CHROMIUM_ARGS });
  browser = b2;
  mkdirSync(`${OUT}/mapy`, { recursive: true });
  for (const device of DEVICES) {
    for (const scene of sceneKeys) {
      mkdirSync(`${OUT}/mapy/${scene}`, { recursive: true });
      for (const zoom of ZOOMS) {
        await captureMapy(
          zoom,
          scene,
          device,
          `${OUT}/mapy/${scene}/z${String(zoom).padStart(2, '0')}-${device}.png`
        );
      }
    }
  }
  await browser.close();
}

// Manifest: merge with an existing one so parallel runs (one per device)
// compose instead of overwriting each other.
const MANIFEST = `${OUT}/manifest.json`;
let manifest = {
  base: BASE,
  tag: TAG,
  dark: DARK,
  lang: LANG,
  basemap: BASEMAP,
  zooms: ZOOMS,
  scenes: sceneKeys,
  passes: OVERLAY_PASSES,
  devices: [],
  captures: [],
  failures: [],
};
try {
  const prior = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  if (prior && Array.isArray(prior.captures))
    manifest = { ...manifest, ...prior, devices: prior.devices || [] };
} catch {
  // no prior manifest — first run into this directory
}
manifest.devices = [...new Set([...manifest.devices, ...DEVICES])];
manifest.captures = [...manifest.captures.filter(c => !DEVICES.includes(c.device)), ...captures];
manifest.failures = [
  ...manifest.failures.filter(f => !DEVICES.some(d => f.file.endsWith(`-${d}.png`))),
  ...failures,
];
writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2));

if (SHEET) {
  // Human index only: one sheet per (pass, device) — rows = scenes, cols = zooms.
  const { spawnSync } = await import('child_process');
  const cell = (pass, s, z, d) =>
    `<td><img loading="lazy" src="./${pass}/${s}/z${String(z).padStart(2, '0')}-${d}.png"><br>z${z}</td>`;
  const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:12px sans-serif;background:#222;color:#eee}h2,h3{margin:8px}table{border-collapse:collapse}td,th{padding:4px;vertical-align:top;text-align:center}th:first-child{text-align:left;padding-left:8px}img{display:block;max-width:240px;height:auto;border:1px solid #444}.mobile img{max-width:180px}</style><h2>${TAG} — ${OUT}</h2>${OVERLAY_PASSES.map(
    pass =>
      `<h3>overlays: ${pass}</h3>${DEVICES.map(
        d =>
          `<div class="${d}"><b>${d}</b><table>${sceneKeys
            .map(
              s =>
                `<tr><th>${SCENES[s].label}</th>${ZOOMS.map(z => cell(pass, s, z, d)).join('')}</tr>`
            )
            .join('')}</table></div>`
      ).join('')}`
  ).join('')}`;
  writeFileSync(`${OUT}/sheet.html`, html);
  const shot = spawnSync(
    'npx',
    [
      'playwright',
      'screenshot',
      '--full-page',
      '--viewport-size=1600,1000',
      `file://${OUT}/sheet.html`,
      `${OUT}/SHEET.png`,
    ],
    { stdio: 'inherit' }
  );
  if (shot.status !== 0)
    console.log('poi-screens: contact sheet failed (open sheet.html manually)');
}

console.log(`\n${captures.length} captures, ${failures.length} failures → ${OUT}`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.file}: ${f.reason}`);
  process.exit(1);
}

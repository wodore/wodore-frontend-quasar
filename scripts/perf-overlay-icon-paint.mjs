#!/usr/bin/env node
/**
 * Overlay group-icon first-paint harness (perf/overlay-chip-icon).
 *
 * Cold-cache first visits of the map page in headless Chromium with a
 * mobile profile (360×800 @3), recording — per run, in ms since
 * navigation start — when the overlay control mounted, when its group
 * switch glyph was in the DOM / loaded / painted, when the library
 * artwork swapped in, when the first chip glyph loaded, when MapLibre
 * fired `load`, when the splash lifted (the map became visible), plus
 * the request order of the catalog / icon-library / symbol requests.
 *
 *   node scripts/perf-overlay-icon-paint.mjs <url> [label] [runs=10] [profile]
 *   profile: none | fast4g (DevTools "Fast 4G": 20 ms RTT, 4/3 Mbps)
 *            | cpu4 (4× CPU throttle) | fast4g+cpu4
 *   env A/B_URL=<second url> alternates two builds run by run (labels
 *   A/B in the output) — the fair comparison on a shared machine.
 *
 * Measure a PRODUCTION build (pnpm build:pwa, served statically on a
 * localhost port — staging CORS allows localhost origins), e.g.
 *   python3 -m http.server 5501 --bind 127.0.0.1 -d dist/pwa
 * Prints p50/p95 per mark, the glyph timings relative to the control
 * mount, and request counts. Screenshots of the group button at
 * splash-out and at the end land in /tmp/wd-icon-paint-<label>/.
 *
 * Caveat: software GL (SwiftShader) renders the map far slower than a
 * phone GPU, so the splash lifts LATE here — "icon after map" does not
 * reproduce; the glyph timings relative to the control mount and the
 * request waterfall are the comparable signal.
 */
/* global performance */
import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.argv[2];
const LABEL = process.argv[3] ?? 'run';
const RUNS = Number(process.argv[4] ?? 10);
const PROFILE = process.argv[5] ?? 'none';
const B_URL = process.env.B_URL;
if (!BASE) {
  console.error(
    'usage: perf-overlay-icon-paint.mjs <url> [label] [runs] [none|fast4g|cpu4|fast4g+cpu4]'
  );
  process.exit(2);
}
const SHOTS = `/tmp/wd-icon-paint-${LABEL}`;
fs.mkdirSync(SHOTS, { recursive: true });

const FAST4G = {
  offline: false,
  latency: 20,
  downloadThroughput: (4 * 1024 * 1024) / 8,
  uploadThroughput: (3 * 1024 * 1024) / 8,
};

// In-page recorder: marks are performance.now() values (ms since
// navigation start) at the moments a user perceives.
const INIT = `
(() => {
  const P = (window.__wdperf = { marks: {} });
  const mark = (k, v) => { if (!(k in P.marks)) P.marks[k] = v; };
  mark('scriptStart', performance.now());
  const SEL_GROUP = '.wd-ovl__group-btn img.wd-backend-icon, .wd-ovl__toolbar-icon img.wd-backend-icon';
  const SEL_CHIP = '.wd-ovl__icon img.wd-backend-icon';
  const onLoaded = (img, key) => {
    const done = () => {
      mark(key + 'Loaded', performance.now());
      const dec = img.decode ? img.decode().catch(() => {}) : Promise.resolve();
      dec.then(() => requestAnimationFrame(() => requestAnimationFrame(() => mark(key + 'Painted', performance.now()))));
    };
    if (img.complete && img.naturalWidth > 0) done();
    else {
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', () => mark(key + 'Error', performance.now()), { once: true });
    }
  };
  // Group switch glyph: the FIRST img under the group button / toolbar.
  const watchIcon = img => {
    if (img.dataset.__wdperf) return;
    img.dataset.__wdperf = '1';
    P.marks.iconSrcSeen ??= performance.now();
    P.marks.iconSrc ??= img.currentSrc || img.src || '';
    onLoaded(img, 'icon');
  };
  // Library swap: once the stand-in painted, when did the backend URL
  // (an http(s) src) take over and load?
  const watchSwap = img => {
    if (!img.dataset.__wdperf || img.dataset.__wdperfSwap) return;
    const src = img.currentSrc || img.src || '';
    if (!/^https?:/.test(src)) return;
    img.dataset.__wdperfSwap = '1';
    if (img.complete && img.naturalWidth > 0) mark('iconSwapped', performance.now());
    else img.addEventListener('load', () => mark('iconSwapped', performance.now()), { once: true });
  };
  const watchChip = img => {
    if (img.dataset.__wdperfChip) return;
    img.dataset.__wdperfChip = '1';
    onLoaded(img, 'chip');
  };
  const scan = root => {
    if (root.nodeType !== 1) return;
    if (root.matches?.(SEL_GROUP)) watchIcon(root);
    if (root.matches?.(SEL_CHIP)) watchChip(root);
    root.querySelectorAll?.(SEL_GROUP).forEach(watchIcon);
    root.querySelectorAll?.(SEL_CHIP).forEach(watchChip);
  };
  new MutationObserver(muts => {
    for (const m of muts) {
      if (m.type === 'attributes') { scan(m.target); if (m.target.matches?.('img.wd-backend-icon')) watchSwap(m.target); continue; }
      m.addedNodes.forEach(scan);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  new MutationObserver(() => {
    if (document.querySelector('.wd-splash.wd-splash--out')) mark('splashOut', performance.now());
    if (document.querySelector('.wd-ovl__group-btn')) mark('controlMounted', performance.now());
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
})();
`;

const pct = (arr, p) => {
  const s = arr.filter(v => v != null).sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : null;
};
const med = arr => pct(arr, 0.5);
const rel = (o, key) =>
  o.marks[key] != null && o.marks.controlMounted != null
    ? o.marks[key] - o.marks.controlMounted
    : null;

async function runOnce(url, cpuRate, shotName) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    // First visit: no service worker may answer anything.
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  if (PROFILE.includes('fast4g')) await cdp.send('Network.emulateNetworkConditions', FAST4G);
  if (cpuRate > 0) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });

  const reqs = [];
  const consoleMarks = {};
  page.on('request', r => reqs.push({ url: r.url(), type: r.resourceType(), t: Date.now() }));
  page.on('console', m => {
    if (m.text().includes('[onMapLoad]') && !consoleMarks.mapLoad)
      consoleMarks.mapLoad = Date.now();
  });
  await page.addInitScript(INIT);
  await page.goto(url + '/', { waitUntil: 'commit', timeout: 120_000 });
  await page
    .waitForFunction(
      () => window.__wdperf?.marks.iconPainted || window.__wdperf?.marks.iconError,
      null,
      {
        timeout: 90_000,
      }
    )
    .catch(() => {});
  // Splash-out screenshot: what the user sees the moment the map appears.
  await page
    .waitForFunction(() => !!document.querySelector('.wd-splash.wd-splash--out'), null, {
      timeout: 60_000,
    })
    .catch(() => {});
  await page
    .locator('.wd-ovl__group-btn')
    .screenshot({ path: `${SHOTS}/${shotName}-splashout.png` })
    .catch(() => {});
  await page.waitForTimeout(1000);
  await page
    .locator('.wd-ovl__group-btn')
    .screenshot({ path: `${SHOTS}/${shotName}-final.png` })
    .catch(() => {});

  const data = await page.evaluate(() => ({
    marks: window.__wdperf.marks,
    timeOrigin: performance.timeOrigin,
    res: performance
      .getEntriesByType('resource')
      .filter(r => /\/v1\/map\/layers|\/v1\/icons\/|\/media\/symbols\//.test(r.name))
      .map(r => ({
        name: r.name.replace(/^https?:\/\/[^/]+/, ''),
        start: Math.round(r.startTime),
        end: Math.round(r.responseEnd),
        initiator: r.initiatorType,
      })),
  }));
  await browser.close();
  const interesting = reqs
    .filter(r => /\/v1\/map\/layers|\/v1\/icons\/|\/media\/symbols\//.test(r.url))
    .map(r => ({
      t: Math.round(r.t - data.timeOrigin),
      url: r.url.replace(/^https?:\/\/[^/]+/, ''),
      type: r.type,
    }));
  data.marks.mapLoad = consoleMarks.mapLoad
    ? Math.round(consoleMarks.mapLoad - data.timeOrigin)
    : null;
  delete data.marks.iconSrc;
  return { ...data, interesting };
}

const cpuRate = PROFILE.includes('cpu4') ? 4 : 0;
const groups = { A: [] };
if (B_URL) groups.B = [];
for (let i = 0; i < RUNS; i++) {
  if (B_URL) {
    // Alternate so machine load drift hits both builds alike.
    const first = i % 2 === 0 ? 'A' : 'B';
    const second = first === 'A' ? 'B' : 'A';
    groups[first].push(await runOnce(first === 'A' ? BASE : B_URL, cpuRate, `${first}-${i}`));
    groups[second].push(await runOnce(second === 'A' ? BASE : B_URL, cpuRate, `${second}-${i}`));
  } else {
    groups.A.push(await runOnce(BASE, cpuRate, `A-${i}`));
  }
  for (const [name, o] of Object.entries(groups)) {
    const last = o.at(-1);
    console.log(
      `[${i + 1}/${RUNS}] ${name}: mount=${Math.round(last.marks.controlMounted)} glyph-in-dom=${Math.round(rel(last, 'iconSrcSeen'))} loaded=${Math.round(rel(last, 'iconLoaded'))} swapped=${Math.round(rel(last, 'iconSwapped'))}`
    );
  }
}
fs.writeFileSync(`/tmp/wd-icon-paint-${LABEL}-${PROFILE}.json`, JSON.stringify(groups, null, 2));

const KEYS = [
  'controlMounted',
  'mapLoad',
  'splashOut',
  'iconSrcSeen',
  'iconLoaded',
  'iconPainted',
  'iconSwapped',
  'chipLoaded',
];
for (const [name, runs] of Object.entries(groups)) {
  console.log(`\n== ${name} (${runs.length} runs, profile ${PROFILE}) ==`);
  console.log('mark (ms since navigation)        p50     p95');
  for (const key of KEYS) {
    const abs = runs.map(o => o.marks[key]).map(v => (v == null ? null : Math.round(v)));
    console.log(
      `${key.padEnd(32)} ${String(med(abs)).padStart(5)}  ${String(pct(abs, 0.95)).padStart(5)}`
    );
  }
  console.log('\nmark (ms after the control mounted)  p50     p95');
  for (const key of [
    'iconSrcSeen',
    'iconLoaded',
    'iconPainted',
    'iconSwapped',
    'chipLoaded',
    'splashOut',
  ]) {
    const r = runs.map(o => rel(o, key)).map(v => (v == null ? null : Math.round(v)));
    console.log(
      `${key.padEnd(36)} ${String(med(r)).padStart(5)}  ${String(pct(r, 0.95)).padStart(5)}`
    );
  }
  for (const pat of ['/v1/icons/', '/media/symbols/']) {
    const counts = runs.map(o => o.interesting.filter(r => r.url.startsWith(pat)).length);
    console.log(`${pat} requests/run: p50 ${med(counts)}, max ${Math.max(...counts)}`);
  }
  const afterSplash = runs.filter(o => o.marks.iconPainted > o.marks.splashOut).length;
  console.log(`runs with the glyph painted AFTER the splash lifted: ${afterSplash}/${runs.length}`);
}

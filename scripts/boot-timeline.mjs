#!/usr/bin/env node
/**
 * First-visit boot timeline harness (perf/first-visit-boot).
 *
 * Measures "time to splash gone" and everything on its critical path
 * for a FIRST visit: a fresh browser context per run (no service
 * worker, empty caches), a mobile and a desktop device profile, three
 * network profiles (unthrottled / Fast 4G / Slow 4G + CPU×4), N runs
 * each. Every mark is in ms from navigation start.
 *
 * Marks (page clock unless noted):
 *   fcp                    first contentful paint (Paint Timing)
 *   appMounted             #q-app has children (Vue app mounted)
 *   bootShellOut           #wd-boot-shell gets --out (App.vue)
 *   vueSplash              .wd-splash mounted (WdMapLoader)
 *   mapCanvas              .maplibregl-canvas in the DOM (MapLibre built)
 *   catalogDone            GET /v1/map/layers finished            (network)
 *   benchmarkDone          detect-gpu benchmark table finished    (network)
 *   basemapStyleDone       active basemap style document finished (network)
 *   overlayStyleFirst/All  overlay style documents (tokenized)     (network)
 *   spriteDone             last sprite json/png finished          (network)
 *   glyphFirst / glyphDone first / last glyph pbf before reveal   (network)
 *   baseTileFirst / baseTileDone  first basemap tile finished / the
 *                          last basemap tile finished before reveal (network)
 *   overlayTileFirst       first overlay (huts…) tile finished    (network)
 *   mapHandle              window.__wodoreMap exists = MapLibre `load`
 *   styleLoad / mapIdle    MapLibre style.load / idle (after handle; dev builds)
 *   src:<id>:content       first tile-content event of a source   (map events)
 *   src:<id>:loaded        first isSourceLoaded of a source        (map events)
 *   splashOut              .wd-splash--out — the REVEAL TRIGGER (headline number)
 *   bootingRemoved         `wd-booting` off html + body (chrome released)
 *   longTasksBeforeReveal  Σ long-task ms until the reveal (main-thread cost)
 *
 * The full request waterfall (CDP: every request incl. the service
 * worker's own precache fetches, with initiator, priority, bytes) and
 * the console timeline are stored per run; `--dump-chains` prints the
 * request chain of the median run per cell.
 *
 * Usage:
 *   node scripts/boot-timeline.mjs --url http://localhost:5490 --runs 10 \
 *     --profiles mobile,desktop --nets none,fast4g,slow4g --out /tmp/boot.json
 *
 *   --block-sw        service workers blocked (compare: SW precache cost)
 *   --gpu-tier N      boot with ?gpuTier=N (force the detect-gpu tier)
 *   --swiftshader      plain headless shell (software GL — the weak-GPU path);
 *                     default = new headless + the real GPU (ANGLE/GL)
 *   --dump-chains     print the median run's request chain per cell
 *   --runs N          runs per (profile × net) cell (default 10)
 *
 * Headless Chromium defaults to SwiftShader (software GL), which the
 * app classifies as a software renderer → raster basemap. The default
 * launch uses Chrome's new headless with --use-angle=gl so the REAL
 * GPU answers — the vector path a capable phone/desktop takes.
 */
/* global performance, Buffer */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadavg } from 'node:os';

// ── CLI ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? def : argv[i + 1]?.startsWith('-') ? true : argv[i + 1];
};
const URL_ = arg('url', 'http://localhost:5490');
const RUNS = Number(arg('runs', 10));
const PROFILES = String(arg('profiles', 'mobile,desktop')).split(',');
const NETS = String(arg('nets', 'none,fast4g,slow4g')).split(',');
const OUT = arg('out', null);
const BLOCK_SW = argv.includes('--block-sw');
const GPU_TIER = arg('gpu-tier', null);
const SWIFTSHADER = argv.includes('--swiftshader');
const DUMP_CHAINS = argv.includes('--dump-chains');
const TIMEOUT_MS = Number(arg('timeout', 90_000));
const ONLY = arg('only', null); // e.g. "mobile/slow4g" — one cell
const SHOTS = arg('shots', null); // dir: one PNG per run, 1.2 s after the reveal

const DEVICES = {
  mobile: {
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  },
  desktop: {
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  },
};
// Throughput in bytes/s; latency in ms added per request (CDP).
const NETWORKS = {
  none: null,
  fast4g: { download: (4 * 1024 * 1024) / 8, upload: (1.5 * 1024 * 1024) / 8, latency: 20, cpu: 1 },
  slow4g: {
    download: (1.5 * 1024 * 1024) / 8,
    upload: (750 * 1024) / 8,
    latency: 40,
    cpu: 4,
  },
};

// ── In-page probe (runs at document start) ─────────────────────────────────
const INIT_SCRIPT = `(() => {
  try { performance.setResourceTimingBufferSize(5000); } catch {}
  const boot = (window.__wdBoot = { marks: {}, sources: {}, console: [] });
  const mark = (name, t) => {
    if (boot.marks[name] === undefined) boot.marks[name] = t ?? performance.now();
  };
  // Console timeline in the PAGE clock (CDP's Runtime timestamps live on
  // another base than Network's — unusable for alignment): wrap the
  // console methods once, keep perf-relevant lines + warnings/errors.
  const keep = /\\[perf\\]|\\[basemap\\]|\\[map-catalog\\]|\\[WdMapView|wd-boot|GPU|timed out|\\[PWA\\]|\\[overlay|\\[setBasemap\\]|catalog/i;
  for (const level of ['debug', 'info', 'warn', 'error', 'log']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      try {
        const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : (JSON.stringify(a) ?? String(a)))).join(' ');
        if (level === 'error' || level === 'warn' || keep.test(text)) {
          if (boot.console.length < 400) boot.console.push({ t: performance.now(), level, text: text.slice(0, 260) });
        }
      } catch {}
      orig(...args);
    };
  }
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint') mark('fcp', e.startTime);
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  let longSum = 0;
  let longMax = 0;
  try {
    new PerformanceObserver(list => {
      if (boot.marks.splashOut !== undefined) return;
      for (const e of list.getEntries()) {
        longSum += e.duration;
        longMax = Math.max(longMax, e.duration);
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  const q = (sel) => document.querySelector(sel);
  const check = () => {
    if (boot.marks.appMounted === undefined) {
      const app = document.getElementById('q-app');
      if (app && app.childElementCount > 0) mark('appMounted');
    }
    if (boot.marks.bootShellOut === undefined) {
      const shell = document.getElementById('wd-boot-shell');
      if (shell && shell.classList.contains('wd-boot-shell--out')) mark('bootShellOut');
    }
    if (boot.marks.vueSplash === undefined && q('.wd-splash')) mark('vueSplash');
    if (boot.marks.mapCanvas === undefined && q('.maplibregl-canvas')) mark('mapCanvas');
    if (boot.marks.splashOut === undefined && q('.wd-splash.wd-splash--out')) {
      mark('splashOut');
      boot.longTasksBeforeReveal = longSum;
      boot.longTaskMaxBeforeReveal = longMax;
    }
    if (boot.marks.bootingRemoved === undefined && boot.marks.splashOut !== undefined) {
      const html = document.documentElement, body = document.body;
      if (html && body && !html.classList.contains('wd-booting') && !body.classList.contains('wd-booting'))
        mark('bootingRemoved');
    }
  };
  const attach = () => {
    check();
    new MutationObserver(check).observe(document, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['class'],
    });
    // MapLibre handle (dev builds expose window.__wodoreMap at \`load\`).
    const poll = setInterval(() => {
      const map = window.__wodoreMap;
      if (!map) return;
      clearInterval(poll);
      mark('mapHandle');
      try {
        const style = map.getStyle();
        boot.styleAtHandle = {
          sources: Object.keys(style?.sources ?? {}),
          layers: style?.layers?.length ?? 0,
        };
        map.on('style.load', () => mark('styleLoad'));
        map.on('idle', () => mark('mapIdle'));
        map.on('render', () => mark('renderAfterHandle'));
        map.on('sourcedata', (e) => {
          const id = e.sourceId;
          if (!id) return;
          const s = (boot.sources[id] ??= {});
          // MapLibre 6: tile-level events carry \`tile\`/\`coord\` (no
          // sourceDataType); source-level ones carry sourceDataType
          // ('metadata' = TileJSON in, 'content' = setData, 'idle').
          if (e.tile && s.content === undefined) s.content = performance.now();
          if (e.isSourceLoaded && s.loaded === undefined) s.loaded = performance.now();
          if (e.sourceDataType === 'metadata' && s.metadata === undefined)
            s.metadata = performance.now();
        });
        // Sample loaded-ness of every source after the handle appears.
        const sample = () => {
          const st = map.getStyle();
          for (const id of Object.keys(st?.sources ?? {})) {
            const s = (boot.sources[id] ??= {});
            try {
              if (s.loaded === undefined && map.isSourceLoaded(id)) s.loaded = performance.now();
            } catch {}
          }
        };
        sample();
        map.on('sourcedata', sample);
      } catch (err) { boot.handleError = String(err); }
    }, 20);
  };
  if (document.documentElement) attach();
  else document.addEventListener('DOMContentLoaded', attach, { once: true });
})();`;

// ── Helpers ────────────────────────────────────────────────────────────────
const shortUrl = u => {
  try {
    const url = new URL(u);
    const p = url.pathname.length > 70 ? url.pathname.slice(0, 67) + '…' : url.pathname;
    return url.host + p + (url.search ? '?' + url.searchParams.toString().slice(0, 40) : '');
  } catch {
    return u;
  }
};
const classify = url => {
  const u = url;
  if (/unpkg\.com|detect-gpu|benchmarks/.test(u)) return 'benchmark';
  if (/\/v1\/map\/layers/.test(u)) return 'catalog';
  if (/\/v1\/map\/styles\/.*mode=tokenized/.test(u)) return 'overlayStyle';
  if (
    /\/v1\/map\/styles\//.test(u) ||
    /api\.maptiler\.com\/maps\/.*style\.json/.test(u) ||
    /openfreemap\.org\/styles\//.test(u) ||
    /geo\.admin\.ch\/styles\//.test(u)
  )
    return 'basemapStyle';
  if (/\/sprite.*\.json|@2x\.json/.test(u) || (/sprite/.test(u) && /\.json$/.test(u.split('?')[0])))
    return 'spriteJson';
  if (/sprite/.test(u) && /\.png/.test(u)) return 'spritePng';
  if (
    /\.pbf(\?|$)/.test(u) &&
    /font|glyph|\{fontstack\}|Noto|Barlow|Roboto|Metrika|Frutiger|DIN/i.test(u)
  )
    return 'glyph';
  if (
    /\{z\}|\/\d+\/\d+\/\d+(@2x)?\.(mvt|pbf|mlt|png|jpg|webp|avif)|\/tiles?\//.test(u) &&
    !/\.json/.test(u)
  )
    return 'tile';
  if (/\/font\/.+\/\d+-\d+(\.pbf)?(\?|$)/.test(u)) return 'glyph';
  if (/\/v1\//.test(u)) return 'api';
  if (/sw\.js|service-worker|workbox|registerSW/.test(u)) return 'sw';
  if (/\.(js|mjs)(\?|$)/.test(u)) return 'js';
  if (/\.css(\?|$)/.test(u)) return 'css';
  if (/\.(woff2?|ttf|otf)(\?|$)/.test(u)) return 'font';
  if (/\.(png|jpg|jpeg|svg|webp|avif|gif|ico)(\?|$)/.test(u)) return 'image';
  if (/umami|sentry|ingest|analytics/.test(u)) return 'telemetry';
  if (/\.json(\?|$)/.test(u)) return 'json';
  return 'other';
};
const templateToRe = tpl =>
  new RegExp(
    '^' +
      tpl
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\{(z|x|y|quadkey|r|ratio|prefix|suffix|debug|hires|scale)\\\}/g, '(?:[^/]+?)') +
      '(?:\\?.*)?$'
  );

const percentile = (arr, p) => {
  const a = arr
    .filter(v => v !== undefined && v !== null && Number.isFinite(v))
    .sort((x, y) => x - y);
  if (a.length === 0) return null;
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[idx];
};
const median = arr => percentile(arr, 50);

// ── One run ────────────────────────────────────────────────────────────────
async function runOnce(browser, { profile, net, index }) {
  const device = DEVICES[profile];
  const context = await browser.newContext({
    ...device,
    serviceWorkers: BLOCK_SW ? 'block' : 'allow',
    locale: 'de-CH',
    timezoneId: 'Europe/Zurich',
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Network.enable', {
    maxResourceBufferSize: 20 * 1024 * 1024,
    maxTotalBufferSize: 100 * 1024 * 1024,
  });
  const throttling = NETWORKS[net];
  if (throttling) {
    try {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: throttling.latency,
        downloadThroughput: throttling.download,
        uploadThroughput: throttling.upload,
      });
    } catch {
      await cdp.send('Network.overrideNetworkConditions', {
        latency: throttling.latency,
        downloadThroughput: throttling.download,
        uploadThroughput: throttling.upload,
      });
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttling.cpu });
  }

  const requests = new Map(); // requestId → record
  let navTs = null;
  // MapLibre fetches tiles in its Web Worker and the service worker
  // precaches on its own — neither shows up on the page's CDP session.
  // Playwright's page-level request events DO cover them (no frame means
  // made from a worker/SW); record those with the resource timings.
  let pageTimeOrigin;
  const pwRequests = [];
  const recordPw = (req, failed) => {
    try {
      const timing = req.timing();
      if (!Number.isFinite(timing.startTime) || timing.startTime <= 0) return;
      const sizes = failed ? Promise.resolve(null) : req.sizes().catch(() => null);
      void Promise.resolve(sizes).then(resolved => {
        pwRequests.push({
          url: req.url(),
          type: req.resourceType(),
          startEpoch: timing.startTime,
          endEpoch: timing.responseEnd > 0 ? timing.startTime + timing.responseEnd : undefined,
          bytes: resolved?.responseBodySize ?? undefined,
          failed: failed ? (req.failure()?.errorText ?? 'failed') : undefined,
          via: req.serviceWorker() ? 'sw' : 'page',
        });
      });
    } catch {
      /* timing unavailable — skip */
    }
  };
  page.on('requestfinished', req => recordPw(req, false));
  page.on('requestfailed', req => recordPw(req, true));
  // Service-worker-INITIATED requests (the workbox precache on a first
  // visit) only surface on the context — the page never sees them.
  context.on('requestfinished', req => {
    if (req.serviceWorker()) recordPw(req, false);
  });
  context.on('requestfailed', req => {
    if (req.serviceWorker()) recordPw(req, true);
  });
  page.on('pageerror', e => (marks.pageError = String(e).slice(0, 200)));
  const pendingBodies = [];
  let reloads = 0;
  cdp.on('Network.requestWillBeSent', ev => {
    // A fresh Document request = a (re)navigation (Vite's dep-optimization
    // reload, a redirect chain): every clock restarts there — the in-page
    // probe re-runs on the last document, so the network view must too.
    if (ev.type === 'Document' && !ev.request.url.startsWith('about:')) {
      if (navTs !== null) reloads++;
      navTs = ev.timestamp * 1000;
      requests.clear();
    }
    requests.set(ev.requestId, {
      id: ev.requestId,
      url: ev.request.url,
      method: ev.request.method,
      type: ev.type,
      priority: ev.request.initialPriority,
      initiator: ev.initiator?.type + (ev.initiator?.url ? ':' + shortUrl(ev.initiator.url) : ''),
      start: ev.timestamp * 1000 - navTs,
      wallStart: ev.wallTime * 1000,
      requestTime: ev.request.time,
    });
  });
  cdp.on('Network.responseReceived', ev => {
    const r = requests.get(ev.requestId);
    if (!r) return;
    r.status = ev.response.status;
    r.mime = ev.response.mimeType;
    r.protocol = ev.response.protocol;
    r.fromCache =
      ev.response.fromDiskCache || ev.response.fromServiceWorker || ev.response.fromPrefetchCache;
    r.connectionReused = ev.response.connectionReused;
    r.responseStart = ev.timestamp * 1000 - navTs;
    r.timing = ev.response.timing;
    if (
      ev.response.status === 200 &&
      /json/.test(ev.response.mimeType ?? '') &&
      /\/v1\/map\/(layers|styles)|style\.json|tilejson|\.json/.test(r.url)
    ) {
      pendingBodies.push(ev.requestId);
    }
  });
  cdp.on('Network.loadingFinished', ev => {
    const r = requests.get(ev.requestId);
    if (!r) return;
    r.end = ev.timestamp * 1000 - navTs;
    r.bytes = ev.encodedDataLength;
  });
  cdp.on('Network.loadingFailed', ev => {
    const r = requests.get(ev.requestId);
    if (!r) return;
    r.end = ev.timestamp * 1000 - navTs;
    r.failed = ev.errorText + (ev.blockedReason ? ` (${ev.blockedReason})` : '');
  });

  const marks = {};
  let done = false;
  const t0 = Date.now();
  // Wait for the reveal (or the cap), then let the tail settle 2.5 s.
  let url;
  try {
    url = new URL(URL_);
  } catch {
    url = new URL('http://localhost:5490');
  }
  if (GPU_TIER !== null && GPU_TIER !== true) url.searchParams.set('gpuTier', String(GPU_TIER));
  await page.addInitScript(INIT_SCRIPT);
  await page
    .goto(url.toString(), { waitUntil: 'commit', timeout: 120_000 })
    .catch(e => (marks.gotoError = String(e).slice(0, 200)));
  while (Date.now() - t0 < TIMEOUT_MS) {
    const out = await page.evaluate(() => window.__wdBoot?.marks?.splashOut).catch(() => undefined);
    if (out !== undefined) {
      done = true;
      break;
    }
    if (marks.gotoError) break;
    await new Promise(r => setTimeout(r, 100));
  }
  if (SHOTS && done) {
    // The reveal choreography: map opacity ramp 320 ms, splash gone by
    // ~900 ms — capture what the user sees once it settled.
    await new Promise(r => setTimeout(r, 1200));
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `${profile}-${net}-${index}.png`) }).catch(() => {});
  }
  await new Promise(r => setTimeout(r, 2500));
  let boot = null;
  try {
    boot = await page.evaluate(() => ({
      ...window.__wdBoot,
      paint: performance.getEntriesByType('paint').map(e => ({ name: e.name, t: e.startTime })),
      perfMarks: performance
        .getEntriesByType('mark')
        .filter(e => e.name.startsWith('wd-boot'))
        .map(e => ({ name: e.name, t: e.startTime })),
      resources: performance.getEntriesByType('resource').map(e => ({
        name: e.name,
        start: e.startTime,
        end: e.responseEnd,
        initiator: e.initiatorType,
      })),
      dom: performance.getEntriesByType('navigation')[0]?.domContentLoadedEventStart,
      timeOrigin: performance.timeOrigin,
      load: performance.getEntriesByType('navigation')[0]?.loadEventStart,
    }));
  } catch (e) {
    marks.readError = String(e).slice(0, 200);
  }
  const perfMetrics = await cdp.send('Performance.getMetrics').catch(() => ({ metrics: [] }));

  // Response bodies (catalog + styles) → source classification. Must
  // happen while the context is alive.
  const styleInfo = { catalog: null, basemap: [], overlay: [], tilejson: [] };
  for (const id of pendingBodies) {
    const r = requests.get(id);
    let body;
    try {
      body = await cdp.send('Network.getResponseBody', { requestId: id });
    } catch {
      continue;
    }
    if (!body?.body) continue;
    try {
      const json = JSON.parse(
        body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body
      );
      if (r.url.includes('/v1/map/layers')) styleInfo.catalog = json;
      else if (/mode=tokenized/.test(r.url)) styleInfo.overlay.push({ url: r.url, style: json });
      else if (json.sources) styleInfo.basemap.push({ url: r.url, style: json });
      else if (json.tiles) styleInfo.tilejson.push({ url: r.url, tiles: json.tiles });
    } catch {
      /* not JSON (or body gone) — skip */
    }
  }
  await context.close();
  // Tile templates per role: the basemap's own sources (`mtk`, the
  // raster/hillshade sources…), the passive POI presence sources the
  // basemap style carries (`wd-basemap-*`, served by the wodore tile
  // CDN), and the overlays' (huts, availability, …). TileJSON bodies
  // are attributed by the style source that references their URL.
  const templates = { basemap: [], presence: [], overlay: [] };
  const tileJsonRole = new Map();
  for (const { style } of styleInfo.basemap)
    for (const [id, s] of Object.entries(style.sources ?? {})) {
      if (s.tiles)
        (id.startsWith('wd-basemap-') ? templates.presence : templates.basemap).push(...s.tiles);
      if (s.url) tileJsonRole.set(s.url, id.startsWith('wd-basemap-') ? 'presence' : 'basemap');
    }
  for (const { style } of styleInfo.overlay)
    for (const s of Object.values(style.sources ?? {})) {
      if (s.tiles) templates.overlay.push(...s.tiles);
      if (s.url) tileJsonRole.set(s.url, 'overlay');
    }
  for (const { url, tiles } of styleInfo.tilejson) {
    templates[tileJsonRole.get(url) ?? 'overlay'].push(...tiles);
  }
  const baseRes = templates.basemap.map(templateToRe);
  const presenceRes = templates.presence.map(templateToRe);
  const overlayRes = templates.overlay.map(templateToRe);
  const classifyTile = url => {
    if (overlayRes.some(re => re.test(url))) return 'overlayTile';
    if (presenceRes.some(re => re.test(url))) return 'presenceTile';
    if (baseRes.some(re => re.test(url))) return 'baseTile';
    return 'tile';
  };

  // Network marks + waterfall.
  const list = [...requests.values()].sort((a, b) => a.start - b.start);
  // MapLibre fetches tiles in its Web Worker and the service worker
  // precaches on its own — neither shows up on the page's CDP session.
  // Playwright's page-level request events DO cover them (attributed to
  // the owner frame); merge every Playwright request that the CDP list
  // has no (url, ±50 ms start) match for, in the page clock.
  pageTimeOrigin = boot?.timeOrigin ?? Date.now();
  const docWall = list.find(r => r.type === 'Document')?.wallStart ?? Date.now();
  const cdpSeen = list.filter(r => r.start !== undefined);
  for (const w of pwRequests) {
    // (redirect chains: the CDP record carries the FINAL url, Playwright's
    // request the pre-redirect one — a prefix match covers the glyph PBFs)
    const matched = cdpSeen.some(
      r =>
        (r.url === w.url || r.url.startsWith(w.url) || w.url.startsWith(r.url)) &&
        Math.abs(docWall + r.start - w.startEpoch) < 50
    );
    if (matched) continue;
    list.push({
      id: 'pw:' + w.url + ':' + Math.round(w.startEpoch),
      url: w.url,
      type: w.type,
      priority: w.via,
      initiator: w.via,
      start: w.startEpoch - pageTimeOrigin,
      end: w.endEpoch !== undefined ? w.endEpoch - pageTimeOrigin : undefined,
      bytes: w.bytes,
      failed: w.failed,
      via: w.via,
    });
  }
  // Third net: the page's own Resource Timing (page clock) — catches
  // cross-origin fetches neither path reported (e.g. detect-gpu's
  // benchmark table). Added when no record carries the URL at all.
  const knownUrls = new Set(list.map(r => r.url));
  for (const rt of boot?.resources ?? []) {
    if (knownUrls.has(rt.name) || !/^https?:/.test(rt.name)) continue;
    if (!(rt.end > 0)) continue;
    list.push({
      id: 'rt:' + rt.name,
      url: rt.name,
      type: rt.initiator,
      priority: 'rt',
      initiator: rt.initiator,
      start: rt.start,
      end: rt.end,
      via: 'resource-timing',
    });
  }
  const revealAt = boot?.marks?.splashOut;
  const before = r => revealAt === undefined || r.start === undefined || r.start < revealAt + 500;
  for (const r of list) {
    r.kind = classify(r.url);
    if (r.kind === 'tile') r.kind = classifyTile(r.url);
  }
  const firstEnd = (kind, filter = () => true) => {
    const r = list.find(x => x.kind === kind && x.end !== undefined && !x.failed && filter(x));
    return r ? r.end : undefined;
  };
  const lastEndBefore = (kind, filter = () => true) => {
    const rs = list.filter(
      x =>
        x.kind === kind && x.end !== undefined && !x.failed && filter(x) && x.start < revealAt + 500
    );
    return rs.length ? Math.max(...rs.map(x => x.end)) : undefined;
  };
  const isBaseStyle = r => !/mode=tokenized/.test(r.url);
  const netMarks = {
    benchmarkStart: list.find(x => x.kind === 'benchmark')?.start,
    benchmarkDone: firstEnd('benchmark'),
    catalogStart: list.find(x => x.kind === 'catalog')?.start,
    catalogDone: firstEnd('catalog'),
    basemapStyleStart: list.find(x => x.kind === 'basemapStyle' && isBaseStyle(x))?.start,
    basemapStyleDone: firstEnd('basemapStyle', isBaseStyle),
    overlayStyleFirst: firstEnd('overlayStyle'),
    overlayStyleAll: lastEndBefore('overlayStyle'),
    overlayStylesN: list.filter(x => x.kind === 'overlayStyle').length,
    spriteFirst: firstEnd('spriteJson') ?? firstEnd('spritePng'),
    spriteDone:
      lastEndBefore('spriteJson') && lastEndBefore('spritePng')
        ? Math.max(lastEndBefore('spriteJson'), lastEndBefore('spritePng'))
        : (lastEndBefore('spriteJson') ?? lastEndBefore('spritePng')),
    glyphFirst: firstEnd('glyph'),
    glyphDone: lastEndBefore('glyph'),
    glyphN: list.filter(x => x.kind === 'glyph' && before(x)).length,
    baseTileStart: list.find(x => x.kind === 'baseTile')?.start,
    baseTileFirst: firstEnd('baseTile'),
    baseTileDone: lastEndBefore('baseTile'),
    baseTileN: list.filter(x => x.kind === 'baseTile' && before(x)).length,
    presenceTileFirst: firstEnd('presenceTile'),
    presenceTileDone: lastEndBefore('presenceTile'),
    presenceTileN: list.filter(x => x.kind === 'presenceTile' && before(x)).length,
    overlayTileFirst: firstEnd('overlayTile'),
    overlayTileDone: lastEndBefore('overlayTile'),
    overlayTileN: list.filter(x => x.kind === 'overlayTile' && before(x)).length,
    swRegistered: list.find(x => x.kind === 'sw')?.start,
    swFetches: list.filter(
      x =>
        x.initiator?.startsWith('script') &&
        x.start > (revealAt ?? Infinity) - 0 &&
        x.kind !== 'js' &&
        false
    ).length,
  };
  const totals = {};
  for (const r of list) {
    const t = (totals[r.kind] ??= { n: 0, bytes: 0 });
    t.n++;
    t.bytes += r.bytes ?? 0;
  }
  const metrics = Object.fromEntries(perfMetrics.metrics.map(m => [m.name, m.value]));

  return {
    profile,
    net,
    index,
    url: url.toString(),
    /** Host load (1/5/15 min) when the run ended — the harness is not
     *  immune to a busy machine; the table must say so. */
    hostLoad: loadavg().map(v => Math.round(v * 10) / 10),
    revealed: done,
    reloads,
    marks: {
      ...(boot?.marks ?? {}),
      ...marks,
      ...(boot?.longTasksBeforeReveal !== undefined
        ? {
            longTasksBeforeReveal: boot.longTasksBeforeReveal,
            longTaskMaxBeforeReveal: boot.longTaskMaxBeforeReveal,
          }
        : {}),
    },
    netMarks,
    perfMarks: boot?.perfMarks ?? [],
    sources: boot?.sources ?? {},
    styleAtHandle: boot?.styleAtHandle,
    paint: boot?.paint ?? [],
    dom: boot?.dom,
    load: boot?.load,
    metrics,
    requests: list.map(r => ({ ...r, requestTime: undefined })),
    totals,
    console: boot?.console ?? [],
    catalogLayers: styleInfo.catalog?.data?.map(l => ({
      slug: l.slug,
      role: l.role,
      show: l.show,
      is_default: l.is_default,
      spec: l.spec,
      style_url: l.style_url,
      parameters: l.parameters?.length ?? 0,
    })),
    basemapStyleUrl: styleInfo.basemap.find(b => !/mode=tokenized/.test(b.url))?.url,
    basemapSources: styleInfo.basemap.flatMap(b =>
      Object.entries(b.style.sources ?? {}).map(([id, s]) => ({
        id,
        type: s.type,
        url: s.url,
        tiles: s.tiles,
        minzoom: s.minzoom,
        maxzoom: s.maxzoom,
      }))
    ),
    overlaySources: styleInfo.overlay.flatMap(o =>
      Object.entries(o.style.sources ?? {}).map(([id, s]) => ({
        style: shortUrl(o.url),
        id,
        type: s.type,
        tiles: s.tiles,
        data: typeof s.data === 'string' ? s.data.slice(0, 120) : undefined,
      }))
    ),
  };
}

// ── Chain dump ─────────────────────────────────────────────────────────────
function dumpChain(run) {
  const reveal = run.marks.splashOut ?? Infinity;
  console.log(
    `\n  ── request chain (run #${run.index}, reveal at ${Math.round(reveal)} ms; js/css modules collapsed) ──`
  );
  let last = 0;
  let jsOpen = null;
  const flushJs = () => {
    if (!jsOpen) return;
    console.log(
      `  ${String(Math.round(jsOpen.start)).padStart(6)} → ${String(Math.round(jsOpen.end)).padStart(6)}  ${'js/css'.padEnd(13)} ${''.padEnd(8)} ${String(jsOpen.bytes).padStart(8)}  ${jsOpen.n} modules (${jsOpen.first} …)`
    );
    jsOpen = null;
  };
  const all = run.requests.filter(r => r.start < reveal + 300).sort((a, b) => a.start - b.start);
  for (const r of all) {
    if (r.kind === 'js' || r.kind === 'css') {
      if (!jsOpen)
        jsOpen = {
          start: r.start,
          end: r.end ?? r.start,
          n: 0,
          bytes: 0,
          first: shortUrl(r.url).slice(0, 60),
        };
      jsOpen.n++;
      jsOpen.bytes += r.bytes ?? 0;
      jsOpen.end = Math.max(jsOpen.end, r.end ?? r.start);
      last = Math.max(last, r.end ?? r.start);
      continue;
    }
    flushJs();
    const gap = r.start - last;
    last = Math.max(last, r.end ?? r.start);
    const flag = gap > 150 && r.start > 100 ? `  ← gap ${Math.round(gap)} ms` : '';
    console.log(
      `  ${String(Math.round(r.start)).padStart(6)} → ${String(Math.round(r.end ?? NaN)).padStart(6)}  ${r.kind.padEnd(13)} ${String(r.priority ?? '').padEnd(8)} ${String(r.bytes ?? '').padStart(8)}  ${shortUrl(r.url).slice(0, 110)}${r.failed ? ' FAILED ' + r.failed : ''}${flag}`
    );
  }
  flushJs();
  console.log('  ── marks ──');
  for (const [k, v] of Object.entries(run.marks))
    console.log(`  ${String(Math.round(v)).padStart(6)}  ${k}`);
  for (const [k, v] of Object.entries(run.netMarks))
    if (typeof v === 'number') console.log(`  ${String(Math.round(v)).padStart(6)}  net.${k}`);
  if (Object.keys(run.sources).length) {
    console.log('  ── sources (content / loaded) ──');
    for (const [id, s] of Object.entries(run.sources))
      console.log(
        `  ${id.padEnd(40)} content ${Math.round(s.content ?? NaN)}  loaded ${Math.round(s.loaded ?? NaN)}`
      );
  }
  if (run.console.length) {
    console.log('  ── console ──');
    for (const c of run.console.slice(0, 40))
      console.log(
        `  ${String(Math.round(c.t ?? NaN)).padStart(6)}  ${c.level.padEnd(5)} ${c.text.slice(0, 140)}`
      );
  }
}

// ── Main ───────────────────────────────────────────────────────────────────
const launchOpts = SWIFTSHADER
  ? { headless: true, args: ['--enable-unsafe-swiftshader'] }
  : {
      headless: true,
      channel: 'chromium',
      args: [
        '--use-angle=gl',
        '--ignore-gpu-blocklist',
        '--enable-gpu',
        '--enable-unsafe-swiftshader',
      ],
    };
const browser = await chromium.launch(launchOpts);
console.log(
  `boot-timeline → ${URL_}  runs=${RUNS}  profiles=${PROFILES}  nets=${NETS}  sw=${BLOCK_SW ? 'block' : 'allow'}  gpu=${SWIFTSHADER ? 'swiftshader' : 'angle/gl'}${GPU_TIER ? '  ?gpuTier=' + GPU_TIER : ''}`
);
const results = [];
for (const profile of PROFILES) {
  for (const net of NETS) {
    if (ONLY && ONLY !== `${profile}/${net}`) continue;
    for (let i = 0; i < RUNS; i++) {
      const run = await runOnce(browser, { profile, net, index: i });
      results.push(run);
      const m = run.marks;
      console.log(
        `  ${profile.padEnd(8)} ${net.padEnd(7)} #${i}  splashOut ${String(Math.round(m.splashOut ?? NaN)).padStart(6)}  mapCanvas ${String(Math.round(m.mapCanvas ?? NaN)).padStart(6)}  catalog ${String(Math.round(run.netMarks.catalogDone ?? NaN)).padStart(6)}  style ${String(Math.round(run.netMarks.basemapStyleDone ?? NaN)).padStart(6)}  baseTile1st ${String(Math.round(run.netMarks.baseTileFirst ?? NaN)).padStart(6)}  ovlTile1st ${String(Math.round(run.netMarks.overlayTileFirst ?? NaN)).padStart(6)}  load ${String(Math.round(m.mapHandle ?? NaN)).padStart(6)}  reqs ${run.requests.length}`
      );
    }
  }
}
await browser.close();

// ── Summary ────────────────────────────────────────────────────────────────
const MARK_ORDER = [
  'fcp',
  'appMounted',
  'vueSplash',
  'mapCanvas',
  'net.benchmarkDone',
  'net.catalogDone',
  'net.basemapStyleDone',
  'net.spriteDone',
  'net.glyphFirst',
  'net.glyphDone',
  'net.baseTileFirst',
  'net.baseTileDone',
  'net.overlayStyleAll',
  'net.overlayTileFirst',
  'net.overlayTileDone',
  'mapHandle',
  'styleLoad',
  'mapIdle',
  'splashOut',
  'bootingRemoved',
  'longTasksBeforeReveal',
];
const cells = {};
for (const r of results) {
  const key = `${r.profile}/${r.net}`;
  (cells[key] ??= []).push(r);
}
console.log('\n════════ summary (ms from navigation start; p50 / p95 / max; n) ════════');
for (const [key, runs] of Object.entries(cells)) {
  const values = mk =>
    runs.map(r => (mk.startsWith('net.') ? r.netMarks[mk.slice(4)] : r.marks[mk]));
  console.log(
    `\n▶ ${key}  n=${runs.length}  revealed=${runs.filter(r => r.revealed).length}/${runs.length}`
  );
  console.log(
    `  ${'mark'.padEnd(26)} ${'p50'.padStart(7)} ${'p95'.padStart(7)} ${'max'.padStart(7)}   n`
  );
  for (const mk of MARK_ORDER) {
    const v = values(mk);
    const n = v.filter(x => x !== undefined).length;
    if (n === 0) continue;
    const p50 = median(v),
      p95 = percentile(v, 95),
      mx = percentile(v, 100);
    console.log(
      `  ${mk.padEnd(26)} ${String(Math.round(p50)).padStart(7)} ${String(Math.round(p95)).padStart(7)} ${String(Math.round(mx)).padStart(7)}  ${n}`
    );
  }
  const kinds = {};
  for (const r of runs)
    for (const [k, t] of Object.entries(r.totals)) {
      kinds[k] ??= { n: 0, bytes: 0 };
      kinds[k].n += t.n;
      kinds[k].bytes += t.bytes;
    }
  const kindRows = Object.entries(kinds).sort((a, b) => b[1].bytes - a[1].bytes);
  console.log(
    `  requests by kind (avg per run): ${kindRows.map(([k, t]) => `${k} ${(t.n / runs.length).toFixed(0)}×${Math.round(t.bytes / runs.length / 1024)}k`).join(', ')}`
  );
  if (DUMP_CHAINS) {
    const revealValues = runs.map(r => r.marks.splashOut ?? Infinity).sort((a, b) => a - b);
    const mid = revealValues[Math.floor(revealValues.length / 2)];
    dumpChain(runs.find(r => (r.marks.splashOut ?? Infinity) === mid));
  }
}
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        url: URL_,
        runs: RUNS,
        blockSw: BLOCK_SW,
        gpuTier: GPU_TIER,
        swiftshader: SWIFTSHADER,
        results,
      },
      null,
      1
    )
  );
  console.log(`\nwrote ${OUT}`);
}

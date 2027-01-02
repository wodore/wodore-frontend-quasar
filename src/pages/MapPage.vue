<script setup lang="ts">
import { defineAsyncComponent, onMounted, ref, watch } from 'vue';
import { whenIdle } from '@services/idle';
import { isCrawlerUA } from '@services/crawler-ua';
import { bootMark } from '@services/boot-timeline';
import { runBootPrefetch } from '@services/boot-prefetch';
import { useMeteoStore } from '@stores/meteo-store';
import WdMapLoader from 'components/map/WdMapLoader.vue';

const WdMapView = defineAsyncComponent(() => import('components/map/WdMapView.vue'));

// First paint is the static boot shell (index.html) plus the loader
// grid; the MapLibre boot (chunk download, style chain, GPU
// detection, tiles) starts in the next idle slot so it never contends
// with the first-paint critical path. mapReady is per page instance —
// re-entering the route remounts the page and re-gates.
//
// The loader UX is a SINGLE visual (owner spec, 2026-10): the branded
// grid + logo + spinner (WdMapLoader) covers the map from first paint
// until the base basemap AND the overlays have rendered
// (WdMapView 'rendered'), then fades out — no intermediate spinners,
// no white window. The Suspense fallback uses the same component so
// the chunk-loading phase is visually identical.
const mapReady = ref(false);
const mapRendered = ref(false);
/** MapLibre `load` fired — pre-reveal signal for the splash (words fade
 * out, no new hills). */
const mapLibreReady = ref(false);

// Crawler render path (SEO): index-building bots (see
// services/crawler-ua.ts — same UA list as the SEO edge) get the app
// WITHOUT the map. WdMapView — and with it the whole MapLibre payload
// (chunk, worker, styles, tiles) — never mounts, so the renderer sees
// the hut panel content fast. The panel is route-driven (usePlace →
// /v1/huts/{slug}), not map-seeded: nothing the crawler indexes is
// lost. Perf-only gate — same DOM minus the map, no cloaking.
const skipMap = isCrawlerUA();
/** How long the boot prefetch waits for the window `load` event at most. */
const BOOT_PREFETCH_LOAD_CAP_MS = 300;

// First-visit boot prefetch (perf/first-visit-boot): the catalog and the
// default basemap's style document — whose inputs the synchronous GPU
// probe settles — start downloading NOW, in parallel with the idle-gated
// map mount, instead of one serial round trip after it. No-op on every
// warm boot and for crawlers (see services/boot-prefetch.ts). Until the
// entry chunks' modulepreloads are in (the window `load` event), capped
// at 300 ms: on a slow link the prefetch's ~50 kB otherwise delayed the
// app's own JS tail by 0.3–0.4 s (measured Slow 4G), which moved the
// mount — and with it the splash scheduler's cap timer. The cap keeps the
// fast-link gain when `load` lingers on fonts and images.
if (!skipMap) {
  const startBootPrefetch = () => {
    bootMark('map-page');
    runBootPrefetch();
  };
  if (document.readyState === 'complete') startBootPrefetch();
  else {
    window.addEventListener('load', startBootPrefetch, { once: true });
    window.setTimeout(() => {
      window.removeEventListener('load', startBootPrefetch);
      startBootPrefetch();
    }, BOOT_PREFETCH_LOAD_CAP_MS);
  }
}

onMounted(() => {
  if (skipMap) {
    // No map reveal will ever release these — take the page out of the
    // boot phase directly (index.html sets wd-map-focus + wd-booting;
    // WdMapView's reveal is the usual removal point).
    document.documentElement.classList.remove('wd-map-focus', 'wd-booting');
    document.body.classList.remove('wd-map-focus', 'wd-booting');
    return;
  }
  void whenIdle(() => {
    mapReady.value = true;
  });
});

// Background weather-code prefetch (owner spec: "frontend in the
// background"): once the splash has fully revealed, the next idle slot
// fills the /v1/meteo/weather_codes SWR cache (progress-bar skipped) —
// the first weather widget then opens instantly instead of eating the
// ~1s cold lookup. Never on the boot critical path; once per visit.
const meteoStore = useMeteoStore();
watch(
  mapRendered,
  revealed => {
    if (!revealed) return;
    void whenIdle(() => meteoStore.prefetchWeatherCodes());
  },
  { once: true }
);
</script>

<template>
  <q-page class="map-page">
    <!-- ONE splash instance spans the whole boot → reveal. The earlier
         v-if/v-else pair mounted a SECOND WdMapLoader when mapReady
         flipped — restarting the entrance choreography (wordmark
         vanished and rose again, mountains replayed) mid-boot. The map
         mounts INSIDE the same tree; the loader stays on top until
         `rendered`, no Suspense fallback needed (it covers that phase
         too). -->
    <Suspense v-if="mapReady && !skipMap">
      <q-no-ssr>
        <WdMapView @rendered="mapRendered = true" @mapready="mapLibreReady = true" />
      </q-no-ssr>
    </Suspense>
    <WdMapLoader v-if="!skipMap" :rendered="mapRendered" :map-ready="mapLibreReady" />
  </q-page>
</template>

<style lang="scss" scoped>
.map-page {
  position: relative;
}
</style>

<!-- One glyph from the backend icon library: stored reference → cached SVG. -->
<script setup lang="ts">
import { ref, watch } from 'vue';

import { bundledIconUrl, getBackendIconUrl, parseIconRef, preloadIconImage } from '@services/icons';

const props = withDefaults(
  defineProps<{
    /** Stored icon reference "pack/slug[@style]" (services/icons) —
     *  unparsable values (legacy or unknown) show an empty placeholder. */
    icon?: string | null;
    /** Pre-resolved asset URL (e.g. from a search result) — skips lookup. */
    url?: string | null;
    /** Force the mono treatment for a pre-resolved `url`: the glyph is a
     *  black silhouette, inverted on dark surfaces (the `--mono` class
     *  the `@mono` suffix of an `icon` ref selects on its own). */
    mono?: boolean;
    size?: number;
    /** `loading="eager"` + high fetch priority — for glyphs that are on
     *  screen at mount (the overlay control's group icon and chips). The
     *  default stays lazy: lazy-loaded images wait for a layout-dependent
     *  intersection check, which on a busy boot main thread lands well
     *  after the element exists — the icon "arrived after the map" on
     *  phones (perf/overlay-chip-icon). Grids (icon picker) keep lazy. */
    eager?: boolean;
  }>(),
  {
    icon: null,
    url: null,
    mono: false,
    size: 20,
    eager: false,
  }
);

const resolvedUrl = ref<string | null>(props.url ?? null);
const isMono = ref(false);
let requestSeq = 0;

watch(
  () => [props.icon, props.url, props.mono] as const,
  async ([icon, url, mono]) => {
    const seq = ++requestSeq;
    const parsed = parseIconRef(icon);
    isMono.value = mono || parsed?.style === 'mono';
    if (url) {
      resolvedUrl.value = url;
      return;
    }
    if (!parsed) {
      resolvedUrl.value = null;
      return;
    }
    // First paint: the predefined group glyphs are bundled (services/icons
    // bundledIconUrl) — show them at once; other refs keep the empty
    // placeholder until the library answers.
    resolvedUrl.value = bundledIconUrl(parsed);
    const found = await getBackendIconUrl(parsed.slug, parsed.style, parsed.pack);
    if (seq !== requestSeq || !found || found === resolvedUrl.value) return;
    if (props.eager) {
      // The library stays authoritative: warm the asset first, THEN swap
      // the src — the stand-in (or placeholder) stays on screen until the
      // real glyph is in the memory cache, so the swap never blanks the
      // box (and a glyph the library fails to deliver never replaces a
      // good stand-in). Lazy glyphs (grids) set the src directly: the
      // browser keeps the current image until the new one loads.
      const warmed = await preloadIconImage(found);
      if (!warmed || seq !== requestSeq) return;
    }
    resolvedUrl.value = found;
  },
  { immediate: true }
);
</script>

<template>
  <img
    v-if="resolvedUrl"
    class="wd-backend-icon"
    :class="{ 'wd-backend-icon--mono': isMono }"
    :src="resolvedUrl"
    :width="size"
    :height="size"
    alt=""
    :loading="eager ? 'eager' : 'lazy'"
    :fetchpriority="eager ? 'high' : undefined"
    decoding="async"
  />
  <!-- Same-size placeholder keeps the layout while resolving (or for
       references that no longer resolve) -->
  <span
    v-else
    class="wd-backend-icon wd-backend-icon--empty"
    :style="{ width: `${size}px`, height: `${size}px` }"
    aria-hidden="true"
  />
</template>

<style scoped>
.wd-backend-icon {
  display: inline-block;
  vertical-align: middle;
}
</style>

<style lang="scss">
// Mono (High Contrast) glyphs are black — invert them on dark surfaces
// so they stay visible; colored styles render untinted. Global because
// dark-mode overrides must reach every mount point (map toolbar, menus,
// teleported dialogs).
body.body--dark .wd-backend-icon--mono {
  filter: invert(1);
}
</style>

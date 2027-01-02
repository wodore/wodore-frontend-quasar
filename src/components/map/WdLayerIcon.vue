<!-- One catalog layer's menu glyph (backend #576: layer icons come from
     categories). The catalog `icon_url` — the layer category's mono SVG,
     absolutized by the catalog mapping — renders through WdBackendIcon
     with the mono treatment: black on light surfaces, inverted on dark
     ones. A layer without an icon (neither a category nor an override)
     falls back to the design system's generic "overlay layers" glyph
     (the overlay toggle's own artwork) instead of an empty image box.
     Always eager: the glyph sits in a visible chip/row/popup at mount —
     lazy loading would hold it for a layout-dependent intersection check
     behind the boot main thread (perf/overlay-chip-icon); the catalog
     store warms the active group's chip URLs the moment the catalog lands
     (map-catalog-store compileCatalogOverlays). -->
<script setup lang="ts">
import WdBackendIcon from '@components/media/WdBackendIcon.vue';

withDefaults(
  defineProps<{
    /** Absolutized catalog `icon_url`; null/undefined → the generic
     *  layer glyph. */
    url?: string | null;
    size?: number;
  }>(),
  { url: null, size: 20 }
);

/** The design system's stacked-layers glyph (wodore-design
 *  `icons/export/overlay-switch.svg`). Colored artwork that reads on
 *  light AND dark chips — so the stand-in takes no mono inversion. */
const GENERIC_LAYERS_ICON = new URL(
  '/src/assets/wodore-design/icons/export/overlay-switch.svg',
  import.meta.url
).href;
</script>

<template>
  <WdBackendIcon v-if="url" :url="url" mono :size="size" eager />
  <WdBackendIcon v-else :url="GENERIC_LAYERS_ICON" :size="size" eager />
</template>

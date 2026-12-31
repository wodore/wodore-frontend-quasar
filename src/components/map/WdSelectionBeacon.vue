<!-- Selection beacon (selection-beacon.ts): the picked cluster member's
     highlight before its tile symbol exists. A DOM marker at the place's
     own position — the selection plate's look (white disc, ring in the
     category colour, the family's glyph) — positioned through the map
     projector exactly like the anchored popup (viewport px, glued through
     the fly on every move frame). Blind to taps: it may open nothing, and
     it never moves the camera. The adapter shows it the moment the member
     is picked and drops it the moment the symbol is placed (or after the
     safety timeout) — see WdMapView. -->
<script setup lang="ts">
import { ref, watch, onScopeDispose } from 'vue';
import { useProjector } from '@selection/projector';
import type { LatLng } from '@selection/types';

const props = defineProps<{
  /** The place's own position (the near row's coordinates). */
  location: LatLng;
  /** The place's category colour — the ring; the plate's neutral blue
   *  without one (`#2673bf`, the backend's plate stroke fallback). */
  color?: string | null;
  /** The overlay family's catalog glyph (mono SVG) — drawn inside the
   *  disc in the ring's colour; the disc alone without one. */
  iconUrl?: string | null;
}>();

const markerEl = ref<HTMLElement | null>(null);
const projectorRef = useProjector();

/** Centre the marker on the projected position (CSS `translate`, like
 *  the popup — the individual property, so nothing else transforms it). */
function place(): void {
  const projector = projectorRef.value;
  const node = markerEl.value;
  if (!projector || !node) return;
  const p = projector.project(props.location);
  node.style.translate = `${p.x}px ${p.y}px`;
}

let unsubscribeMove: (() => void) | null = null;
watch(
  [projectorRef, () => props.location],
  ([projector]) => {
    unsubscribeMove?.();
    unsubscribeMove = null;
    if (!projector) return;
    unsubscribeMove = projector.onMove(place);
    place(); // flush:'post' → the marker is mounted: position synchronously
  },
  { immediate: true, flush: 'post' }
);
onScopeDispose(() => unsubscribeMove?.());
</script>

<template>
  <Teleport to="body">
    <div
      ref="markerEl"
      class="wd-sel-beacon"
      :style="{ '--wd-beacon-ring': color || '#2673bf' }"
      aria-hidden="true"
      data-testid="selection-beacon"
    >
      <span
        v-if="iconUrl"
        class="wd-sel-beacon__icon"
        :style="{ maskImage: `url(${iconUrl})`, WebkitMaskImage: `url(${iconUrl})` }"
      />
    </div>
  </Teleport>
</template>

<style lang="scss" scoped>
// The overlay plate at the reveal zoom: a ~30 px white disc (circle-radius
// 15 at z15) with the selection's ~2 px ring; the twin's icon inside.
// Below the popup (z 2400), above the map and its controls; transparent
// to every pointer so it can neither be tapped nor block the map.
.wd-sel-beacon {
  position: fixed;
  top: 0;
  left: 0;
  width: 30px;
  height: 30px;
  margin: -15px 0 0 -15px;
  translate: -100px -100px; // off-screen until placed
  z-index: 2300;
  pointer-events: none;
  box-sizing: border-box;
  border-radius: 50%;
  background: #ffffff;
  box-shadow:
    0 0 0 2px var(--wd-beacon-ring, #2673bf),
    0 1px 3px rgba(0, 0, 0, 0.25);
  display: grid;
  place-items: center;
  will-change: translate;
}

.wd-sel-beacon__icon {
  display: block;
  width: 16px;
  height: 16px;
  background: var(--wd-beacon-ring, #2673bf);
  mask-size: contain;
  mask-repeat: no-repeat;
  mask-position: center;
  -webkit-mask-size: contain;
  -webkit-mask-repeat: no-repeat;
  -webkit-mask-position: center;
}
</style>

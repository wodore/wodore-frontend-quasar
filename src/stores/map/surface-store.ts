/**
 * Map surfaces — the REAL geometry of the floating panels that cover the
 * map, published by the panels themselves and read by the map's reveal
 * logic (map-reveal.ts / WdMapView) so a selected place is never moved
 * for a panel that is not there, nor left under one that is.
 *
 * Before this store the map ASSUMED the panels: a left column of
 * 380/460 px on desktop (while the card defaults to minimized and only
 * covers its own bottom-left rect) and a bottom sheet of "50 % of the
 * window" on mobile (fed from a Quasar footer offset that never changes,
 * because the sheet lives outside QLayout — while the sheet's peek snap
 * is 330 px and it snaps up to 70vh / full height).
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

/**
 * What the mobile sheet keeps free at the top: the topbar pill (10px top
 * offset + 52px height) plus the 14px gap under it. The sheet's max snap
 * and the map's mobile top inset are the same reservation — ONE number.
 */
export const SHEET_TOP_RESERVATION = 10 + 52 + 14;

/** A viewport-px rectangle a panel covers (`right`/`bottom` exclusive). */
export interface SurfaceRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The desktop content card while open (null while closed). */
export interface ContentCard {
  rect: SurfaceRect;
  minimized: boolean;
}

export const useMapSurfaceStore = defineStore('map-surface', () => {
  /**
   * Mobile bottom sheet: its VISIBLE height in px, measured from the
   * viewport bottom (the pure-web-bottom-sheet host's scroll position —
   * 330 at the peek snap, ~70vh, full height at the top snap). 0 while
   * closed/unmounted.
   */
  const sheetInset = ref(0);

  /**
   * The sheet's peek-snap height (what a FRESH open will cover before it
   * has measured itself): 330 px plus the safe-area inset. Written by the
   * sheet once it settled on its initial snap.
   */
  const sheetPeekInset = ref(330);

  /** The desktop content card while open; null while closed. */
  const card = ref<ContentCard | null>(null);

  /**
   * What the desktop card will cover at its NEXT open — the sticky
   * minimized/expanded state decides the height, so the map can predict
   * the card before the route has rendered it.
   */
  const cardNextOpen = ref<ContentCard>({
    rect: { left: 0, top: 0, right: 380, bottom: 0 },
    minimized: true,
  });

  return { sheetInset, sheetPeekInset, card, cardNextOpen };
});

<script setup lang="ts">
/**
 * WdMapPopup — the anchored popup shell (OpenSpec `add-place-interactions`,
 * capability `place-popup`). Mounted ONCE in MainLayout as a sibling of the
 * map (survives engine identity switches); teleports to body to escape the
 * map container's overflow/stacking.
 *
 * Chrome (Opus UX spec 2026-11-01): NO dedicated header row — the close
 * button floats absolute at the card's top-right corner; the content's
 * first row clears it via padding-right. Card sizing: min-width 232px
 * (consistent feel), max-width clamped to viewport. Edge treatment:
 * ridge hairline + the sanctioned over-map shadow (DESIGN.md approved
 * exception for chrome floating over imagery).
 *
 * Stacked places (owner #5, redo 2026-12-19): a tap that hits several
 * places opens a CHOOSER — nothing picked yet, one row per place with
 * its category icon, name and type (all instant, from the tile props).
 * Tapping a row opens that place's detail with a "‹ all places" way
 * back. (The old 1/n chip with a name-only list pre-highlighted the
 * first candidate and repeated it below in the detail — "the overview
 * is not good, and it is confusing that one is already selected".)
 * Re-anchors on every mode change (dirty flag).
 *
 * Anchoring (rAF discipline, place-popup spec): the adapter's projector
 * returns VIEWPORT px; map `move` events set a dirty flag; ONE rAF loop
 * drains the flag while open. Position writes are IMPERATIVE — through
 * the `translate` PROPERTY, never `transform`: the individual properties
 * apply before `scale`, so the card scales about its anchor AT ITS
 * POSITION (through `transform` the enter animation's scale took the
 * position with it and the card slid in from the screen's top-left —
 * owner 2026-12-24). clampToViewport keeps the card clear of chrome
 * insets, flipping above/below the pin. transform-origin sits ON the pin
 * (`--wd-stem-x`, the anchor gap beyond the stem edge): the card rises
 * from its anchor — a short translate toward the pin + fade + scale
 * 0.95→1 (WdMapPopup's enter/leave). Measurement uses
 * offsetWidth/offsetHeight (layout size — never the scaled visual box).
 */
import {
  computed,
  watch,
  shallowRef,
  ref,
  markRaw,
  nextTick,
  onScopeDispose,
  type Component,
} from 'vue';
import { useI18n } from 'vue-i18n';
import { useRafFn, useResizeObserver } from '@vueuse/core';
import WdCategoryIcon from '@components/categories/WdCategoryIcon.vue';
import { useSelectionStore } from '@stores/map/selection-store';
import { useProjector } from '@selection/projector';
import { clampToViewport, POPUP_ANCHOR_GAP, type ViewportChrome } from '@selection/clamp-viewport';
import { currentLocale } from '@services/locale';
import type { EntrySurfaces } from '@selection/types';
import { leadTransportCategory } from '@selection/entries/transport/modes';

const selection = useSelectionStore();
const projectorRef = useProjector();
const { t, te } = useI18n();

const cardEl = ref<HTMLElement | null>(null);
const side = shallowRef<'above' | 'below'>('above');
/** Anchor is outside the viewport — the card is visually hidden (CSS
 *  fade/scale-out) but stays in the store; it pops back when the map
 *  pans the anchor back in (animated hide/reveal, owner 2026-11-01). */
const anchorOffScreen = shallowRef(false);
/** Whether updateAnchor() has written a real transform at least once —
 *  the card is visibility:hidden until then (never painted at 0,0). */
const positioned = shallowRef(false);

/** Display name for the SHELL title strip (entries with a `name` prop
 *  that do NOT own their title in the popup content). Transport carries
 *  stop_name in its CONTENT component; entries declaring
 *  `popupOwnsTitle` (amenity — transport grammar: icon + eyebrow + name)
 *  render the name themselves and suppress the strip. */
const title = computed(() => {
  if (selection.popupEntry?.popupOwnsTitle) return '';
  const props = selection.popupTarget?.props as Record<string, unknown> | undefined;
  if (!props) return '';
  return String(props[`name_${currentLocale()}`] ?? props.name ?? '');
});

// ── Chrome insets (px): topbar pill 10+52 + gap, bottom-left map chrome.
const CHROME: ViewportChrome = { top: 74, right: 12, bottom: 68, left: 12 };

function updateAnchor(): void {
  const card = cardEl.value;
  const target = selection.popupTarget;
  const projector = projectorRef.value;
  if (!card || !target?.location || !projector) return;
  const anchor = projector.project(target.location);
  // ANIMATED OFF-SCREEN HIDE/REVEAL (owner 2026-11-01): when the anchor
  // leaves the viewport, fade+scale the card out (CSS class — the popup
  // target STAYS in the store, map click still fully closes). When the
  // anchor re-enters on a later move frame, the class lifts and the
  // card pops back at its re-clamped position.
  const offScreen =
    anchor.x < -20 ||
    anchor.x > window.innerWidth + 20 ||
    anchor.y < -20 ||
    anchor.y > window.innerHeight + 20;
  if (offScreen !== anchorOffScreen.value) {
    anchorOffScreen.value = offScreen; // bound as a class — see the template
  }
  if (offScreen) return; // hidden — skip positioning until back in view

  // Layout size (offsetWidth/Height) — NOT getBoundingClientRect.
  const clamped = clampToViewport(
    anchor,
    { width: card.offsetWidth, height: card.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight },
    CHROME
  );
  card.style.translate = `${clamped.x}px ${clamped.y}px`;
  side.value = clamped.side;
  // The stem sits at the anchor's x — its offset from the card's left
  // edge feeds the stem AND the transform-origin (the pin, the anchor
  // gap beyond the stem edge: the card enters and leaves from there).
  const stemX = Math.max(
    card.offsetWidth * 0.2,
    Math.min(card.offsetWidth * 0.8, anchor.x - clamped.x)
  );
  card.style.setProperty('--wd-stem-x', `${Math.round(stemX)}px`);
  // Position is now authoritative — the card may be painted.
  positioned.value = true;
}

// ── Entry popup CONTENT (module-scope cache, GLM F1) ─────────────────
const surfacesCache = new Map<string, Promise<EntrySurfaces>>();

const popupContent = shallowRef<Component | null>(null);
let contentSeq = 0;

watch(
  () => selection.popupEntry,
  async entry => {
    const token = ++contentSeq;
    popupContent.value = null; // GLM F2: drop stale component immediately
    if (!entry?.surfaces) return;
    let promise = surfacesCache.get(entry.id);
    if (!promise) {
      promise = entry.surfaces();
      surfacesCache.set(entry.id, promise);
      promise.catch(() => surfacesCache.delete(entry.id));
    }
    try {
      const surfaces = await promise;
      if (token !== contentSeq) return;
      popupContent.value = surfaces.popup ? markRaw(surfaces.popup) : null;
    } catch {
      if (token === contentSeq) popupContent.value = null;
    }
  },
  { immediate: true }
);

// ── rAF re-anchoring ────────────────────────────────────────────────────
let dirty = false;
const { pause, resume } = useRafFn(
  () => {
    if (!dirty) return;
    dirty = false;
    updateAnchor();
  },
  { immediate: false }
);

// Content-driven size changes re-anchor the card (stem x, the above-side
// bottom edge): `width: max-content` lets a resolving localized name or
// expanding route pills grow the card away from its pin otherwise.
useResizeObserver(cardEl, () => {
  dirty = true;
});

let unsubscribeMove: (() => void) | null = null;
watch(
  [projectorRef, () => selection.popupTarget, () => popupContent.value],
  ([projector, target]) => {
    unsubscribeMove?.();
    unsubscribeMove = null;
    if (!projector || !target) {
      positioned.value = false; // fresh mount must re-earn visibility
      pause();
      return;
    }
    unsubscribeMove = projector.onMove(() => {
      dirty = true;
    });
    updateAnchor(); // flush:'post' → card mounted: position synchronously
    resume();
  },
  { immediate: true, flush: 'post' }
);

// Engine swap (unregister): close the popup.
watch(projectorRef, p => {
  if (!p) selection.closePopup();
});

// (Retarget watcher removed with the Transition.)

// ── Stacked places: chooser → detail (card grows/shrinks) ───────────────
const hasCandidates = computed(() => selection.candidates.length > 1);
/** The popup opens as a chooser; a row tap opens that place (once per candidate set). */
const choosing = shallowRef(true);
watch(
  () => selection.candidates,
  () => {
    choosing.value = true;
  }
);

/** One chooser row, all from the tile props — no fetch, instant. */
interface CandidateRow {
  key: string;
  label: string;
  /** Category identifier for the icon (`accommodation.hut`, `restaurant.restaurant`), when known. */
  icon: string | null;
  /** Marker color for the icon-less swatch fallback. */
  color: string | null;
  /** Readable type line: transport / the kind (localized where the app has it) / the category's slug part. */
  type: string | null;
}

/** 'pizza' → 'Pizza'; 'health_and_emergency' → 'Health and emergency'. */
function readableSlug(slug: string): string {
  return slug.charAt(0).toUpperCase() + slug.slice(1).replace(/_/g, ' ');
}

/**
 * Backend accommodation kind slugs that differ from the app's `hut.*`
 * label keys (the categories list: campgr, shelter, selfhut, bhotel…).
 */
const KIND_KEY_ALIASES: Readonly<Record<string, string>> = {
  campgr: 'camping',
  shelter: 'basic_shelter',
  selfhut: 'unattended_hut',
  bhotel: 'basic_hotel',
  special: 'others',
  unknown: 'others',
};

/**
 * The kind label: the app's own hut-type labels cover the accommodation
 * kinds and the hut tiles' standard types (hut, hotel, bhotel…); anything
 * else reads off its slug ('restaurant.restaurant' → 'Restaurant').
 */
function kindLabel(slug: string | null): string | null {
  if (!slug) return null;
  const key = `hut.${KIND_KEY_ALIASES[slug] ?? slug}`;
  return te(key) ? t(key) : readableSlug(slug);
}

const candidateRows = computed<CandidateRow[]>(() =>
  selection.candidates.map(item => {
    const props = item.target.props as Record<string, unknown>;
    const str = (value: unknown): string | null =>
      typeof value === 'string' && value ? value : null;
    // A stop by its ENTRY (presence tiles carry `name`, overlay tiles
    // `stop_name`): its icon comes from its lead mode — the popup's rule.
    const transport = item.entry?.id === 'transport';
    const stopName = transport ? (str(props.stop_name) ?? str(props.name)) : null;
    const name = transport
      ? stopName
      : (str(props[`name_${currentLocale()}`]) ?? str(props.name) ?? null);
    // geoplaces carry `category_identifier` ('accommodation.bhotel'); hut
    // tiles carry their standard type slug ('hut', 'hotel'…) — both map to
    // the same accommodation kind family (see the accommodation entry's seed).
    const identifier = str(props.category_identifier);
    const parentSlug = str(props.parent_slug);
    const [parent, ...rest] = identifier?.split('.') ?? [];
    const kindSlug = identifier ? rest.join('.') || parent : str(props.type_standard_slug);
    const type = transport
      ? t('place.popup.transportStop')
      : (kindLabel(kindSlug) ?? (parentSlug ? readableSlug(parentSlug) : null));
    return {
      key: item.target.key,
      // No name on the tile → the type stands in and the type line drops
      // (the detail popup's rule) — never the slug (owner 2026-12-19).
      label: name ?? type ?? '·',
      icon:
        (transport ? leadTransportCategory(props) : null) ??
        identifier ??
        (kindSlug ? `accommodation.${kindSlug}` : null),
      color: str(props.color) ?? str(props.parent_color) ?? str(props.type_standard_color),
      type: !name || name === type ? null : type,
    };
  })
);

/** Pick a row. A popup-capable place flips the card in place; a
 *  detail-only one (a hut) routes its sheet and the card stays the
 *  chooser until the route clears the popup — never a half-flipped card
 *  showing the first row's content under the "ALL PLACES" strip. */
async function choose(index: number): Promise<void> {
  try {
    if (await selection.selectCandidate(index)) {
      choosing.value = false;
      reanchor();
    }
  } catch {
    // navigation failed — the chooser stays
  }
}

function backToChooser(): void {
  // Back on the list = nothing picked: the ring goes with the highlight.
  selection.unpickCandidate();
  choosing.value = true;
  reanchor();
}

/** Re-anchor after the card's content swapped: on the next frame (the new
 *  content is laid out) — the ResizeObserver below catches every other
 *  size change (a localized name resolving, route pills expanding). */
function reanchor(): void {
  dirty = true;
  void nextTick(() => {
    updateAnchor();
  });
}

onScopeDispose(() => {
  unsubscribeMove?.();
});
</script>

<template>
  <Teleport to="body">
    <Transition name="wd-popup" appear>
      <div
        v-if="selection.popupTarget"
        ref="cardEl"
        class="wd-map-popup"
        :class="{
          // hidden until positioned on a FRESH open; during the leave
          // transition (target already null) the card keeps its last
          // position so the pop-out plays
          'wd-map-popup--unpositioned': !positioned && selection.popupTarget !== null,
          // reactive, not toggled on the element: Vue's :class patch
          // would wipe an imperative class whenever a sibling class flips
          'wd-map-popup--off-screen': anchorOffScreen,
          'wd-map-popup--pending': !popupContent && !(hasCandidates && choosing),
        }"
        :data-side="side"
        :style="{ '--wd-anchor-gap': `${POPUP_ANCHOR_GAP}px` }"
        role="dialog"
        :aria-label="
          hasCandidates && choosing
            ? t('place.popup.placesHere', { count: candidateRows.length })
            : undefined
        "
        aria-modal="false"
      >
        <div class="wd-map-popup__stem" aria-hidden="true" />

        <!-- Close: floats at the card's top-right corner (owner 2026-12-19:
             needed again — a map tap also dismisses). The first row of
             every content clears it via padding-right. -->
        <button
          type="button"
          class="wd-map-popup__close"
          :aria-label="$t('place.popup.close')"
          @click.stop="selection.closePopup()"
        >
          <q-icon name="wd-close" size="16px" />
        </button>

        <!-- Stacked places: the chooser — nothing picked yet, a row per place -->
        <div v-if="hasCandidates && choosing" class="wd-map-popup__choose">
          <div class="wd-map-popup__choose-head">
            {{ t('place.popup.placesHere', { count: candidateRows.length }) }}
          </div>
          <ul class="wd-map-popup__choose-list" role="list">
            <li v-for="(row, i) in candidateRows" :key="row.key" :style="{ '--i': Math.min(i, 5) }">
              <button type="button" class="wd-map-popup__choose-row" @click="choose(i)">
                <span class="wd-map-popup__choose-icon">
                  <WdCategoryIcon
                    v-if="row.icon"
                    :identifier="row.icon"
                    variant="color"
                    :size="28"
                  />
                  <!-- Fallback: the marker's own color as a swatch dot -->
                  <span
                    v-else-if="row.color"
                    class="wd-map-popup__swatch"
                    :style="{ backgroundColor: row.color }"
                  />
                  <span v-else class="wd-map-popup__swatch wd-map-popup__swatch--neutral" />
                </span>
                <span class="wd-map-popup__choose-text">
                  <span class="wd-map-popup__choose-name">{{ row.label }}</span>
                  <span v-if="row.type" class="wd-map-popup__choose-type">{{ row.type }}</span>
                </span>
              </button>
            </li>
          </ul>
        </div>

        <div v-else class="wd-map-popup__detail">
          <!-- Way back to the chooser when this place is one of several -->
          <button
            v-if="hasCandidates"
            type="button"
            class="wd-map-popup__back"
            :aria-label="t('place.popup.allPlaces', { count: candidateRows.length })"
            @click="backToChooser"
          >
            <q-icon size="14px">
              <IconEvaArrowIosBackOutline />
            </q-icon>
            <span>{{ t('place.popup.allPlaces', { count: candidateRows.length }) }}</span>
          </button>

          <!-- Title strip (entries with a name prop; transport renders in content) -->
          <div v-if="title" class="wd-map-popup__title-strip">{{ title }}</div>

          <!-- Entry popup content -->
          <component :is="popupContent" v-if="popupContent" :target="selection.popupTarget" />
          <slot v-else />

          <!-- Expand affordance -->
          <div
            v-if="selection.popupEntry?.capabilities?.includes('detail')"
            class="wd-map-popup__footer"
          >
            <q-btn
              dense
              no-caps
              class="wd-map-popup__expand"
              :aria-label="$t('place.popup.expand')"
              @click="selection.expand()"
            >
              {{ $t('place.popup.expand') }}
            </q-btn>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style lang="scss" scoped>
// ── Card: design-language chrome (Opus UX spec) ────────────────────────
.wd-map-popup {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 2400;
  // Width follows the content between a floor and a cap (owner
  // 2026-12-19: the fixed 232px left a blank gap beside short names);
  // the card re-anchors via the rAF loop whenever its size changes
  width: max-content;
  min-width: 208px;
  max-width: min(288px, calc(100vw - 24px));
  // The skeleton floor applies only while the entry content is still
  // loading (`.wd-map-popup--pending`): a loaded card is as tall as its
  // content — the old 80px floor left the single popup bottom-heavy.
  min-height: 0;
  // Only these two ever transition on the base card: the off-screen
  // hide/reveal. The position (`translate`) never transitions — a base
  // transform transition made the enter animation start from the wrong
  // place.
  transition:
    opacity 0.15s ease-out,
    scale 0.15s ease-out;
  background: var(--wd-surface);
  color: var(--wd-ink);
  border-radius: 8px;
  border: 1px solid var(--wd-ridge); // crisp edge over busy tiles
  box-shadow: 0 1px 3px rgba(10, 20, 15, 0.2); // sanctioned over-map shadow
  padding: 8px 10px;
  overflow: visible; // stem extends outside
}

@media (min-width: 1024px) {
  .wd-map-popup {
    max-width: 320px; // long hub names stop truncating on desktop
  }
}

.wd-map-popup--pending {
  min-height: 64px; // skeleton floor before the async barrel resolves
}

// The entry content keeps room for the right-hand action rail (× above,
// geo link below) and centres in it; the picked state is tight instead
// (its back strip already fills the height).
.wd-map-popup :deep(.wd-am-popup) {
  min-height: 52px;
  display: grid;
  align-content: center;
}

.wd-map-popup__back ~ :deep(.wd-am-popup) {
  min-height: 0;
}

// Night (Opus review): the category COLOR art bakes white highlights
// that glare on the near-black card; a touch darker reads as the same
// art without the glow. The mono glyphs (tinted) are left alone.
body.body--dark .wd-map-popup :deep(.wd-cat-icon:not(.wd-cat-icon--shield)) {
  filter: brightness(0.88);
}

// The geo links' hit areas grow to 28px without moving their glyphs
// (padding out, margin back in).
.wd-map-popup :deep(.wd-am-popup__geo),
.wd-map-popup :deep(.wd-tp__geo) {
  padding: 7px;
  margin: 0 -7px -7px 0;
}

// Content swap (chooser ↔ detail): each branch remounts, so a mount
// keyframe is the whole motion.
@keyframes wd-popup-swap {
  from {
    opacity: 0;
    translate: 0 2px;
  }
}

.wd-map-popup__choose,
.wd-map-popup__detail {
  animation: wd-popup-swap 0.14s ease-out;
}

.wd-map-popup__choose-list > li {
  animation: wd-popup-swap 0.14s ease-out both;
  animation-delay: calc(var(--i, 0) * 15ms);
}

@media (prefers-reduced-motion: reduce) {
  .wd-map-popup__choose,
  .wd-map-popup__detail,
  .wd-map-popup__choose-list > li {
    animation: none;
  }
}

// ── Stem ────────────────────────────────────────────────────────────────
.wd-map-popup__stem {
  position: absolute;
  left: var(--wd-stem-x, 50%);
  width: 10px;
  height: 10px;
  background: inherit;
  border-radius: 2px;
  border: 1px solid var(--wd-ridge);
  transform: translateX(-5px) rotate(45deg);
}

.wd-map-popup[data-side='above'] .wd-map-popup__stem {
  bottom: -6px;
  border-top: none;
  border-left: none;
}

.wd-map-popup[data-side='below'] .wd-map-popup__stem {
  top: -6px;
  border-bottom: none;
  border-right: none;
}

// ── Close: floats at the card's top-right corner ───────────────────────
.wd-map-popup__close {
  position: absolute;
  z-index: 2; // above the entry popups' positioned roots — a single-place
  // popup's content painted over the button and swallowed its taps
  top: 2px;
  right: 2px;
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  padding: 0;
  background: none;
  border: none;
  border-radius: 50%;
  color: var(--wd-ink-soft);
  cursor: pointer;

  @media (hover: hover) {
    &:hover {
      background: var(--wd-wash);
      color: var(--wd-ink);
    }
  }

  &:active,
  &:focus-visible {
    background: var(--wd-wash);
    color: var(--wd-ink);
  }

  &:focus-visible {
    outline: 2px solid var(--wd-ink);
    outline-offset: -2px;
  }

  &::after {
    // a 40px hit box around the 32px control (DESIGN's target rule)
    content: '';
    position: absolute;
    inset: -4px;
  }
}

// Entry popups that own their title: their text column clears the close.
.wd-map-popup :deep(.wd-am-popup__col),
.wd-map-popup :deep(.wd-tp__col) {
  padding-right: 32px;
}

// ── Title strip (entries with name; transport uses content component) ──
.wd-map-popup__title-strip {
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 14px;
  font-weight: 600;
  color: var(--wd-ink);
  padding-right: 36px; // clear the close button
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

// ── Candidates: collapsible list ────────────────────────────────────────
// ── Stacked places: chooser (nothing picked) + the way back ──────────────
.wd-map-popup__choose-head {
  // the popup family's eyebrow grammar: small, uppercase, muted
  padding: 2px 36px 2px 0; // clears the close button
  color: var(--wd-ink-soft);
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.08em; // the entries' eyebrow tracking — one value across the family
}

.wd-map-popup__choose-list {
  list-style: none;
  margin: 0 -6px; // rows bleed into the card's padding so their wash reads as a row
  padding: 0;
  // Room for a whole stack (~7 rows) before it scrolls; the native
  // scrollbar stays hidden like in every other chrome list of the app —
  // a desktop scrollbar inside a 232px card eats a sixth of its width.
  max-height: min(60dvh, 400px);
  overflow-y: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.wd-map-popup__choose-row {
  display: flex;
  align-items: center;
  gap: 8px; // the detail's column geometry: names line up across the swap
  width: 100%;
  min-height: 44px; // touch target
  padding: 6px;
  background: none;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  color: var(--wd-ink);
  text-align: left;

  @media (hover: hover) {
    &:hover {
      background: var(--wd-wash);
    }
  }

  &:active,
  &:focus-visible {
    background: var(--wd-wash);
  }

  &:focus-visible {
    outline: 2px solid var(--wd-ink);
    outline-offset: -2px;
  }
}

.wd-map-popup__choose-icon {
  flex: none;
  width: 32px; // the detail's avatar box — icon centres line up too
  height: 32px;
  display: grid;
  place-items: center;
}

.wd-map-popup__swatch {
  width: 12px;
  height: 12px;
  border-radius: 50%;

  &--neutral {
    background: var(--wd-ridge);
  }
}

.wd-map-popup__choose-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.wd-map-popup__choose-name {
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 15px; // the detail popup's name size — the row IS the name
  font-weight: 600;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wd-map-popup__choose-type {
  font-family: 'Barlow', sans-serif;
  font-size: 12px;
  color: var(--wd-ink-soft);
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wd-map-popup__back {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  // a full-bleed strip under the card's top edge, closed by a hairline:
  // the navigation reads apart from the type eyebrow below it
  margin: -8px -10px 8px -10px;
  padding: 9px 10px 6px 10px;
  width: calc(100% + 20px);
  background: none;
  border: none;
  border-bottom: 1px solid var(--wd-ridge);
  cursor: pointer;
  color: var(--wd-ink-soft);
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  text-align: left;

  &::before {
    // the hit box reaches the strip's full height (≈36px)
    content: '';
    position: absolute;
    inset: 0;
  }

  @media (hover: hover) {
    &:hover {
      color: var(--wd-ink);
    }
  }

  &:focus-visible {
    color: var(--wd-ink);
    outline: 2px solid var(--wd-ink);
    outline-offset: -2px;
  }
}

// ── Footer: expand affordance ────────────────────────────────────────────
.wd-map-popup__footer {
  display: flex;
  justify-content: flex-end;
  padding-top: 4px;
  margin-top: 4px;
  border-top: 1px solid var(--wd-ridge);
}

// ── Unpositioned gate: never paint at translate(0,0) ────────────────────
// visibility:hidden suppresses painting but KEEPS layout (measurement works).
// Flips to visible the instant updateAnchor() writes a real transform.
.wd-map-popup--unpositioned {
  visibility: hidden;
}

// ── Off-screen hide/reveal (animated fade+scale) ───────────────────────
// The card stays in the DOM; the class toggles on/off as the anchor
// leaves/re-enters the viewport. Same easing as the enter/leave — the
// reveal reads as a second pop from the pin (the transform-origin).
// The BASE card transitions only these two (the position never: it is
// the `translate` property, outside the transition list).
.wd-map-popup--off-screen {
  opacity: 0;
  scale: 0.6;
  pointer-events: none;
  transition:
    opacity 0.15s ease-in,
    scale 0.15s ease-in;
}

// (Retarget animation removed with the Transition.)

// ── Enter/leave: rise from the anchor ────────────────────────────────
// The origin is the PIN — the anchor gap beyond the stem edge, at the
// stem's x — so the scale below keeps the card attached to its anchor.
.wd-map-popup[data-side='above'] {
  transform-origin: var(--wd-stem-x, 50%) calc(100% + var(--wd-anchor-gap, 12px));
}

.wd-map-popup[data-side='below'] {
  transform-origin: var(--wd-stem-x, 50%) calc(-1 * var(--wd-anchor-gap, 12px));
}

// Enter: a short rise from the pin (translate toward it → 0) with a
// fade and a 0.95→1 scale about it; leave is the reverse. Only `transform`
// carries the rise — the position lives in the `translate` property and
// never animates.
.wd-popup-enter-active {
  transition:
    opacity 0.15s ease-out,
    scale 0.2s cubic-bezier(0.22, 1.15, 0.36, 1),
    transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}

.wd-popup-leave-active {
  transition:
    opacity 0.12s ease-in,
    scale 0.14s ease-in,
    transform 0.14s ease-in;
}

.wd-popup-enter-from,
.wd-popup-leave-to {
  opacity: 0;
  scale: 0.95;
}

// Above the pin: the card starts 8px lower, toward the pin, and rises.
.wd-map-popup[data-side='above'].wd-popup-enter-from,
.wd-map-popup[data-side='above'].wd-popup-leave-to {
  transform: translateY(8px);
}

// Below the pin: it starts 8px higher and settles down toward it.
.wd-map-popup[data-side='below'].wd-popup-enter-from,
.wd-map-popup[data-side='below'].wd-popup-leave-to {
  transform: translateY(-8px);
}

@media (prefers-reduced-motion: reduce) {
  .wd-popup-enter-active,
  .wd-popup-leave-active {
    transition: opacity 0.12s ease;
  }

  .wd-popup-enter-from,
  .wd-popup-leave-to {
    scale: 1;
    transform: none;
  }
}
</style>

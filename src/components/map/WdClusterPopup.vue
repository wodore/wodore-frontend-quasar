<script setup lang="ts">
/**
 * Cluster popup — the member list for a small server-side cluster
 * (count < 6; bigger clusters zoom in instead, decided in the map
 * adapter). Members are NOT in the tiles (abandoned contract — tile
 * size); they are fetched from the spatial near endpoint around the
 * cluster anchor while a small spinner runs.
 *
 * Lives in components/map (NOT under selection/entries — entries are
 * store-free by lint boundary): clicking a member dispatches through
 * the selection store exactly like an individual symbol click, with the
 * CLUSTER's anchor as the popup location (member positions are unknown
 * client-side; the near query orders members around that anchor).
 */
import { computed, ref, watch, onScopeDispose } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSelectionStore } from '@stores/map/selection-store';
import { useOverlayStore } from '@stores/map/overlay-store';
import { targetKey, type LatLng, type MapTarget, type Presentation } from '@selection/types';
import {
  CLUSTER_LIST_MAX,
  MEMBER_LOCATION_WAIT_MS,
  clusterHeaderCount,
  clusterSkeletonRows,
  memberFlyTarget,
} from '@selection/cluster-behavior';
import { fetchClusterMembers, type NearPlace, type NearResult } from '@services/cluster-members';
import { fetchPlaceDetail } from '@composables/usePlaceDetail';
import WdGeoLink from '@components/map/WdGeoLink.vue';
import WdLayerIcon from '@components/map/WdLayerIcon.vue';
import { accommodationEntry } from '@selection/entries/accommodation';
import { amenityEntry } from '@selection/entries/amenity';

const props = defineProps<{ target: MapTarget }>();
const selection = useSelectionStore();
const overlayStore = useOverlayStore();
const { t, locale } = useI18n();

const p = computed(() => props.target.props as Record<string, unknown>);
const count = computed(() => {
  const n = Number(p.value.count);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
});
const subtree = computed(() => (typeof p.value.subtree === 'string' ? p.value.subtree : ''));
/** Served TILE zoom at click time — the near query's grid snap. */
const tileZoom = computed(() => {
  const n = Number(p.value.tileZoom);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8;
});
/** Cluster-shaping params forwarded from the overlay's tile URL (same
 *  cluster config the clicked tile was built with). */
const nearParams = computed(() => {
  const raw = p.value.nearParams;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, string>) : undefined;
});
/** The overlay family of this cluster (catalog entry: name + icon) —
 *  the popup's headline names it ("3 Restaurants"). */
const family = computed(() => {
  const slug = subtree.value;
  if (!slug) return null;
  // SAFETY: widened cast (deep StyleSpecification types trip TS2589) —
  // the overlay store's shape is { overlays: OverlaySwitchItem[] }; only
  // name/label/iconUrl are read.
  const overlays = (
    overlayStore as unknown as {
      overlays: Array<{ name: string; catalogSlug?: string; label: string; iconUrl?: string }>;
    }
  ).overlays;
  return overlays.find(o => o.name === slug || o.catalogSlug === slug) ?? null;
});
const clusterColor = computed(() => {
  const raw = p.value.color ?? p.value.parent_color;
  return typeof raw === 'string' && raw ? raw : null;
});

// ── Headline: "[icon] 3 Restaurants" ────────────────────────────────
/** What the headline counts: the members the endpoint returned (on a
 *  mismatch with the tile count the endpoint is the truth — a header of 9
 *  over a list of 2 was the owner's report); the tile count only while
 *  the list is not known yet. */
const headerCount = computed(() =>
  clusterHeaderCount(count.value, members.value ? members.value.length : null)
);
/** One place has no plural family label ("1 Restaurants") — the generic
 *  singular stands in, as it does when the catalog has no entry. */
const headline = computed(() => {
  const n = headerCount.value;
  const label = family.value?.label;
  return label && n > 1
    ? t('place.cluster.family', { n, family: label })
    : t('place.cluster.count', { n }, n);
});

// ── Member fetch (skeleton rows while in flight; retry on failure) ──
const members = ref<NearPlace[] | null>(null);
const loading = ref(false);
const error = ref(false);
/** Rows the loading card reserves — the tile count, as skeleton rows of
 *  the real rows' geometry: the card is its final height from the first
 *  frame and does not grow when the list lands (owner 2026-12-24). */
const skeletonRows = computed(() =>
  loading.value ? Array.from({ length: clusterSkeletonRows(count.value) }, (_, i) => i) : []
);
/** A picked member is being resolved (position lookup) — one pick at a time. */
const opening = ref(false);
let controller: AbortController | null = null;

function loadMembers(): void {
  if (controller) controller.abort();
  members.value = null;
  error.value = false;
  const anchor = props.target.location;
  if (!anchor || count.value === 0 || count.value >= CLUSTER_LIST_MAX) return;
  controller = new AbortController();
  loading.value = true;
  fetchClusterMembers({
    subtree: subtree.value,
    lat: anchor.lat,
    lon: anchor.lon,
    tileZoom: tileZoom.value,
    count: count.value,
    categoryIdentifier:
      typeof props.target.props.category_identifier === 'string'
        ? props.target.props.category_identifier
        : undefined,
    cellX: typeof props.target.props.cell_x === 'number' ? props.target.props.cell_x : undefined,
    cellY: typeof props.target.props.cell_y === 'number' ? props.target.props.cell_y : undefined,
    nearParams: nearParams.value,
    signal: controller.signal,
  })
    .then((result: NearResult) => {
      members.value = result.places;
    })
    .catch(() => {
      error.value = true;
    })
    .finally(() => {
      loading.value = false;
    });
}

// Retarget / locale switch: refetch (member names localize server-side).
watch([() => props.target.key, locale], loadMembers, { immediate: true });

onScopeDispose(() => controller?.abort());

/** `promise`, or null when it has not answered within `ms` (the
 *  promise keeps running — a deduped detail request is never aborted). */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T | null>(resolve => {
    timer = setTimeout(() => resolve(null), ms);
    promise.then(
      value => resolve(value),
      () => resolve(null)
    );
  }).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** A member's exact position from its place detail (the entry the popup
 *  opens with) — through the dedup map, so the popup's own detail
 *  request joins this one (never a second request). Null when the detail
 *  fails or names no position. */
function memberLocation(member: NearPlace, entry: Presentation): Promise<LatLng | null> {
  return fetchPlaceDetail(entry, member.slug, locale.value).then(
    detail => (detail as { location?: LatLng | null }).location ?? null,
    () => null
  );
}

/** The target a member opens with: same source family and owning entry
 *  as the cluster's overlay, seeded with the member identity the near
 *  query provided, at `location`. The ring + selected-icon twin are
 *  feature-state writes on the overlay's tile source (ids are slugs —
 *  promoteId): the member is plated as soon as its tile renders it. */
function memberTarget(member: NearPlace, location: LatLng): MapTarget {
  const tileSource = p.value.tileSource;
  const tileSourceLayer = p.value.tileSourceLayer;
  return {
    key: targetKey({ source: 'geoplace', id: member.slug }),
    source: 'geoplace',
    id: member.slug,
    location,
    props: {
      slug: member.slug,
      name: member.name,
      color: member.color ?? clusterColor.value,
      category_identifier: member.identifier,
      elevation: member.elevation ?? undefined,
    },
    featureRef:
      typeof tileSource === 'string'
        ? {
            engine: 'maplibre',
            handle: {
              source: tileSource,
              sourceLayer: typeof tileSourceLayer === 'string' ? tileSourceLayer : undefined,
              id: member.slug,
            },
          }
        : undefined,
    layerId: `wd-${subtree.value}`,
  };
}

/** Open a member exactly like an individual symbol click and ask the map
 *  to reveal it: ONE camera decision (the store's reveal intent), flying
 *  to the member's own position at the zoom where its overlay renders
 *  it — at once when the near row carries the position, else the moment
 *  the detail names it (the popup opens meanwhile, showing its loading
 *  state; after `MEMBER_LOCATION_WAIT_MS` the cluster anchor stands in
 *  and the popup re-anchors in place when the position lands later). */
async function openMember(member: NearPlace): Promise<void> {
  if (opening.value) return;
  opening.value = true;
  try {
    const entry = subtree.value === 'accommodations' ? accommodationEntry : amenityEntry;
    const layerId = `wd-${subtree.value}`;
    const anchor = props.target.location;
    if (!anchor) return;
    const fly = memberFlyTarget(member, anchor);
    if (fly.exact) {
      await selection.open(memberTarget(member, fly.location), {
        via: 'map',
        entry,
        reveal: { layerId },
      });
      return;
    }
    await selection.open(memberTarget(member, fly.location), { via: 'map', entry });
    const detail = memberLocation(member, entry);
    const exact = await within(detail, MEMBER_LOCATION_WAIT_MS);
    selection.revealPopup(member.slug, exact ?? fly.location, layerId);
    if (!exact) {
      // late position: the popup follows it in place (no second camera move)
      void detail.then(location => {
        if (location) selection.retargetPopupLocation(member.slug, location);
      });
    }
  } finally {
    opening.value = false;
  }
}
</script>

<template>
  <div class="wd-cl-popup">
    <!-- Loading: headline (the tile count) over the rows the list will
         fill — skeleton rows of the real geometry, so the card is its
         final height from the first frame -->
    <template v-if="loading">
      <div class="wd-cl-popup__hint wd-cl-popup__title">
        <WdLayerIcon v-if="family" :url="family.iconUrl" :size="16" />
        <q-spinner-dots data-testid="cluster-members-loading" size="16px" color="primary" />
        <span>{{ headline }}</span>
      </div>
      <div
        class="wd-cl-popup__list wd-cl-popup__list--skeleton"
        data-testid="cluster-members-skeleton"
        :data-rows="skeletonRows.length"
        aria-hidden="true"
      >
        <div
          v-for="i in skeletonRows"
          :key="i"
          class="wd-cl-popup__item wd-cl-popup__item--skeleton"
        >
          <q-skeleton type="circle" width="9px" height="9px" />
          <q-skeleton type="text" class="wd-cl-popup__skeleton-name" />
        </div>
      </div>
    </template>

    <!-- Load error: calm retry -->
    <div v-else-if="error" class="row items-center no-wrap q-gutter-x-sm">
      <span class="wd-cl-popup__hint">{{ t('place.cluster.error') }}</span>
      <q-btn dense no-caps size="sm" :label="t('place.cluster.retry')" @click="loadMembers" />
    </div>

    <!-- Member list: color-marked name rows, clickable -->
    <template v-else-if="members && members.length > 0">
      <div class="wd-cl-popup__hint wd-cl-popup__title" data-testid="cluster-headline">
        <WdLayerIcon v-if="family" :url="family.iconUrl" :size="16" />
        <span>{{ headline }}</span>
      </div>
      <div class="wd-cl-popup__list" role="listbox" :aria-label="t('place.cluster.members')">
        <button
          v-for="member in members"
          :key="member.slug"
          type="button"
          role="option"
          class="wd-cl-popup__item"
          :disabled="opening"
          @click="openMember(member)"
        >
          <span
            class="wd-cl-popup__dot"
            :style="{ backgroundColor: member.color ?? clusterColor ?? 'var(--wd-ink-soft)' }"
          />
          <span class="wd-cl-popup__name">{{ member.name }}</span>
          <span v-if="member.elevation" class="wd-cl-popup__elev"> {{ member.elevation }} m </span>
        </button>
      </div>
    </template>

    <!-- The endpoint answered with no members: never a count over an
         empty list -->
    <div v-else-if="members" class="wd-cl-popup__hint" data-testid="cluster-empty">
      {{ t('place.cluster.none') }}
    </div>

    <!-- No list to show (not fetched): the tile count -->
    <div v-else class="wd-cl-popup__hint">{{ headline }}</div>

    <!-- Geo link: absolute bottom-right, no flow space (the cluster
         anchor) -->
    <WdGeoLink
      v-if="target.location"
      class="wd-cl-popup__geo"
      :lat="target.location.lat"
      :lon="target.location.lon"
    />
  </div>
</template>

<style lang="scss" scoped>
.wd-cl-popup {
  font-size: 13px;
  line-height: 1.35;
  padding-top: 2px;
  min-width: 0;
}

.wd-cl-popup__hint {
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--wd-ink-soft);
}

.wd-cl-popup__title {
  display: flex;
  align-items: center;
  gap: 6px;
  // the loading headline's spinner keeps the height of a loaded one
  min-height: 16px;
}

.wd-cl-popup__list {
  margin-top: 4px;
  max-height: 168px; // ~4 rows — larger sets scroll inside the card
  overflow-y: auto;
  overscroll-behavior: contain;
}

.wd-cl-popup__item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 4px 6px;
  background: none;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  color: var(--wd-ink);
  font-family: 'Barlow', sans-serif;
  font-size: 13px;
  text-align: left;

  &:hover,
  &:focus-visible {
    background: var(--wd-wash);
  }

  &:disabled {
    cursor: default;
  }

  // a reserved row: same box as a real one, nothing to click
  &--skeleton {
    cursor: default;
    pointer-events: none;
  }
}

// the name bar of a skeleton row: exactly the text's line box (13px ×
// 1.35) — the row is the real row's height, so the card never grows
.wd-cl-popup__skeleton-name {
  flex: 1;
  min-width: 0;
  height: calc(13px * 1.35);
}

.wd-cl-popup__dot {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1px solid rgba(var(--wd-ink-rgb, 30 30 30), 0.25);
}

.wd-cl-popup__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wd-cl-popup__elev {
  flex: none;
  font-size: 11px;
  color: var(--wd-ink-soft);
}

// ── Geo link: absolute bottom-right, zero flow space ───────────────
.wd-cl-popup {
  position: relative;
}

.wd-cl-popup__geo {
  position: absolute;
  right: 0;
  bottom: 0;
}
</style>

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
import { targetKey, type MapTarget } from '@selection/types';
import { CLUSTER_LIST_MAX, clusterHeaderCount } from '@selection/cluster-behavior';
import { fetchClusterMembers, type NearPlace, type NearResult } from '@services/cluster-members';
import WdGeoLink from '@components/map/WdGeoLink.vue';
import WdLayerIcon from '@components/map/WdLayerIcon.vue';
import { accommodationEntry } from '@selection/entries/accommodation';
import { amenityEntry } from '@selection/entries/amenity';
import { fetchAmenityDetail } from '@selection/entries/amenity/fetch';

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

// ── Member fetch (spinner while in flight; retry on failure) ────────
const members = ref<NearPlace[] | null>(null);
const loading = ref(false);
const error = ref(false);
/** A picked member is being resolved (position lookup) — one pick at a time. */
const opening = ref(false);
/** Longest the member pick waits for the exact position. */
const MEMBER_LOCATION_TIMEOUT_MS = 1200;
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

/** A member's exact position comes from its place detail (the near rows
 *  carry none); a slow or failed lookup falls back to the cluster anchor
 *  (the member lies in its grid cell). Never blocks the open for long. */
async function memberLocation(member: NearPlace): Promise<MapTarget['location']> {
  const anchor = props.target.location;
  try {
    const detail = await Promise.race([
      fetchAmenityDetail({ id: member.slug, lang: locale.value }),
      new Promise<null>(resolve => setTimeout(resolve, MEMBER_LOCATION_TIMEOUT_MS, null)),
    ]);
    return detail?.location ?? anchor;
  } catch {
    return anchor;
  }
}

/** Open a member exactly like an individual symbol click — same source
 *  family and owning entry as the cluster's overlay, seeded with the
 *  member identity the near query provided — and ask the map to reveal
 *  it: ONE camera decision (the store's reveal intent), flying to the
 *  member's own position at the zoom where its overlay renders it. */
async function openMember(member: NearPlace): Promise<void> {
  if (opening.value) return;
  opening.value = true;
  try {
    const entry = subtree.value === 'accommodations' ? accommodationEntry : amenityEntry;
    const location = await memberLocation(member);
    const tileSource = p.value.tileSource;
    const tileSourceLayer = p.value.tileSourceLayer;
    const layerId = `wd-${subtree.value}`;
    await selection.open(
      {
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
        // The ring + selected-icon twin are feature-state writes on the
        // overlay's tile source (ids are slugs — promoteId): the member
        // is plated as soon as its tile renders it.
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
        layerId,
      },
      { via: 'map', entry, reveal: { layerId } }
    );
  } finally {
    opening.value = false;
  }
}
</script>

<template>
  <div class="wd-cl-popup">
    <!-- Loading: tiny spinner + count line -->
    <div v-if="loading" class="row items-center no-wrap q-gutter-x-sm">
      <q-spinner-dots data-testid="cluster-members-loading" size="20px" color="primary" />
      <span class="wd-cl-popup__hint">{{ headline }}</span>
    </div>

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

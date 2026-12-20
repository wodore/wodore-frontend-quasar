<script setup lang="ts">
/**
 * geoplace-default popup — the fail-open content for ANY geoplace target
 * that matches nothing more specific (unknown domains/kinds render
 * generically from payload fields; new backend kinds work
 * automatically). Props-ONLY: no fetch on the open path; the localized
 * name is picked at RENDER time so a mid-session language switch
 * re-renders the open popup (place-popup spec).
 *
 * Grammar (owner 2026-12-19, Opus polish review): the popup family's —
 *
 *   [ICON]  KIND · 1234 m
 *           NAME
 *           description (one clamped line)
 *
 * — the icon at left, the kind as the eyebrow, the place name as the
 * title (the entry owns it: `popupOwnsTitle`), a geo link bottom-right.
 * No name → the kind stands in as the title and the eyebrow drops (the
 * amenity popup's rule; never the same string twice).
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { MapTarget } from '@selection/types';
import WdCategoryIcon from '@components/categories/WdCategoryIcon.vue';
import WdGeoLink from '@components/map/WdGeoLink.vue';

const props = defineProps<{ target: MapTarget }>();
const { locale } = useI18n();

const p = computed(() => props.target.props as Record<string, unknown>);
const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** The payload's kind block (search rows / detail share this shape). */
const kind = computed(
  () =>
    (p.value.kind ?? undefined) as
      | { identifier?: string; name?: string; color?: string; symbol?: { color?: string } }
      | undefined
);

/** Kind symbol chain (same as the search rows): wire symbol → category
 *  icon by identifier → a small tier badge as the last resort. */
const kindSymbolUrl = computed(() => kind.value?.symbol?.color ?? null);
const kindIdentifier = computed(
  () => kind.value?.identifier ?? str(p.value.category_identifier) ?? ''
);
const kindName = computed(() => str(kind.value?.name) ?? null);
/** 'terrain.ridge' → 'Ridge' when the payload has no localized kind name. */
const kindSlugLabel = computed(() => {
  const slug = kindIdentifier.value.split('.').slice(1).join('.') || kindIdentifier.value;
  return slug ? slug.charAt(0).toUpperCase() + slug.slice(1).replace(/_/g, ' ') : null;
});
const eyebrow = computed(() => kindName.value ?? kindSlugLabel.value);

const name = computed(() => str(p.value[`name_${locale.value}`]) ?? str(p.value.name) ?? null);
/** Title: the name; without one the kind stands in (and the eyebrow drops). */
const title = computed(() => name.value ?? eyebrow.value ?? props.target.id);
const showEyebrow = computed(() => Boolean(eyebrow.value) && title.value !== eyebrow.value);

const elevation = computed(() =>
  typeof p.value.elevation === 'number' ? p.value.elevation : null
);
/** Short description snippet — one line, clamp to keep the card tight. */
const description = computed(() => {
  const raw = p.value.description;
  if (typeof raw !== 'string' || !raw) return null;
  return raw.length > 90 ? `${raw.slice(0, 90).trimEnd()}…` : raw;
});

const anchor = computed(() => props.target.location);
/** Domain tier fallback badge (no kind at all): the identifier's parent. */
const tierLabel = computed(() => kindIdentifier.value.split('.')[0] || null);
</script>

<template>
  <div class="wd-gp-popup">
    <div class="wd-gp-popup__head">
      <div class="wd-gp-popup__avatar">
        <WdCategoryIcon
          v-if="kindIdentifier || kindSymbolUrl"
          :identifier="kindIdentifier || 'amenity.place'"
          :href="kindSymbolUrl"
          variant="color"
          :size="32"
        />
        <span v-else-if="tierLabel" class="wd-gp-popup__tier">{{ tierLabel }}</span>
      </div>
      <div class="wd-gp-popup__col">
        <div v-if="showEyebrow || elevation !== null" class="wd-gp-popup__overline">
          <span v-if="showEyebrow">{{ eyebrow }}</span>
          <span v-if="showEyebrow && elevation !== null"> · </span>
          <span v-if="elevation !== null">{{ elevation }} m</span>
        </div>
        <div class="wd-gp-popup__name">{{ title }}</div>
      </div>
    </div>
    <p v-if="description" class="wd-gp-popup__desc">{{ description }}</p>
    <!-- Geo link: absolute bottom-right, no flow space -->
    <WdGeoLink v-if="anchor" class="wd-gp-popup__geo" :lat="anchor.lat" :lon="anchor.lon" />
  </div>
</template>

<style lang="scss" scoped>
.wd-gp-popup {
  position: relative; // anchors the absolute geo link
  font-size: 13px;
  line-height: 1.35;
  padding: 2px 0 2px;
  min-width: 0;
}

.wd-gp-popup__head {
  display: flex;
  gap: 8px;
  align-items: flex-start;
}

.wd-gp-popup__avatar {
  flex: none;
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
}

.wd-gp-popup__col {
  flex: 1;
  min-width: 0;
  padding-right: 32px; // clears the shell's close button (the shell widens it)
}

.wd-gp-popup__overline {
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--wd-ink-soft);
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wd-gp-popup__name {
  font-family: 'Barlow Semi Condensed', 'Barlow', sans-serif;
  font-size: 15px;
  font-weight: 600;
  color: var(--wd-ink);
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wd-gp-popup__desc {
  margin: 4px 0 0;
  color: var(--wd-ink);
  font-size: 12px;
  line-height: 1.35;
}

.wd-gp-popup__tier {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  height: 32px;
  padding: 0 6px;
  border-radius: 8px;
  background: var(--wd-wash);
  color: var(--wd-ink-soft);
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

// ── Geo link: absolute bottom-right, zero flow space ────────────────
.wd-gp-popup__geo {
  position: absolute;
  right: 0;
  bottom: 0;
}
</style>

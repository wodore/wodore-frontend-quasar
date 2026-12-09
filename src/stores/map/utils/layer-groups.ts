/**
 * Overlay layer groups — data model, defaults, merge logic.
 * See openspec/changes/overlay-layer-groups/ for the full spec.
 */
import type { OverlaySwitchItem } from './interfaces';

// ─── Types ────────────────────────────────────────────────────────────────

export interface LayerGroup {
  id: string;
  slug: string;
  name: string; // i18n key for predefined, literal for custom
  /** Backend icon reference "pack/slug[@style]" — see services/icons */
  icon: string;
  layerSlugs: string[];
  activeLayerSlugs: string[];
  hidden: boolean;
  removed: boolean;
  locked: boolean;
  sortOrder: number;
}

export interface OverlayGroupSettings {
  groups: LayerGroup[];
  activeGroupId: string | null;
  ungroupedActiveSlugs: string[];
  dismissedGroupSlugs: string[];
}

// ─── Overlay slugs (derived from the factory names) ──────────────────────

const SLUGS = {
  huts: 'huts',
  transport: 'transport-stops',
  hiking: 'hiking',
  hikingRoutes: 'hiking-routes',
  // Catalog slug of the Swiss raster hiking overlay (the factory era
  // called it 'hiking-swiss' — RENAMED_SLUGS migrates that once).
  hikingSwiss: 'ch.swisstopo.swisstlm3d-wanderwege',
  mtb: 'mtb',
  cycling: 'cycling',
  slopeAngle: 'ch.swisstopo.hangneigung-ueber_30',
  skiTours: 'ch.swisstopo-karto.skitouren',
  snowshoes: 'ch.swisstopo.schneeschuhwandern',
  skiSlopes: 'slopes',
  nature: 'wildruhe_und_jagdbann',
  sheepdogs: 'ch.bafu.alpweiden-herdenschutzhunde',
  // POI overlays (backend catalog slugs, map_seed) — the amenity
  // overlay family served from the geoplaces tiles + near endpoint
  accommodations: 'accommodations',
  restaurant: 'restaurant',
  healthAndEmergency: 'health_and_emergency',
  outdoorServices: 'outdoor_services',
  groceries: 'groceries',
  shopping: 'shopping',
  tourism: 'tourism',
  services: 'services',
  finance: 'finance',
  utilities: 'utilities',
  automotive: 'automotive',
} as const;

/** App-level group restructures (group slug → members to ensure /
 * remove), applied to PERSISTED groups in mergeGroups so existing users
 * follow the new arrangement: the hiking group rides the Waymarked
 * Trails raster as its layer; the vector overlay and the Swiss raster
 * live outside the group ("All layers"). Unconditional until
 * superseded by a later entry — user-added members of OTHER groups and
 * custom groups are untouched. */
const GROUP_MEMBERSHIP_MIGRATIONS: Record<string, { add?: string[]; remove?: string[] }> = {
  hiking: { add: [SLUGS.hikingRoutes], remove: [SLUGS.hiking] },
};

/** Slug renames — the factory-era app slug 'hiking-swiss' maps ONCE to
 *  the catalog slug (the backend owns identities; pre-catalog persisted
 *  group settings and overlay state keep resolving after the switch).
 *  Older persisted 'ch.swisstopo.swisstlm3d-wanderwege' records are
 *  already catalog slugs — no migration needed. */
export const RENAMED_SLUGS: Record<string, string> = {
  'hiking-swiss': SLUGS.hikingSwiss,
};

function renameSlug(slug: string): string {
  return RENAMED_SLUGS[slug] ?? slug;
}

// ─── Default groups ───────────────────────────────────────────────────────

function uid(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export function createDefaultGroups(): LayerGroup[] {
  const groups: Array<Omit<LayerGroup, 'id'>> = [
    {
      slug: 'hiking',
      name: 'overlays.groups.hiking.name',
      // Backend icon library (Fluent Emoji) — openspec: icon-library
      icon: 'fluent-emoji/hiking-boot',
      layerSlugs: [SLUGS.huts, SLUGS.hikingRoutes, SLUGS.nature, SLUGS.transport],
      activeLayerSlugs: [SLUGS.huts],
      hidden: false,
      removed: false,
      locked: true,
      sortOrder: 0,
    },
    {
      slug: 'cycling',
      name: 'overlays.groups.cycling.name',
      icon: 'fluent-emoji/bicycle',
      // Huts first — every default group leads with the hut layer
      layerSlugs: [SLUGS.huts, SLUGS.mtb, SLUGS.cycling, SLUGS.transport],
      activeLayerSlugs: [SLUGS.huts],
      hidden: false,
      removed: false,
      locked: true,
      sortOrder: 1,
    },
    {
      slug: 'snowsport',
      name: 'overlays.groups.snowsport.name',
      icon: 'fluent-emoji/snowflake',
      layerSlugs: [
        SLUGS.huts,
        SLUGS.skiTours,
        SLUGS.snowshoes,
        SLUGS.skiSlopes,
        SLUGS.slopeAngle,
        SLUGS.transport,
      ],
      activeLayerSlugs: [SLUGS.huts],
      hidden: false,
      removed: false,
      locked: true,
      sortOrder: 2,
    },
    {
      slug: 'pois',
      name: 'overlays.groups.pois.name',
      // Color look like every other group (owner decision 2026-12-07 —
      // the retired mono default is migrated below)
      icon: 'fluent-emoji/pushpin',
      layerSlugs: [
        SLUGS.accommodations,
        SLUGS.restaurant,
        SLUGS.healthAndEmergency,
        SLUGS.outdoorServices,
        SLUGS.groceries,
        SLUGS.shopping,
        SLUGS.tourism,
        SLUGS.services,
        SLUGS.finance,
        SLUGS.utilities,
        SLUGS.automotive,
      ],
      activeLayerSlugs: [SLUGS.accommodations],
      hidden: false,
      removed: false,
      locked: true,
      sortOrder: 3,
    },
  ];
  return groups.map(g => ({ ...g, id: uid() }));
}

/** Whether a group slug belongs to the predefined (resettable) groups */
export function isDefaultGroupSlug(slug: string): boolean {
  return createDefaultGroups().some(g => g.slug === slug);
}

/** Reset a user group to its predefined definition (layers, name, icon,
 *  un-hide). Defaults are recomputed on every call — app updates that
 *  change the predefined groups flow into resets automatically. */
export function resetGroupToDefault(group: LayerGroup): boolean {
  const def = createDefaultGroups().find(g => g.slug === group.slug);
  if (!def) return false;
  group.layerSlugs = [...def.layerSlugs];
  group.activeLayerSlugs = [...def.activeLayerSlugs];
  group.name = def.name;
  group.icon = def.icon;
  group.hidden = false;
  return true;
}

/** Retired DEFAULT icons of predefined groups. A stored group still
 *  carrying the old default of its definition never had its icon picked —
 *  it follows the new default (the POI group went from mono to color, owner
 *  decision 2026-12-07). A picked icon is a different ref and stays. */
const RETIRED_DEFAULT_GROUP_ICONS: Record<string, readonly string[]> = {
  pois: ['fluent-emoji/pushpin@mono'],
};

export function defaultOverlayGroupSettings(): OverlayGroupSettings {
  const groups = createDefaultGroups();
  return {
    groups,
    activeGroupId: groups[0]?.id ?? null,
    ungroupedActiveSlugs: [],
    dismissedGroupSlugs: [],
  };
}

// ─── Merge: assign layers to groups when the layer list changes ───────────

/**
 * Merge new/predefined layers into the user's groups.
 * - Layers already in a group stay there.
 * - New layers with a defaultGroup hint are auto-added.
 * - Removed groups never receive new layers.
 */
export function mergeGroups(
  settings: OverlayGroupSettings,
  allLayerSlugs: string[]
): OverlayGroupSettings {
  // Rewrite renamed slugs first — groups keep their layers across the
  // rename (otherwise the renamed overlay drops out of every group).
  settings.groups.forEach(g => {
    g.layerSlugs = g.layerSlugs.map(renameSlug);
    g.activeLayerSlugs = g.activeLayerSlugs.map(renameSlug);
  });
  settings.ungroupedActiveSlugs = settings.ungroupedActiveSlugs.map(renameSlug);

  // App-level group restructures: ensure/remove members of predefined
  // groups (removed members also leave the saved active view — a layer
  // outside its group must not stay activated through stale group state).
  settings.groups.forEach(g => {
    const mig = GROUP_MEMBERSHIP_MIGRATIONS[g.slug];
    if (!mig || g.removed) return;
    g.layerSlugs = g.layerSlugs.filter(s => !(mig.remove ?? []).includes(s));
    for (const slug of mig.add ?? []) {
      if (!g.layerSlugs.includes(slug)) g.layerSlugs.push(slug);
    }
    g.activeLayerSlugs = g.activeLayerSlugs.filter(s => !(mig.remove ?? []).includes(s));
  });

  // Retired default icons follow the current default of their predefined
  // group (see RETIRED_DEFAULT_GROUP_ICONS) — the stored ref IS the old
  // default, so nothing was picked.
  const defaults = createDefaultGroups();
  settings.groups.forEach(g => {
    const retired = RETIRED_DEFAULT_GROUP_ICONS[g.slug];
    if (!retired || g.removed || !retired.includes(g.icon)) return;
    const def = defaults.find(d => d.slug === g.slug);
    if (def) g.icon = def.icon;
  });

  const groups = settings.groups.map(g => ({ ...g, layerSlugs: [...g.layerSlugs] }));

  // Add new predefined groups (from app updates) that the user doesn't have
  // and hasn't dismissed or removed
  const existingSlugs = new Set(groups.map(g => g.slug));
  for (const def of defaults) {
    if (!existingSlugs.has(def.slug) && !settings.dismissedGroupSlugs.includes(def.slug)) {
      // Check if a removed group with this slug exists — don't re-add
      const wasRemoved = groups.some(g => g.slug === def.slug && g.removed);
      if (!wasRemoved) {
        groups.push({ ...def, id: uid() });
      }
    }
  }

  // Auto-add layers with defaultGroup hints (from layer metadata)
  for (const layerSlug of allLayerSlugs) {
    for (const group of groups) {
      if (group.removed) continue;
      if (group.layerSlugs.includes(layerSlug)) continue;
      // Future: check layer.defaultGroup === group.slug → auto-add
    }
  }

  // Remove slugs from groups if the layer no longer exists
  // (keep the slug in case it comes back from the backend)
  // — we don't remove, we just let the UI handle missing layers

  return { ...settings, groups };
}

// ─── Group helpers ────────────────────────────────────────────────────────

/** Get the active group (or null if none selected) */
export function getActiveGroup(settings: OverlayGroupSettings): LayerGroup | null {
  // Hidden groups stay ACTIVE in edit mode (they must remain editable);
  // selectability is decided by getVisibleGroups, not here.
  return settings.groups.find(g => g.id === settings.activeGroupId && !g.removed) ?? null;
}

/** Get visible groups for the mini selector cycle (not hidden, not removed) */
export function getVisibleGroups(
  settings: OverlayGroupSettings,
  includeHidden = false
): LayerGroup[] {
  return settings.groups
    .filter(g => !g.removed && (includeHidden || !g.hidden))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Cycle to the next visible group */
export function cycleGroup(
  settings: OverlayGroupSettings,
  includeHidden = false
): { group: LayerGroup; settings: OverlayGroupSettings } {
  const visible = getVisibleGroups(settings, includeHidden);
  if (visible.length === 0) return { group: null!, settings };

  const currentIdx = visible.findIndex(g => g.id === settings.activeGroupId);
  const next = visible[(currentIdx + 1) % visible.length];

  // Save the current group's active layers, restore the next group's
  const groups = settings.groups.map(g => {
    if (g.id === settings.activeGroupId) {
      // Save: capture the current active state from ungroupedActiveSlugs + group activeLayerSlugs
      return g; // activeLayerSlugs already up-to-date via toggleGroupLayer
    }
    return g;
  });

  return {
    group: next,
    settings: { ...settings, groups, activeGroupId: next.id },
  };
}

/** Get layers for a group (filtered to existing overlays) */
export function getGroupLayers(
  group: LayerGroup,
  overlays: OverlaySwitchItem[]
): OverlaySwitchItem[] {
  return group.layerSlugs
    .map(slug => overlays.find(o => o.name === slug))
    .filter((o): o is OverlaySwitchItem => !!o && o.show === true);
}

/** Get layers NOT in the active group (for the "All layers" section) */
export function getOtherLayers(
  activeGroup: LayerGroup | null,
  overlays: OverlaySwitchItem[]
): OverlaySwitchItem[] {
  const activeSlugs = new Set(activeGroup?.layerSlugs ?? []);
  const others = overlays.filter(o => o.show && !activeSlugs.has(o.name));

  // Promote active layers from other groups to the top
  const active = others.filter(o => o.active);
  const inactive = others.filter(o => !o.active);
  return [...active, ...inactive];
}

/** Translate a group name (i18n key or literal) */
export function groupDisplayName(name: string, t: (key: string) => string): string {
  if (name.startsWith('overlays.')) {
    return t(name);
  }
  return name;
}

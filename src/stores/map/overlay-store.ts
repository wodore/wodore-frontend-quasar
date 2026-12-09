import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';
import { OverlaySwitchItem } from '@stores/map/utils/interfaces';
import {
  getActiveGroup,
  getVisibleGroups,
  getGroupLayers,
  getOtherLayers,
  cycleGroup as cycleGroupUtil,
  groupDisplayName,
  defaultOverlayGroupSettings,
  mergeGroups,
  RENAMED_SLUGS,
  type LayerGroup,
  type OverlayGroupSettings,
} from '@stores/map/utils/layer-groups';
import { useUserSettingsStore } from '@stores/user-settings-store';
//import { useMap } from '@indoorequal/vue-maplibre-gl';
//import type { Emitter } from 'mitt';
import { storageGet, storageSet, storageHas } from '@services/storage';

/**
 * Carry the runtime-populated, category-driven config parts across a
 * catalog swap. The catalog compiles category-driven filters and legend
 * sections with EMPTY options/items — overlay-config-store fills them from
 * the category API after the epoch-driven swap signal. A menu-only swap
 * (an unchanged revalidation — every warm boot's background refresh)
 * replaces the items WITHOUT lifting that signal, so the freshly compiled,
 * still-empty config silently wiped the populated options and legend
 * items: filters and legends stayed blank for the rest of the session
 * (owner report, lane 2026-12-07). Unchanged content ⇒ same categories ⇒
 * the live values are the right ones; a changed catalog lifts the epoch
 * and re-populates on its own. Incoming values that are already populated
 * are left untouched.
 */
function carryOverPopulatedConfig(
  previous: OverlaySwitchItem | undefined,
  next: OverlaySwitchItem
): void {
  const from = previous?.config;
  const to = next.config;
  if (!from || !to) return;
  for (const filter of to.filters ?? []) {
    if (!filter.category || (filter.options?.length ?? 0) > 0) continue;
    const populated = from.filters?.find(f => f.id === filter.id && (f.options?.length ?? 0) > 0);
    // By value: the outgoing item (and anything still holding it) must
    // never share option/legend objects with the swapped-in item.
    if (populated?.options) filter.options = populated.options.map(option => ({ ...option }));
  }
  for (const section of to.legend?.sections ?? []) {
    if (!section.category || section.items.length > 0) continue;
    const populated = from.legend?.sections?.find(
      s => s.title === section.title && s.items.length > 0
    );
    if (!populated) continue;
    section.items = populated.items.map(item => {
      const copy = { ...item };
      if (item.metadata) copy.metadata = { ...item.metadata };
      return copy;
    });
  }
}

export const useOverlayStore = defineStore('overlay', () => {
  function toggleOverlay(s: OverlaySwitchItem): boolean {
    s.active = s.active ? false : true;
    storageSet('overlays', overlays);
    // Per-group VIEW state: every toggle — member OR promoted row — records
    // into the ACTIVE group's activeLayerSlugs (= the layers active in this
    // group's view). Other groups keep their own view untouched, so a
    // promoted layer toggled here survives the round trip back.
    const active = groupSettings.groups.find(
      g => g.id === groupSettings.activeGroupId && !g.removed
    );
    if (active) {
      const has = active.activeLayerSlugs.includes(s.name);
      if (s.active && !has) active.activeLayerSlugs.push(s.name);
      else if (!s.active && has) {
        active.activeLayerSlugs = active.activeLayerSlugs.filter(x => x !== s.name);
      }
      syncGroupSettings();
    }
    return s.active;
  }
  // Overlays boot EMPTY — the backend map catalog is the single source
  // (map-catalog-store loads it from the persisted cache or the network;
  // an explicit loading state covers the cold first run). There are no
  // bundled factory definitions anymore (design.md D1).
  const overlays = reactive<Array<OverlaySwitchItem>>([]);

  // ── Catalog swap epoch ────────────────────────────────────────────────────
  // Bumped when the overlay items' MAP CONTENT changed — renderers watch
  // it to drop stale factory layers/sources and re-add the catalog ones
  // (WdOverlayControl), or to recompose the native style
  // (WdNativeMapView). Parameter-only changes bump `parametersEpoch`
  // instead (paint re-resolution, no re-add). Menu-only updates (metadata
  // placeholders, INACTIVE style arrivals) pass `bumpEpoch: false` — see
  // applyCatalogOverlays and the catalog compile's emit batching
  // (perf/map-boot: the epoch used to bump per bundle, re-adding every
  // active overlay's map layers once per catalog row).
  const overlaysEpoch = ref(0);
  const parametersEpoch = ref(0);

  /** Lifted on EVERY catalog application — including the menu-only swaps
   *  that leave the epoch alone (unchanged revalidations: every warm
   *  boot's background refresh, tab-focus revalidations). The swapped-in
   *  items are freshly compiled with empty category-driven options;
   *  overlay-config-store keys its debounced category re-population on
   *  this signal (its cache makes the re-run a cheap remap). */
  const overlaysRevision = ref(0);

  /** Bump the catalog-swap epoch WITHOUT replacing items — the
   *  idle-gated apply after a tab-focus style revalidation (the items
   *  were already spliced in menu-only; renderers re-add the possibly
   *  replaced styles on the bump — map-catalog-store). */
  function bumpCatalogEpoch(): void {
    overlaysEpoch.value += 1;
  }

  /**
   * Replace the overlay list with catalog-compiled items (map-catalog-store
   * owns loading + persistence). On the FIRST application (empty list) the
   * persisted active/show state (localStorage 'overlays', legacy slugs
   * migrated through RENAMED_SLUGS) applies; later swaps preserve the
   * CURRENT live state. Group settings re-merge so new slugs join groups.
   *
   * `bumpEpoch` (default true) lifts the catalog-swap epoch so renderers
   * re-add the (possibly replaced) overlay layers. The catalog compile
   * passes false for menu-only updates and bumps only when an ACTIVE
   * overlay's compiled style actually arrived.
   */
  function applyCatalogOverlays(
    catalogItems: OverlaySwitchItem[],
    opts?: { bumpEpoch?: boolean }
  ): void {
    // SAFETY: overlays is the reactive OverlaySwitchItem[] above; the
    // widened cast breaks the maplibre-style TS2589 recursion (same
    // pattern as activeGroupLayers) — items are OverlaySwitchItem.
    const live = overlays as unknown as OverlaySwitchItem[];
    const state = new Map(live.map(o => [o.name, { active: o.active, show: o.show }]));
    // The outgoing items still hold the runtime-populated config parts —
    // hand them to the incoming ones right after the splice below.
    const previous = new Map(live.map(o => [o.name, o]));
    // splice keeps the array identity (component references stay valid).
    live.splice(0, overlays.length, ...(catalogItems as OverlaySwitchItem[]));
    for (const o of live) carryOverPopulatedConfig(previous.get(o.name), o);
    // First application: adopt the persisted state; later swaps keep the
    // live state (the user may have toggled since boot).
    const adoptPersisted = state.size === 0;
    const activeGroupView = adoptPersisted ? getActiveGroup(groupSettings) : null;
    for (const o of live) {
      const s = adoptPersisted ? savedOverlayState(o.name) : state.get(o.name);
      if (s) {
        o.active = s.active;
        o.show = s.show;
      } else if (
        activeGroupView &&
        activeGroupView.activeLayerSlugs.includes(o.name) &&
        savedOverlayState(o.name) === undefined
      ) {
        // Fresh install (no persisted overlay state): the ACTIVE group's
        // saved view activates — the catalog items default to inactive,
        // so without this a first-time user would see no layers at all.
        o.active = true;
      }
    }
    mergeLayerGroups();
    overlaysRevision.value += 1;
    if (opts?.bumpEpoch !== false) overlaysEpoch.value += 1;
  }

  /**
   * Which of `names` WILL be active once they are applied — resolves the
   * same state `applyCatalogOverlays` adopts (current live flags on later
   * swaps; persisted 'overlays' + the fresh-install active-group view on
   * the first application) WITHOUT applying anything. The catalog compile
   * needs this BEFORE it starts, so ACTIVE overlays' styles fetch first
   * and only their arrivals bump the epoch.
   */
  function resolveActiveSlugs(names: string[]): Set<string> {
    const active = new Set<string>();
    // SAFETY: same widened cast as applyCatalogOverlays — reading
    // .name/.active only, fields every catalog item sets.
    const live = overlays as unknown as OverlaySwitchItem[];
    if (live.length > 0) {
      for (const o of live) if (o.active) active.add(o.name);
      return active;
    }
    // First application — mirror the adoption in applyCatalogOverlays.
    const activeGroupView = getActiveGroup(groupSettings);
    for (const name of names) {
      const s = savedOverlayState(name);
      if (s?.active) active.add(name);
      else if (s === undefined && activeGroupView?.activeLayerSlugs.includes(name)) {
        // Fresh install (no persisted overlay state): the ACTIVE group's
        // saved view activates.
        active.add(name);
      }
    }
    return active;
  }

  const savedOverlays: Array<OverlaySwitchItem> = storageHas('overlays')
    ? (storageGet('overlays') as Array<OverlaySwitchItem>)
    : [];
  const savedOverlaysRecord = savedOverlays.reduce(
    (acc: Record<string, OverlaySwitchItem>, obj: OverlaySwitchItem) => {
      acc[obj.name] = obj;
      // Slug renamed between app versions (RENAMED_SLUGS — e.g. the
      // factory-era 'hiking-swiss' is the catalog slug
      // 'ch.swisstopo.swisstlm3d-wanderwege'): carry the persisted
      // active/show state over — unless a record under the new name
      // already exists.
      const renamedTo = RENAMED_SLUGS[obj.name];
      if (renamedTo && !(renamedTo in acc)) acc[renamedTo] = obj;
      return acc;
    },
    {}
  );

  /** Persisted active/show state for a slug (after rename migration). */
  function savedOverlayState(name: string): { active?: boolean; show?: boolean } | undefined {
    const saved = savedOverlaysRecord[name];
    return saved ? { active: saved.active, show: saved.show } : undefined;
  }

  // ── Layer groups ──────────────────────────────────────────────────────
  // SAFETY: the user-settings store exposes its map settings as a JSON
  // blob; the structural cast narrows the two members this store uses.
  const settingsStore = useUserSettingsStore() as unknown as {
    settings: { map: Record<string, unknown> };
    updateMapSetting: (k: string, v: unknown) => void;
  };
  const groupSettings = reactive<OverlayGroupSettings>(
    ((settingsStore.settings.map as Record<string, unknown>)
      .overlayGroups as OverlayGroupSettings) ?? defaultOverlayGroupSettings()
  );

  // Keep the settings store in sync
  function syncGroupSettings(): void {
    (settingsStore.settings.map as Record<string, unknown>).overlayGroups = groupSettings;
    settingsStore.updateMapSetting('overlayGroups', groupSettings);
  }

  /** Layers of the active group (for the mini strip) */
  function activeGroupLayers(): OverlaySwitchItem[] {
    const group = getActiveGroup(groupSettings);
    // SAFETY: overlays is Array<OverlaySwitchItem>; the widened casts
    // break the reactive-array type recursion (TS2589) that maplibre's
    // style types trigger — same pattern as WdOverlayControl.
    const list = overlays as unknown as Array<{ name: string; show?: boolean; active?: boolean }>;
    if (!group) {
      // SAFETY: same TS2589 cast as `list` above — the reactive array IS
      // OverlaySwitchItem[], only the inferred type is too deep.
      const shown = overlays as unknown as OverlaySwitchItem[];
      return shown.filter(o => o.show);
    }
    // SAFETY: `list` items are OverlaySwitchItem (see cast above).
    return getGroupLayers(group, list as unknown as OverlaySwitchItem[]);
  }

  /** All layers NOT in the active group (for the expanded "All layers" section) */
  function otherLayers(): OverlaySwitchItem[] {
    const group = getActiveGroup(groupSettings);
    // SAFETY: same TS2589 recursion break as activeGroupLayers above.
    return getOtherLayers(group, overlays as unknown as OverlaySwitchItem[]);
  }

  /** Shared switch core: reconcile the current group's active view, then
   *  activate the target and apply ITS full view — members AND promoted
   *  layers. Every overlay flag is set from the target's list: layers the
   *  target's view doesn't include turn off, ones it includes turn on
   *  (promoted layers round-trip correctly). */
  function switchToGroup(group: LayerGroup): void {
    const currentGroup = getActiveGroup(groupSettings);
    if (currentGroup && currentGroup.id !== group.id) {
      // cast: reactive array + filter explodes TS instantiation depth
      // SAFETY: each item is an OverlaySwitchItem; reading .active/.name
      // only — fields every factory sets.
      const flat = overlays as unknown as Array<{ name: string; active?: boolean }>;
      currentGroup.activeLayerSlugs = flat.filter(o => o.active).map(o => o.name);
    }

    groupSettings.activeGroupId = group.id;
    for (const o of overlays) {
      o.active = group.activeLayerSlugs.includes(o.name);
    }
    storageSet('overlays', overlays);
    syncGroupSettings();
  }

  /** Cycle to the next visible group and restore its active layers */
  function cycleGroup(includeHidden = false): void {
    const { group, settings } = cycleGroupUtil(groupSettings, includeHidden);
    if (!group) return;
    // cycleGroupUtil returns patched settings (next activeGroupId) — apply
    // them, then run the shared save/apply core.
    Object.assign(groupSettings, settings);
    switchToGroup(group);
  }

  /** Step by N through the visible groups (expanded view: ‹ previous,
   *  › next). Step −1 walks backwards; wraps around like cycleGroup. */
  function stepGroup(step: number, includeHidden = false): void {
    const visible = getVisibleGroups(groupSettings, includeHidden);
    if (visible.length === 0) return;
    const idx = visible.findIndex(g => g.id === groupSettings.activeGroupId);
    const next = visible[(idx + step + visible.length * 2) % visible.length];
    if (!next || next.id === groupSettings.activeGroupId) return;
    switchToGroup(next);
  }

  /** Switch DIRECTLY to a group (title dropdown) — same semantics as
   *  cycling: save current, activate target, apply its layer states. */
  function setActiveGroup(groupId: string, includeHidden = false): void {
    const group = groupSettings.groups.find(
      g => g.id === groupId && !g.removed && (includeHidden || !g.hidden)
    );
    if (!group || group.id === groupSettings.activeGroupId) return;
    switchToGroup(group);
  }

  /** Get the active group's display name */
  function activeGroupName(t: (key: string) => string): string {
    const group = getActiveGroup(groupSettings);
    return group ? groupDisplayName(group.name, t) : t('overlay_style');
  }

  /** Get the active group's icon slug */
  function activeGroupIcon(): string {
    const group = getActiveGroup(groupSettings);
    return group?.icon ?? 'hiking';
  }

  /** All visible groups for the selector */
  function visibleGroups(): LayerGroup[] {
    return getVisibleGroups(groupSettings);
  }

  /** Merge groups when the layer list changes */
  function mergeLayerGroups(): void {
    // SAFETY: overlays items are OverlaySwitchItem — reading .name only,
    // a field every factory sets; the cast breaks the TS2589 recursion.
    const allSlugs = (overlays as unknown as Array<{ name: string }>).map(o => o.name);
    Object.assign(groupSettings, mergeGroups(groupSettings, allSlugs));
    syncGroupSettings();
  }

  // Run the merge ONCE at store setup: rewrites overlay slugs renamed by
  // app updates (RENAMED_SLUGS — e.g. swiss raster hiking → global
  // 'hiking') in the persisted group settings, and adds predefined
  // groups the user doesn't have yet. Without this, a renamed overlay
  // drops out of every group and lands in "All layers".
  mergeLayerGroups();

  return {
    overlays,
    toggleOverlay,
    setActiveGroup,
    stepGroup,
    applyCatalogOverlays,
    bumpCatalogEpoch,
    resolveActiveSlugs,
    // Persisted active/show state for a slug (pre-session snapshot,
    // after rename migration) — consumers decide one-time adoption
    // (fallback/huts-visibility) off it.
    savedOverlayState,
    overlaysEpoch,
    overlaysRevision,
    parametersEpoch,
    // Layer groups
    groupSettings,
    activeGroupLayers,
    otherLayers,
    cycleGroup,
    activeGroupName,
    activeGroupIcon,
    visibleGroups,
    mergeLayerGroups,
    syncGroupSettings,
    //setBasemap,
    //getBasemap,
    //setEmitter,
  };
});

//
// Selection beacon (src/components/map/selection-beacon.ts): the picked
// cluster member's highlight BEFORE its tile symbol exists — shown at the
// pick unless the symbol is placed already, dropped when it is placed,
// never outliving the safety timeout; the adapter owns DOM and camera.
import { describe, it, expect, vi } from 'vitest';
import {
  BEACON_TIMEOUT_MS,
  createSelectionBeacon,
  placeIsPlaced,
  type BeaconMap,
  type BeaconPlace,
} from '@components/map/selection-beacon';

const MEMBER: BeaconPlace = {
  id: 'delision-5drvet',
  idProp: 'slug',
  layerIds: ['wd-groceries', 'wd-groceries-selected-icon'],
};

/** A map whose `placed` list answers every query; layers it lacks are absent. */
function fakeMap(
  placed: Array<{ id?: unknown; properties?: Record<string, unknown> }>,
  layers = MEMBER.layerIds,
  throws = false
): BeaconMap & { queries: unknown[] } {
  const queries: unknown[] = [];
  return {
    queries,
    getLayer: (id: string) => (layers.includes(id) ? { id } : undefined),
    queryRenderedFeatures(options) {
      if (throws) throw new Error('Style is not done loading');
      queries.push(options);
      return placed;
    },
  };
}

describe('placeIsPlaced', () => {
  it('matches the place by its promoted id, or by its id property where nothing is promoted', () => {
    expect(placeIsPlaced(fakeMap([{ id: 'delision-5drvet' }]), MEMBER)).toBe(true);
    expect(
      placeIsPlaced(fakeMap([{ id: 7, properties: { slug: 'delision-5drvet' } }]), MEMBER)
    ).toBe(true);
    // another place only → not placed
    expect(placeIsPlaced(fakeMap([{ id: 'epicecage-mtprg' }]), MEMBER)).toBe(false);
    expect(placeIsPlaced(fakeMap([]), MEMBER)).toBe(false);
  });

  it('asks only the layers the map has, and answers false when it has none or cannot answer', () => {
    const rawOnly = fakeMap([{ id: 'delision-5drvet' }], ['wd-groceries']);
    expect(placeIsPlaced(rawOnly, MEMBER)).toBe(true);
    expect(rawOnly.queries).toEqual([{ layers: ['wd-groceries'] }]);
    expect(placeIsPlaced(fakeMap([{ id: 'delision-5drvet' }], []), MEMBER)).toBe(false);
    expect(placeIsPlaced(fakeMap([{ id: 'delision-5drvet' }], MEMBER.layerIds, true), MEMBER)).toBe(
      false
    );
    // an empty id is a placeholder (cluster slugs), never a placed place
    expect(placeIsPlaced(fakeMap([{ id: '' }]), { ...MEMBER, id: '' })).toBe(false);
  });
});

describe('createSelectionBeacon', () => {
  function harness(initiallyPlaced: boolean) {
    let placed = initiallyPlaced;
    const shown: BeaconPlace[] = [];
    const hidden = vi.fn();
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const cleared: number[] = [];
    const beacon = createSelectionBeacon({
      isPlaced: () => placed,
      show: place => shown.push(place),
      hide: hidden,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length - 1;
      },
      clearTimer: handle => cleared.push(handle as number),
    });
    return { beacon, shown, hidden, timers, cleared, setPlaced: (v: boolean) => (placed = v) };
  }

  it('shows the beacon at the pick when the symbol is not placed yet, with the safety timeout armed', () => {
    const h = harness(false);
    expect(h.beacon.arm(MEMBER)).toBe(true);
    expect(h.shown).toEqual([MEMBER]);
    expect(h.beacon.shown).toBe(true);
    expect(h.beacon.current).toEqual(MEMBER);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(BEACON_TIMEOUT_MS);
    expect(h.timers[0].ms).toBe(6000);
  });

  it('shows nothing when the symbol is placed already — and never hides what it did not show', () => {
    const h = harness(true);
    expect(h.beacon.arm(MEMBER)).toBe(false);
    expect(h.shown).toEqual([]);
    expect(h.timers).toHaveLength(0);
    expect(h.beacon.shown).toBe(false);
    h.beacon.check();
    h.beacon.dismiss();
    expect(h.hidden).not.toHaveBeenCalled();
  });

  it('drops the beacon the moment the symbol is placed (check), and not before', () => {
    const h = harness(false);
    h.beacon.arm(MEMBER);
    h.beacon.check(); // still loading
    expect(h.beacon.shown).toBe(true);
    h.setPlaced(true);
    h.beacon.check();
    expect(h.beacon.shown).toBe(false);
    expect(h.beacon.current).toBeNull();
    expect(h.hidden).toHaveBeenCalledTimes(1);
    expect(h.cleared).toEqual([0]); // the timeout is disarmed with it
    // later checks are no-ops
    h.beacon.check();
    expect(h.hidden).toHaveBeenCalledTimes(1);
  });

  it('never lingers: the safety timeout dismisses an unplaced beacon', () => {
    const h = harness(false);
    h.beacon.arm(MEMBER);
    h.timers[0].fn();
    expect(h.beacon.shown).toBe(false);
    expect(h.hidden).toHaveBeenCalledTimes(1);
  });

  it('honours a custom timeout', () => {
    const beacon = createSelectionBeacon({
      isPlaced: () => false,
      show: () => {},
      hide: () => {},
      setTimer: (_fn, ms) => ms,
      clearTimer: () => {},
      timeoutMs: 250,
    });
    beacon.arm(MEMBER);
    expect(beacon.shown).toBe(true);
  });

  it('dismiss hides and forgets (the selection moved on); a re-arm replaces the place and re-times', () => {
    const h = harness(false);
    h.beacon.arm(MEMBER);
    const OTHER: BeaconPlace = { ...MEMBER, id: 'epicecage-mtprg' };
    h.beacon.arm(OTHER);
    expect(h.shown).toEqual([MEMBER, OTHER]);
    expect(h.hidden).toHaveBeenCalledTimes(1); // the first beacon hid
    expect(h.cleared).toEqual([0]);
    expect(h.timers).toHaveLength(2);
    expect(h.beacon.current).toEqual(OTHER);
    h.beacon.dismiss();
    expect(h.beacon.current).toBeNull();
    expect(h.cleared).toEqual([0, 1]);
    expect(h.hidden).toHaveBeenCalledTimes(2);
    // a stale timer firing after a dismiss finds nothing to hide
    h.timers[1].fn();
    expect(h.hidden).toHaveBeenCalledTimes(2);
  });
});

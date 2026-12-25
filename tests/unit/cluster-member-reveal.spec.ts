import { describe, expect, it } from 'vitest';
import {
  MEMBER_REVEAL_MAX_ZOOM,
  clusterHeaderCount,
  clusterSkeletonRows,
  importanceGateAllRawZoom,
  memberFlyTarget,
  memberRevealZoom,
} from '@selection/cluster-behavior';

// the served gates (groceries / restaurant raw layer filters)
const gate = (stops: unknown[]) => [
  'all',
  ['==', ['get', 'count'], 1],
  ['>=', ['get', 'importance'], ['step', ['zoom'], ...stops]],
];
const GROCERIES = gate([60, 14, 60, 15, 0]);
const RESTAURANT = gate([60, 14, 60, 15, 48, 16, 0]);
const UNGATED = ['==', ['get', 'count'], 1];

describe('importanceGateAllRawZoom', () => {
  it('is the last stop of the zoom step', () => {
    expect(importanceGateAllRawZoom(GROCERIES)).toBe(15);
    expect(importanceGateAllRawZoom(RESTAURANT)).toBe(16);
  });
  it('is null without a zoom gate', () => {
    expect(importanceGateAllRawZoom(UNGATED)).toBeNull();
    expect(importanceGateAllRawZoom(undefined)).toBeNull();
    expect(importanceGateAllRawZoom(['step', ['get', 'x'], 1, 2, 3])).toBeNull();
  });
});

describe('memberRevealZoom', () => {
  it("flies to the gate's all-raw zoom from a lower zoom", () => {
    expect(memberRevealZoom({ current: 13, rawMinzoom: 14, rawFilter: GROCERIES })).toBe(15);
    expect(memberRevealZoom({ current: 13, rawMinzoom: 14, rawFilter: RESTAURANT })).toBe(16);
  });
  it('keeps a closer zoom', () => {
    expect(memberRevealZoom({ current: 16.5, rawMinzoom: 14, rawFilter: GROCERIES })).toBe(16.5);
  });
  it('falls back to floor + 3 (and past the server clustering) without a gate', () => {
    expect(memberRevealZoom({ current: 6, rawMinzoom: 5, rawFilter: UNGATED })).toBe(8);
    expect(
      memberRevealZoom({ current: 6, rawMinzoom: 5, rawFilter: UNGATED, clusterMaxZoom: 11 })
    ).toBe(12);
  });
  it('clamps to the detail ceiling', () => {
    expect(memberRevealZoom({ current: 19, rawMinzoom: 14, rawFilter: GROCERIES })).toBe(
      MEMBER_REVEAL_MAX_ZOOM
    );
    expect(memberRevealZoom({ current: 10, rawMinzoom: 15, rawFilter: UNGATED })).toBe(17);
  });
  it('leaves the zoom alone when the layer is unknown', () => {
    expect(memberRevealZoom({ current: 13 })).toBe(13);
  });
});

describe('clusterHeaderCount', () => {
  it('trusts the returned members over the tile count', () => {
    expect(clusterHeaderCount(9, 2)).toBe(2);
    expect(clusterHeaderCount(3, 3)).toBe(3);
    expect(clusterHeaderCount(9, 0)).toBe(0);
  });
  it('uses the tile count until the list is known', () => {
    expect(clusterHeaderCount(4, null)).toBe(4);
  });
});

describe('clusterSkeletonRows (rows the loading card reserves)', () => {
  it('is the tile count — the list will have exactly that many rows', () => {
    expect(clusterSkeletonRows(2)).toBe(2);
    expect(clusterSkeletonRows(5)).toBe(5);
  });
  it('never exceeds the longest list a popup opens (count < CLUSTER_LIST_MAX)', () => {
    expect(clusterSkeletonRows(6)).toBe(5);
    expect(clusterSkeletonRows(40)).toBe(5);
  });
  it('reserves one row for a count that says nothing', () => {
    expect(clusterSkeletonRows(0)).toBe(1);
    expect(clusterSkeletonRows(-3)).toBe(1);
    expect(clusterSkeletonRows(Number.NaN)).toBe(1);
    expect(clusterSkeletonRows(2.7)).toBe(2);
  });
});

describe("memberFlyTarget (where a picked member's one camera move goes)", () => {
  const ANCHOR = { lat: 46.2304, lon: 7.3516 };
  it("is the near row's own position — exact, the fly starts at once", () => {
    const own = { lat: 46.2317698, lon: 7.3520982 };
    expect(memberFlyTarget({ location: own }, ANCHOR)).toEqual({ location: own, exact: true });
  });
  it('falls back to the cluster anchor — inexact — without coordinates on the row', () => {
    expect(memberFlyTarget({}, ANCHOR)).toEqual({ location: ANCHOR, exact: false });
    expect(memberFlyTarget({ location: null }, ANCHOR).exact).toBe(false);
  });
  it('treats coordinates out of range as absent', () => {
    expect(memberFlyTarget({ location: { lat: 91, lon: 7.3 } }, ANCHOR).exact).toBe(false);
    expect(memberFlyTarget({ location: { lat: Number.NaN, lon: 7.3 } }, ANCHOR)).toEqual({
      location: ANCHOR,
      exact: false,
    });
  });
});

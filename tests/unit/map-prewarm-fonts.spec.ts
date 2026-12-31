import { describe, expect, it } from 'vitest';
import type { StyleSpecification } from 'maplibre-gl';
import { styleFontStacks } from '@services/map-prewarm';

const style = (font: unknown): StyleSpecification =>
  ({
    version: 8,
    sources: {},
    layers: [{ id: 'l', type: 'symbol', source: 's', layout: { 'text-font': font } }],
  }) as unknown as StyleSpecification;

describe('styleFontStacks', () => {
  it('collects a plain legacy stack as one comma-joined stack', () => {
    expect([...styleFontStacks(style(['Noto Sans Regular', 'Noto Sans Bold']))]).toEqual([
      'Noto Sans Regular,Noto Sans Bold',
    ]);
  });

  it('reads literal expressions, never the operator word', () => {
    expect([...styleFontStacks(style(['literal', ['Noto Sans Regular']]))]).toEqual([
      'Noto Sans Regular',
    ]);
  });

  it('reads only the output branches of case / match / step', () => {
    const font = [
      'case',
      ['has', 'name'],
      ['literal', ['A']],
      ['==', ['get', 'category'], 'x'],
      ['literal', ['B']],
      ['literal', ['C']],
    ];
    expect([...styleFontStacks(style(font))].sort()).toEqual(['A', 'B', 'C']);
    const match = [
      'match',
      ['get', 'category'],
      ['big_place', 'town'],
      ['literal', ['Bold']],
      ['literal', ['Regular']],
    ];
    expect([...styleFontStacks(style(match))].sort()).toEqual(['Bold', 'Regular']);
    const step = ['step', ['zoom'], ['literal', ['S']], 10, ['literal', ['L']]];
    expect([...styleFontStacks(style(step))].sort()).toEqual(['L', 'S']);
  });

  it('skips unknown expressions and walks zoom functions', () => {
    expect(styleFontStacks(style(['get', 'font'])).size).toBe(0);
    expect(
      [
        ...styleFontStacks(
          style({
            stops: [
              [0, ['A']],
              [9, ['B']],
            ],
          })
        ),
      ].sort()
    ).toEqual(['A', 'B']);
  });
});

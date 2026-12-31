import { describe, expect, it } from 'vitest';
import type { Pt } from '@pcb-tracer/shared';
import { localPins, pinWorld, placeFromClicks, rowEndPin, spanPin, footprintError, type FullSpec } from '../editor/footprint';

const near = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;

describe('footprint', () => {
  it('QFP-44 は 1 辺 11 本で反時計回りに番号が進み、ピンが重ならない', () => {
    const spec: FullSpec = { kind: 'qfp', pins: 44, pitch: 1, span: 13 };
    const pins = localPins(spec);
    expect(pins).toHaveLength(44);
    expect(rowEndPin(spec)).toBe('11');
    expect(spanPin(spec)).toBe('12');
    const keys = new Set(pins.map((p) => `${p.u.toFixed(3)},${p.v.toFixed(3)}`));
    expect(keys.size).toBe(44);
  });

  it('クリックした 3 点（1 番・1 列目の最後・2 列目の最初）を通るように置ける', () => {
    const spec: FullSpec = { kind: 'qfp', pins: 44, pitch: 1, span: 1 };
    // 本物の配置を作り、その位置をクリックしたことにする
    const truth = { origin: [500, 300] as Pt, angle: 0.4, scale: 8, mirror: false };
    const real: FullSpec = { ...spec, span: 13 };
    const P = new Map(localPins(real).map((p) => [p.pin, pinWorld(truth, p.u, p.v)]));
    const { place, spec: got } = placeFromClicks(spec, P.get('1')!, P.get('11')!, P.get('12')!);
    expect(got.span).toBeCloseTo(13, 6);
    for (const lp of localPins(got)) expect(near(pinWorld(place, lp.u, lp.v), P.get(lp.pin)!)).toBe(true);
  });

  it('3 点目が反対側にあれば裏面実装（鏡映）として置く', () => {
    const spec: FullSpec = { kind: 'sop', pins: 14, pitch: 1, span: 1 };
    const truth = { origin: [0, 0] as Pt, angle: 1.2, scale: 5, mirror: true };
    const real: FullSpec = { ...spec, span: 4.5 };
    const P = new Map(localPins(real).map((p) => [p.pin, pinWorld(truth, p.u, p.v)]));
    const { place, spec: got } = placeFromClicks(spec, P.get('1')!, P.get('7')!, P.get('14')!);
    expect(place.mirror).toBe(true);
    for (const lp of localPins(got)) expect(near(pinWorld(place, lp.u, lp.v), P.get(lp.pin)!)).toBe(true);
  });

  it('列名付きヘッダは A1..A8, B1..B8 と名付ける', () => {
    const spec: FullSpec = { kind: 'header', pins: 16, cols: 8, pitch: 1, span: 1, numbering: 'rows', rowNames: ['A', 'B'] };
    const pins = localPins(spec).map((p) => p.pin);
    expect(pins.slice(0, 3)).toEqual(['A1', 'A2', 'A3']);
    expect(pins).toContain('B8');
    expect(spanPin(spec)).toBe('B1');
  });

  it('列名なしの 2 列ヘッダは 1,2 が列をまたぐ', () => {
    const pins = localPins({ kind: 'header', pins: 10, cols: 5, pitch: 1, span: 1 });
    const p2 = pins.find((p) => p.pin === '2')!;
    expect(p2.u).toBe(0);
    expect(p2.v).toBe(1);
  });

  it('ピン数の矛盾を知らせる', () => {
    expect(footprintError({ kind: 'qfp', pins: 42, pitch: 1, span: 1 })).toMatch(/4 の倍数/);
    expect(footprintError({ kind: 'dip', pins: 7, pitch: 1, span: 1 })).toMatch(/偶数/);
    expect(footprintError({ kind: 'sop', pins: 8, pitch: 1, span: 1 })).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import type { Pt } from '@pcb-tracer/shared';
import * as G from '../editor/geom';

const H0 = G.normalize(G.mul(G.translate(120, -40), G.mul(G.rotate(0.3), G.scale(1.7))));
const persp = [1.1, 0.05, 30, -0.02, 0.95, 12, 0.00004, -0.00002, 1];
const pts: Pt[] = [[0, 0], [1000, 0], [0, 800], [1000, 800], [400, 300], [700, 650]];

describe('fitTransform', () => {
  it('2 組で相似変換を復元する', () => {
    const src = pts.slice(0, 2), dst = src.map((p) => G.apply(H0, ...p));
    const H = G.fitTransform(src, dst, 'auto')!;
    for (const p of pts) expect(G.dist(G.apply(H, ...p), G.apply(H0, ...p))).toBeLessThan(1e-6);
  });
  it('4 組以上で射影変換を復元する', () => {
    const dst = pts.map((p) => G.apply(persp, ...p));
    const H = G.fitTransform(pts, dst, 'auto')!;
    for (const p of pts) expect(G.dist(G.apply(H, ...p), G.apply(persp, ...p))).toBeLessThan(1e-4);
  });
  it('左右反転した写真は mirrored で相似変換に鏡映を含める', () => {
    const Hm = G.mul(H0, G.MIRROR_X);
    const src = pts.slice(0, 2), dst = src.map((p) => G.apply(Hm, ...p));
    const H = G.fitTransform(src, dst, 'sim', true)!;
    for (const p of pts) expect(G.dist(G.apply(H, ...p), G.apply(Hm, ...p))).toBeLessThan(1e-6);
  });
  it('点が 1 組では求めない', () => {
    expect(G.fitTransform([[0, 0]], [[1, 1]], 'auto')).toBeNull();
  });
});

describe('inv / apply', () => {
  it('逆行列で元に戻る', () => {
    const p = G.apply(G.inv(persp), ...G.apply(persp, 321, 123));
    expect(p[0]).toBeCloseTo(321, 6);
    expect(p[1]).toBeCloseTo(123, 6);
  });
});

import { fitScale, rescaleH } from '../data/compress';
describe('写真の縮小', () => {
  it('iOS の canvas 上限以下はそのまま、超えるときだけ面積が上限に収まるよう縮める', () => {
    expect(fitScale(4032, 3024)).toBe(1);
    const s = fitScale(5504, 3096);
    expect(s).toBeLessThan(1);
    expect(Math.round(5504 * s) * Math.round(3096 * s)).toBeLessThanOrEqual(16_777_216 * 1.001);
  });
  it('縮小後の画素を、同じ基板座標に写す', () => {
    const H = [1.1, 0.05, 30, -0.02, 0.95, 12, 0.00004, -0.00002, 1];
    const s = 0.8, H2 = rescaleH(H, s);
    const a = G.apply(H, 1000, 500), b = G.apply(H2, 1000 * s, 500 * s);
    expect(G.dist(a, b)).toBeLessThan(1e-9);
  });
});

import { detectBoardRect, expandRect } from '../data/crop';
import { adjustH, adjustPx } from '../data/compress';
describe('基板の自動検出', () => {
  function img(w: number, h: number, paint: (x: number, y: number) => [number, number, number]) {
    const a = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = paint(x, y); a.set([r, g, b, 255], (y * w + x) * 4); }
    return a;
  }
  it('中央の緑の基板を囲み、端の緑の小物（テープなど）は含めない', () => {
    const w = 400, h = 300;
    const a = img(w, h, (x, y) => {
      if (x >= 60 && x < 340 && y >= 110 && y < 230) {
        if (x > 150 && x < 180 && y > 140 && y < 170) return [20, 20, 20]; // 部品（黒）
        return [30, 120, 50];
      }
      if (x < 40 && y < 40) return [120, 220, 40]; // 角のテープ
      return [60, 60, 60];
    });
    expect(detectBoardRect(a, w, h)).toEqual({ x: 59, y: 109, w: 282, h: 122 });
  });
  it('鮮やかな色が中央にない写真は見つからない（全体のまま）', () => {
    const a = img(100, 80, () => [40, 40, 40]);
    expect(detectBoardRect(a, 100, 80)).toBeNull();
  });
  it('元の画素に戻して余白を付け、画像の外にははみ出さない', () => {
    expect(expandRect({ x: 0, y: 10, w: 100, h: 50 }, 0.1, 1000, 800, 0.03)).toEqual({ x: 0, y: 70, w: 1000, h: 560 });
  });
});
describe('切り抜き後の位置合わせ', () => {
  it('切り抜き・縮小した写真の画素が、元と同じ基板座標に写る', () => {
    const H = [1.1, 0.05, 30, -0.02, 0.95, 12, 0.00004, -0.00002, 1];
    const off: [number, number] = [700, 350], s = 0.9;
    const H2 = adjustH(H, off, s);
    const p: [number, number] = [1500, 900];
    const q = adjustPx(p, off, s);
    expect(G.dist(G.apply(H, ...p), G.apply(H2, ...q))).toBeLessThan(1e-9);
  });
});

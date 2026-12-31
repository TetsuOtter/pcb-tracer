import { describe, expect, it } from 'vitest';
import type { Pt } from '@pcb-tracer/shared';
import type { AnyEnt } from '../data/board-store';
import { follower } from '../editor/follow';
import type { NodeEnt } from '../editor/model';

const via = (id: string, x: number, y: number, net: string | null = null) => ({ id, kind: 'via', data: { x, y, r: 6, fromLayer: null, toLayer: null, net, tag: null, label: '', note: '' } }) as NodeEnt;
const tr = (id: string, pts: Pt[], layer = 'L1', net: string | null = null) => ({ id, kind: 'trace', data: { layer, pts, net, note: '' } }) as AnyEnt;
/** 原点のビア V を d だけ動かしたあとの、変わった配線。 */
const move = (d: Pt, ...ents: AnyEnt[]) => {
  const v = via('V', 0, 0);
  return Object.fromEntries(follower([v, ...ents], [v])(d).traces.map((t) => [t.id, t.data.pts]));
};

describe('ビアを動かしたときの配線の追従', () => {
  it('左右の線は、上下に動かすと端点も同じだけ動く', () => {
    expect(move([0, 10], tr('a', [[0, 0], [100, 0]]), tr('b', [[-80, 0], [0, 0]]))).toEqual({ a: [[0, 10], [100, 10]], b: [[-80, 10], [0, 10]] });
  });

  it('動かす向きと同じ向きの線は伸び縮みするだけで、端点は動かない', () => {
    expect(move([0, 10], tr('a', [[0, 0], [0, 100], [50, 100]]))).toEqual({ a: [[0, 10], [0, 100], [50, 100]] });
    // 手でなぞった線の、わずかな傾き
    expect(move([0, 10], tr('a', [[0, 0], [3, 100], [50, 100]]))).toEqual({ a: [[0, 10], [3, 100], [50, 100]] });
  });

  it('端点の先が斜めの線なら、端点はその線の上を滑り、斜め線の先は動かない', () => {
    expect(move([0, 10], tr('a', [[0, 0], [100, 0], [150, 50], [150, 90]]))).toEqual({ a: [[0, 10], [110, 10], [150, 50], [150, 90]] });
    expect(move([0, -10], tr('a', [[0, 0], [100, 0], [150, 50]]))).toEqual({ a: [[0, -10], [90, -10], [150, 50]] });
  });

  it('斜めの線でつながっていれば、向きを保って次の端点が動く', () => {
    expect(move([0, 10], tr('a', [[0, 0], [50, 50], [50, 200]]))).toEqual({ a: [[0, 10], [50, 60], [50, 200]] });
    expect(move([10, 0], tr('a', [[0, 0], [50, 50], [200, 50]]))).toEqual({ a: [[10, 0], [60, 50], [200, 50]] });
  });

  it('続きが別の配線でも同じ', () => {
    expect(move([0, 10], tr('a', [[0, 0], [100, 0]]), tr('b', [[150, 50], [100, 0]]))).toEqual({ a: [[0, 10], [110, 10]], b: [[150, 50], [110, 10]] });
  });

  it('まっすぐ続く線は、向きの違う線に出会うまで一緒に動く', () => {
    expect(move([0, 10], tr('a', [[0, 0], [50, 0], [100, 0], [100, 80]]))).toEqual({ a: [[0, 10], [50, 10], [100, 10], [100, 80]] });
  });

  it('途中から出ている枝は、伸び縮みしてつながったまま（頂点があってもなくても）', () => {
    const branch = tr('b', [[50, 0], [50, 60]]);
    expect(move([0, 10], tr('a', [[0, 0], [100, 0]]), branch)).toEqual({ a: [[0, 10], [100, 10]], b: [[50, 10], [50, 60]] });
    expect(move([0, 10], tr('a', [[0, 0], [50, 0], [100, 0]]), branch)).toEqual({ a: [[0, 10], [50, 10], [100, 10]], b: [[50, 10], [50, 60]] });
  });

  it('別の配線の途中に着いている端点は、その線の上を滑る', () => {
    expect(move([0, 10], tr('a', [[0, 0], [100, 0]]), tr('b', [[80, -20], [140, 40]]))).toEqual({ a: [[0, 10], [110, 10]] });
  });

  it('別のビアに着いている端は動かさず、手前に 45° の折れ点を足す', () => {
    expect(move([0, 10], via('W', 100, 0), tr('a', [[0, 0], [100, 0]]))).toEqual({ a: [[0, 10], [90, 10], [100, 0]] });
    expect(move([0, 10], via('W', 100, 0), tr('a', [[100, 0], [0, 0]]))).toEqual({ a: [[100, 0], [90, 10], [0, 10]] });
    expect(move([20, 0], via('W', 100, 0), tr('a', [[0, 0], [100, 0]]))).toEqual({ a: [[20, 0], [100, 0]] });
  });

  it('少しずつ何度動かしても、一度に動かしたのと同じ形になる（折れ点が増えない）', () => {
    let v = via('V', 0, 0), a = tr('a', [[0, 0], [100, 0]]);
    for (let i = 0; i < 20; i++) {
      a = follower([v, via('W', 100, 0), a], [v])([0, 1]).traces[0];
      v = via('V', 0, i + 1);
    }
    expect((a.data as { pts: Pt[] }).pts).toEqual([[0, 20], [80, 20], [100, 0]]);
  });

  it('先の点を追い越すところまで動かすと、折れ点を重ねてつぶし、途中で跳ばない', () => {
    expect(move([0, 80], tr('a', [[0, 0], [100, 0], [150, 50], [150, 90]]))).toEqual({ a: [[0, 80], [150, 50], [150, 90]] });
    expect(move([0, 130], tr('a', [[0, 0], [0, 100], [50, 100]]))).toEqual({ a: [[0, 130], [50, 130]] }); // 横線は水平のまま付いてくる
    const pts: Pt[] = [[0, 0], [60, 0], [90, 30], [90, 80], [30, 80]];
    let prev: Pt[] = pts;
    for (let y = -150; y <= 150; y++) {
      const now = move([y / 3, y], tr('a', pts)).a ?? pts;
      // 前の形の頂点が、今の形の線から離れていない（動かす途中で跳ばない）
      if (y > -150) for (const p of prev) expect(Math.min(...now.slice(1).map((b, i) => segDist(p, now[i], b)))).toBeLessThan(6);
      expect(now[now.length - 1]).toEqual([30, 80]);
      prev = now;
    }
  });

  it('輪になった配線でも終わり、両側ともつながったまま', () => {
    const r = move([0, 10], tr('a', [[0, 0], [50, 0], [50, 50]]), tr('b', [[0, 0], [0, 50], [50, 50]]));
    expect(r.a[0]).toEqual([0, 10]);
    expect(r.b[0]).toEqual([0, 10]);
    expect(r.a[r.a.length - 1]).toEqual((r.b ?? [])[r.b.length - 1]);
  });

  it('丸の中にある曲がり角もまとめて動き、別の層の端や別のネットの線は動かさない', () => {
    expect(move([0, 10], tr('a', [[-100, 0], [-3, 0], [4, 2], [4, 90]]))).toEqual({ a: [[-100, 10], [-3, 10], [4, 12], [4, 90]] });
    const v = via('V', 0, 0, 'n1');
    const out = follower([v, tr('x', [[3, 0], [90, 0]], 'L1', 'n2'), tr('s', [[0, 0], [90, 0]], 'L1', 'n1'), tr('o', [[90, 0], [90, 50]], 'L2', 'n1')], [v])([0, 10]).traces;
    expect(out.map((t) => t.id)).toEqual(['s']);
  });

  it('折れ点が増えたら、頂点番号で指している結線の端もずらす', () => {
    const v = via('V', 0, 0), k = { id: 'k', kind: 'link', data: { a: { ref: 'a', vtx: 2, pt: [100, 80] }, b: { ref: 'V', vtx: null, pt: [0, 0] }, net: null, conf: '', note: '', auto: false } } as AnyEnt;
    const r = follower([v, via('W', 100, 0), tr('a', [[0, 0], [100, 0], [100, 80]]), k], [v])([0, 10]);
    expect(r.traces[0].data.pts).toHaveLength(4);
    expect(r.links[0].data.a.vtx).toBe(3);
  });
});

function segDist(p: Pt, a: Pt, b: Pt): number {
  const vx = b[0] - a[0], vy = b[1] - a[1], L = vx * vx + vy * vy;
  const k = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - k * vx, p[1] - a[1] - k * vy);
}

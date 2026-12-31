import type { Pt } from '@pcb-tracer/shared';
import type { AnyEnt } from '../data/board-store';
import { dist } from './geom';
import { endPos, isNode, nodeRadius as shownRadius, type NodeEnt } from './model';

class UnionFind {
  private p = new Map<string, string>();
  find(a: string): string {
    let r = a;
    while (this.p.has(r) && this.p.get(r) !== r) r = this.p.get(r)!;
    let x = a;
    while (x !== r) { const n = this.p.get(x)!; this.p.set(x, r); x = n; }
    if (!this.p.has(r)) this.p.set(r, r);
    return r;
  }
  union(a: string, b: string) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.p.set(ra, rb);
  }
}

/**
 * 描かれた配線・結線で実際につながっている部品（ピン・ビア）のまとまりを求める。
 * ネットの割り当てとは無関係に、形だけで判定する（ネットが途中で切れていないかの確認や、
 * まだつながっていない島どうしを結線で結ぶのに使う）。
 */
export function islands(ents: Iterable<AnyEnt>, nodeRadius = 6): Map<string, string> {
  const uf = new UnionFind();
  const list = [...ents];
  const byId = new Map(list.map((e) => [e.id, e]));
  const get = (id: string) => byId.get(id);
  const nodes = list.filter(isNode);
  const rad = (n: NodeEnt) => Math.max(nodeRadius, shownRadius({ get }, n));
  const cell = 32;
  const grid = new Map<string, typeof nodes>();
  for (const n of nodes) {
    const m = Math.floor(rad(n) / cell), cx = Math.floor(n.data.x / cell), cy = Math.floor(n.data.y / cell);
    for (let dx = -m; dx <= m; dx++)
      for (let dy = -m; dy <= m; dy++) {
        const k = `${cx + dx},${cy + dy}`;
        (grid.get(k) ?? grid.set(k, []).get(k)!).push(n);
      }
  }
  const near = (p: Pt) => {
    const out: string[] = [];
    const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const n of grid.get(`${cx + dx},${cy + dy}`) ?? [])
          if (dist(p, [n.data.x, n.data.y]) <= rad(n)) out.push(n.id);
    return out;
  };
  // 配線の頂点どうしが重なっていればつながっているとみなす（分岐を頂点で作るため）。
  const vkey = (p: Pt) => `v:${Math.round(p[0] * 2)},${Math.round(p[1] * 2)}`;
  for (const e of list) {
    if (e.kind === 'trace') {
      const first = vkey(e.data.pts[0]);
      for (const p of e.data.pts) {
        uf.union(first, vkey(p));
        for (const n of near(p)) uf.union(first, n);
      }
      uf.union(first, e.id);
    } else if (e.kind === 'link') {
      const ends = [e.data.a, e.data.b].map((end) => {
        if (end.ref && byId.get(end.ref)?.kind !== 'trace') return end.ref;
        const p = endPos({ get }, end);
        const ns = near(p);
        return ns[0] ?? vkey(p);
      });
      uf.union(ends[0], ends[1]);
      uf.union(ends[0], e.id);
    }
  }
  const out = new Map<string, string>();
  for (const n of nodes) out.set(n.id, uf.find(n.id));
  return out;
}

/**
 * 点の集合を、島（すでにつながっているまとまり）ごとに最短でつなぐ辺を返す（島どうしの最小全域木）。
 */
export function bridgeIslands(points: Array<{ id: string; p: Pt; island: string }>): Array<[string, string]> {
  const groups = new Map<string, typeof points>();
  for (const q of points) (groups.get(q.island) ?? groups.set(q.island, []).get(q.island)!).push(q);
  const gs = [...groups.values()];
  if (gs.length < 2) return [];
  const inTree = new Set<number>([0]);
  const edges: Array<[string, string]> = [];
  while (inTree.size < gs.length) {
    let best: { d: number; a: string; b: string; g: number } | null = null;
    for (const gi of inTree)
      for (let gj = 0; gj < gs.length; gj++) {
        if (inTree.has(gj)) continue;
        for (const a of gs[gi])
          for (const b of gs[gj]) {
            const d = dist(a.p, b.p);
            if (!best || d < best.d) best = { d, a: a.id, b: b.id, g: gj };
          }
      }
    inTree.add(best!.g);
    edges.push([best!.a, best!.b]);
  }
  return edges;
}

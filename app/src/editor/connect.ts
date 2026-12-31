import type { Pt } from '@pcb-tracer/shared';
import type { AnyEnt, BoardStore, Writer } from '../data/board-store';
import { endPos, isNode, mergeNets, netOf, nodeRadius, pruneEmptyNets, withNet, type NodeEnt } from './model';

/*
 * 電気的につながっているもの（配線・結線・ビア・ピン）を、形から辿る。
 * ネットは entity ごとの印なので、途切れた線どうしを後からつないでも、その先の線には付かない。
 * つないだときに、つながった全体へネットを広げるのに使う。
 *
 * つながりの決め方（画面の当たり判定・自動トレースと同じ目安）:
 * - 配線の頂点が、ビア・ピンの中（画面に描く丸の半径、最低 6）にある。表面実装のピンは同じ層の配線だけ
 * - 同じ層の配線どうしで、頂点が相手の頂点・線分から 1.5 以内
 * - 結線は両端の ref（無ければ端の点がビア・ピンの中）
 */

const CELL = 24;
const NODE_MIN_R = 6;
const TOUCH = 1.5;

type Item = { e: AnyEnt; layer: string | null };

function distSeg(p: Pt, a: Pt, b: Pt): number {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const L = vx * vx + vy * vy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t);
}

/** start からつながっている entity の id（start を含む）。through が偽のものは、含めるがその先へは進まない。 */
export function connectedIds(store: Pick<BoardStore, 'values' | 'get'>, start: string[], through: (e: AnyEnt) => boolean = () => true): Set<string> {
  const all = [...store.values()];
  // 空間の格子（ビア・ピンの位置、配線の線分）
  const grid = new Map<string, Item[]>();
  const add = (x: number, y: number, it: Item) => {
    const k = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
    const l = grid.get(k);
    if (l) { if (!l.includes(it)) l.push(it); } else grid.set(k, [it]);
  };
  const nodeR = (n: AnyEnt) => (isNode(n) ? Math.max(NODE_MIN_R, nodeRadius(store, n)) : 0);
  const near = (p: Pt, reach = CELL) => {
    const m = Math.ceil(reach / CELL);
    const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
    const out = new Set<Item>();
    for (let dx = -m; dx <= m; dx++) for (let dy = -m; dy <= m; dy++) for (const it of grid.get(`${cx + dx},${cy + dy}`) ?? []) out.add(it);
    return out;
  };
  const items = new Map<string, Item>();
  const links: AnyEnt[] = [];
  for (const e of all) {
    if (isNode(e)) {
      const it = { e, layer: e.kind === 'pad' ? e.data.layer : null };
      items.set(e.id, it);
      // 大きな丸は、かかる升すべてに入れる（縁の近くの頂点からも見つかるように）
      const m = Math.floor(nodeR(e) / CELL);
      for (let dx = -m; dx <= m; dx++) for (let dy = -m; dy <= m; dy++) add(e.data.x + dx * CELL, e.data.y + dy * CELL, it);
    } else if (e.kind === 'trace') {
      const it = { e, layer: e.data.layer };
      items.set(e.id, it);
      const P = e.data.pts;
      for (let i = 0; i < P.length; i++) {
        add(P[i][0], P[i][1], it);
        if (i) { // 長い線分は途中の升にも入れる
          const n = Math.ceil(Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]) / CELL);
          for (let k = 1; k < n; k++) add(P[i - 1][0] + ((P[i][0] - P[i - 1][0]) * k) / n, P[i - 1][1] + ((P[i][1] - P[i - 1][1]) * k) / n, it);
        }
      }
    } else if (e.kind === 'link') links.push(e);
  }
  const nodeAt = (p: Pt, layer: string | null): AnyEnt[] =>
    [...near(p)].filter((it) => isNode(it.e) && (layer === null || it.layer === null || it.layer === layer) && Math.hypot(p[0] - (it.e.data as { x: number }).x, p[1] - (it.e.data as { y: number }).y) <= nodeR(it.e)).map((it) => it.e);

  // 隣を求める
  const linkAdj = new Map<string, string[]>();
  const link2 = (a: string, b: string) => { (linkAdj.get(a) ?? linkAdj.set(a, []).get(a)!).push(b); (linkAdj.get(b) ?? linkAdj.set(b, []).get(b)!).push(a); };
  for (const l of links) {
    if (l.kind !== 'link') continue;
    for (const end of [l.data.a, l.data.b]) {
      if (end.ref && store.get(end.ref)) link2(l.id, end.ref);
      else for (const n of nodeAt(endPos(store as BoardStore, end), null)) link2(l.id, n.id);
    }
  }
  const neighbours = (id: string): string[] => {
    const e = store.get(id);
    const out: string[] = [...(linkAdj.get(id) ?? [])];
    if (!e) return out;
    if (e.kind === 'trace') {
      for (const p of e.data.pts) {
        for (const it of near(p)) {
          if (it.e.id === id) continue;
          if (isNode(it.e)) {
            if ((it.layer === null || it.layer === e.data.layer) && Math.hypot(p[0] - it.e.data.x, p[1] - it.e.data.y) <= nodeR(it.e)) out.push(it.e.id);
          } else if (it.e.kind === 'trace' && it.e.data.layer === e.data.layer) {
            const Q = it.e.data.pts;
            for (let i = 0; i < Q.length; i++) {
              if (Math.hypot(p[0] - Q[i][0], p[1] - Q[i][1]) <= TOUCH || (i && distSeg(p, Q[i - 1], Q[i]) <= TOUCH)) { out.push(it.e.id); break; }
            }
          }
        }
      }
      // 相手の頂点がこちらの線分の上にある場合（T 字）
      const P = e.data.pts;
      for (let i = 1; i < P.length; i++) {
        for (const it of near([(P[i - 1][0] + P[i][0]) / 2, (P[i - 1][1] + P[i][1]) / 2])) {
          if (it.e.id === id || it.e.kind !== 'trace' || it.e.data.layer !== e.data.layer) continue;
          if (it.e.data.pts.some((q) => distSeg(q, P[i - 1], P[i]) <= TOUCH)) out.push(it.e.id);
        }
      }
    } else if (isNode(e)) {
      for (const it of near([e.data.x, e.data.y], nodeR(e))) {
        if (it.e.kind !== 'trace') continue;
        const layer = e.kind === 'pad' ? e.data.layer : null;
        if (layer !== null && it.layer !== layer) continue;
        if (it.e.data.pts.some((q) => Math.hypot(q[0] - e.data.x, q[1] - e.data.y) <= nodeR(e))) out.push(it.e.id);
      }
    }
    return out;
  };

  const seen = new Set<string>();
  const queue = start.filter((id) => store.get(id));
  for (const id of queue) seen.add(id);
  while (queue.length) {
    const id = queue.pop()!;
    if (!through(store.get(id)!)) continue;
    for (const n of neighbours(id)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
  }
  return seen;
}

/**
 * 配線をたどって着くピン・ビア（結線の端の候補）。at に近い順。
 * ビアの先や結線の先までは進まない。GND のような大きなネットで、離れた場所のピンまで候補に並ぶため。
 */
export function traceEndNodes(store: Pick<BoardStore, 'values' | 'get'>, trace: string, at: Pt): NodeEnt[] {
  const d = (n: NodeEnt) => Math.hypot(n.data.x - at[0], n.data.y - at[1]);
  return [...connectedIds(store, [trace], (e) => e.kind === 'trace')]
    .map((id) => store.get(id)).filter(isNode).sort((a, b) => d(a) - d(b));
}

/**
 * start とつながっている全体に、ネットを広げる（同じ transaction の中で）。
 * - 全体に 1 つだけネットがあれば、ネットの無いものに付ける
 * - 2 つ以上あれば、ask で統合するか聞く（しないなら、ネットの無いものには付けない＝どちらか決められないため）
 * 付けた数を返す。
 */
export function spreadNet(store: BoardStore, w: Writer, start: string[], ask: (a: string, b: string) => boolean = () => false): number {
  const comp = connectedIds(store, start);
  const nets = [...new Set([...comp].map((id) => netOf(store.get(id))).filter(Boolean))] as string[];
  if (!nets.length) return 0;
  let keep = nets[0];
  for (const other of nets.slice(1)) {
    const a = store.get(keep, 'net')?.data.name ?? '?', b = store.get(other, 'net')?.data.name ?? '?';
    if (!ask(a, b)) return 0;
    mergeNets(store, w, keep, other);
  }
  let n = 0;
  for (const id of comp) {
    const e = store.get(id);
    if (!e || e.kind === 'net' || netOf(e) === keep) continue;
    if (e.kind === 'trace' || e.kind === 'link' || e.kind === 'via' || e.kind === 'pad') { w.put(withNet(e, keep)); n++; }
  }
  pruneEmptyNets(store, w);
  return n;
}

import type { Pt } from '@pcb-tracer/shared';
import type { AnyEnt, Ent } from '../data/board-store';
import { dist } from './geom';
import { isNode, nodeRadius, type NodeEnt } from './model';

/*
 * ビア・ピンを動かしたときの、つながっている配線の追従。線の向きを保つことを優先する。
 *
 * 動いた点 A から出る線分 A–J について:
 * - 動きが線分と平行なら、線分を伸び縮みさせるだけで J は動かさない
 * - そうでなければ J を動かす。J から向きの違う線が出ていれば、その線の上を滑らせる（その線の先は動かない）。
 *   まっすぐ続いているか行き止まりなら、線分と直角の向きに A と同じだけ動かし、続きの線へ同じことを繰り返す
 * - J がほかのビア・ピンに着いていれば動かせないので、その手前に 45° の折れ点を足す
 * 先の点を追い越すところまで動かしたときは、その点に重ねて止める（それ以上は線の向きのほうを変える）。
 */

const JOINT = 0.6;
const TOUCH = 1.5;
const NODE_MIN_R = 6;
/** これより向きの差が小さい線は「まっすぐ続いている」とみなす（sin。約 10°）。ほぼ平行な線の上を滑らせると、遠くへ飛ぶため。 */
const PARALLEL = 0.17;
/** 水平・垂直・45° からこの範囲（約 5°）の線は、その向きの線として扱う。手でなぞった線の、わずかな傾きで隣の点が動かないように。 */
const SNAP = (5 * Math.PI) / 180;

const add = (a: Pt, b: Pt, k = 1): Pt => [a[0] + b[0] * k, a[1] + b[1] * k];
const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const dot = (a: Pt, b: Pt) => a[0] * b[0] + a[1] * b[1];
const cross = (a: Pt, b: Pt) => a[0] * b[1] - a[1] * b[0];

function direction(a: Pt, b: Pt): Pt {
  const t = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const o = Math.round(t / (Math.PI / 4)) * (Math.PI / 4);
  const r = Math.abs(t - o) <= SNAP ? o : t;
  return [Math.cos(r), Math.sin(r)];
}

/** 配線の頂点。 */
interface Vert { t: Ent<'trace'>; i: number }
/** 頂点 from から隣の頂点 to への線分。 */
interface Seg { t: Ent<'trace'>; from: number; to: number }

export interface Followed { traces: Ent<'trace'>[]; links: Ent<'link'>[] }

/** nodes を同じだけ動かすときの追従。返す関数に動かす量を渡すと、（動かす前から見て）変わる配線と結線を返す。 */
export function follower(ents: Iterable<AnyEnt>, nodes: NodeEnt[]): (d: Pt) => Followed {
  const all = [...ents];
  const byId = new Map(all.map((e) => [e.id, e]));
  const get = { get: (id: string) => byId.get(id) };
  const moving = new Set(nodes.map((n) => n.id));
  const traces = all.filter((e): e is Ent<'trace'> => e.kind === 'trace');
  const fixedNodes = all.filter(isNode).filter((n) => !moving.has(n.id));
  const links = all.filter((e): e is Ent<'link'> => e.kind === 'link');
  const pt = (v: Vert) => v.t.data.pts[v.i];
  const key = (t: Ent<'trace'>, i: number) => `${t.id}:${i}`;

  const inNode = (n: NodeEnt, t: Ent<'trace'>, p: Pt) =>
    (n.kind === 'via' || !n.data.layer || n.data.layer === t.data.layer)
    && !(n.data.net && t.data.net && n.data.net !== t.data.net)
    && dist(p, [n.data.x, n.data.y]) <= Math.max(NODE_MIN_R, nodeRadius(get, n));
  /** 動かないビア・ピン n に留まっている頂点か。丸の中に 2 点以上あれば中心に近いほう（手前の折れ点は動かしても離れない）。 */
  const holds = (n: NodeEnt, v: Vert) => {
    const c: Pt = [n.data.x, n.data.y];
    return inNode(n, v.t, pt(v)) && !v.t.data.pts.some((q) => dist(q, c) < dist(pt(v), c) - 1e-6);
  };
  /** 触れていればつながる相手か（同じ層で、別々のネットに分かれていない）。 */
  const joins = (a: Ent<'trace'>, b: Ent<'trace'>) => a.data.layer === b.data.layer && !(a.data.net && b.data.net && a.data.net !== b.data.net);
  const joint = (of: Ent<'trace'>, p: Pt): Vert[] =>
    traces.filter((t) => joins(of, t)).flatMap((t) => t.data.pts.flatMap((q, i) => (dist(p, q) < JOINT ? [{ t, i }] : [])));
  const segsAt = (vs: Vert[]): Seg[] => vs.flatMap(({ t, i }) => [i - 1, i + 1].filter((j) => t.data.pts[j] && dist(t.data.pts[i], t.data.pts[j]) >= JOINT).map((to) => ({ t, from: i, to })));

  const start = traces.flatMap((t) => t.data.pts.flatMap((p, i) => (nodes.some((n) => inNode(n, t, p)) ? [{ t, i }] : [])));

  return (d) => {
    const pos = new Map<string, Pt>();
    const bends = new Map<string, Pt>(); // `${trace}:${小さいほうの頂点番号}` の線分に足す折れ点
    const queue: Seg[] = [];
    const done = new Set<string>();
    const place = (vs: Vert[], at: (v: Vert) => Pt) => {
      const fresh = vs.filter((v) => !pos.has(key(v.t, v.i)));
      for (const v of fresh) pos.set(key(v.t, v.i), at(v));
      queue.push(...segsAt(fresh));
    };
    place(start, (v) => add(pt(v), d));

    while (queue.length) {
      const { t, from, to } = queue.shift()!;
      const sk = key(t, Math.min(from, to));
      if (done.has(sk)) continue;
      done.add(sk);
      if (pos.has(key(t, to))) continue;
      const A = t.data.pts[from], J = t.data.pts[to], A2 = pos.get(key(t, from))!;
      const delta = sub(A2, A);
      const u = direction(A, J), p = cross(u, delta);
      const js = joint(t, J);
      const fixed = js.some((v) => fixedNodes.some((n) => holds(n, v)));
      let J2 = J, elbow: Pt | null = null;
      if (Math.abs(p) > 1e-6) {
        if (fixed) {
          const along = dot(sub(J, A2), u), side = Math.abs(cross(u, sub(J, A2)));
          if (along > side && side > 1e-6) elbow = add(A2, u, along - side);
        } else {
          J2 = add(J, [-u[1], u[0]], p);
          // J で出会う、向きの違う線（ほかの配線の途中に着いているときは、その線も）
          const rays = segsAt(js).filter((s) => !(s.t === t && s.from === to && s.to === from)).map((s) => [s.t.data.pts[s.from], s.t.data.pts[s.to]] as [Pt, Pt]);
          for (const o of traces) {
            if (!joins(o, t)) continue;
            for (let i = 1; i < o.data.pts.length; i++) {
              const a = o.data.pts[i - 1], b = o.data.pts[i];
              if (dist(J, a) < JOINT || dist(J, b) < JOINT || (o === t && Math.min(from, to) === i - 1)) continue;
              if (onSegment(J, a, b)) rays.push([J, a], [J, b]);
            }
          }
          const turned = rays.map(([a, b]) => ({ w: direction(a, b), L: dist(a, b), end: b })).filter((r) => Math.abs(cross(u, r.w)) > PARALLEL)
            .sort((a, b) => Math.abs(cross(u, b.w)) - Math.abs(cross(u, a.w)));
          if (turned.length) {
            const w = turned[0].w, s = p / cross(u, w);
            J2 = add(J, w, s);
            const over = turned.find((r) => dot(r.w, w) * Math.sign(s) > 0.98 && Math.abs(s) > r.L);
            if (over) J2 = over.end;
          }
        }
      }
      // A が J を追い越したら、線分をつぶして A に重ねる
      if (!fixed && dot(sub(J2, A2), sub(J, A)) < -1e-6) J2 = A2;
      if (elbow) bends.set(sk, elbow);
      if (dist(J2, J) > 1e-6) place(js, () => J2);

      // この線分の途中から出ている枝は、動いた線の上に着け直す
      const E = elbow ?? J2;
      if (Math.abs(p) <= 1e-6) continue;
      for (const o of traces) {
        if (o === t || !joins(o, t)) continue;
        o.data.pts.forEach((q, i) => {
          if (pos.has(key(o, i)) || dist(q, A) < JOINT || dist(q, J) < JOINT || !onSegment(q, A, J)) return;
          const qs = joint(o, q);
          if (qs.some((v) => fixedNodes.some((n) => holds(n, v)))) return;
          const L = sub(E, A2);
          const w = segsAt(qs).map((s) => direction(s.t.data.pts[s.from], s.t.data.pts[s.to])).filter((x) => Math.abs(cross(u, x)) > PARALLEL)
            .sort((a, b) => Math.abs(cross(u, b)) - Math.abs(cross(u, a)))[0];
          let k = dist(q, A) / dist(J, A);
          if (w && Math.abs(cross(L, w)) > 1e-9) k = cross(sub(q, A2), w) / cross(L, w);
          const q2 = add(A2, L, Math.min(1, Math.max(0, k)));
          place(qs, () => q2);
        });
      }
    }

    // 頂点が増減するので、頂点番号で配線を指している結線の端も直す
    const index = new Map<string, Map<number, number>>();
    const outT: Ent<'trace'>[] = [];
    for (const t of traces) {
      const P = t.data.pts;
      if (!P.some((_, i) => pos.has(key(t, i)) || bends.has(key(t, i)))) continue;
      const pts: Pt[] = [], idx = new Map<number, number>();
      let left = P.length;
      P.forEach((q, i) => {
        const n = pos.get(key(t, i)) ?? q;
        const v: Pt = pos.has(key(t, i)) ? round(n) : n;
        const prev = pts[pts.length - 1];
        // 重なってつぶれた頂点は除く（もともと重なっていたものと、2 点の配線は残す）
        if (prev && i && dist(prev, v) < 0.05 && dist(P[i - 1], q) >= 0.05 && pts.length + left > 2) idx.set(i, pts.length - 1);
        else { idx.set(i, pts.length); pts.push(v); }
        left--;
        const b = bends.get(key(t, i));
        if (b) pts.push(round(b));
      });
      index.set(t.id, idx);
      outT.push({ ...t, data: { ...t.data, pts } });
    }
    const outL = links.flatMap((l) => {
      const fix = (e: Ent<'link'>['data']['a']) => {
        const to = e.ref && e.vtx !== null ? index.get(e.ref)?.get(e.vtx) : undefined;
        return to === undefined || to === e.vtx ? e : { ...e, vtx: to };
      };
      const a = fix(l.data.a), b = fix(l.data.b);
      return a === l.data.a && b === l.data.b ? [] : [{ ...l, data: { ...l.data, a, b } }];
    });
    return { traces: outT, links: outL };
  };
}

const round = (p: Pt): Pt => [+p[0].toFixed(2), +p[1].toFixed(2)];

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  const v = sub(b, a), L = dot(v, v);
  if (!L) return false;
  const k = dot(sub(p, a), v) / L;
  return k > 0 && k < 1 && dist(p, add(a, v, k)) <= TOUCH;
}

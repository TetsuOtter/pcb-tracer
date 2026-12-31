import type { Pt } from './model';

/**
 * 配線の折れ線を、水平・垂直・45° の線分にそろえる（基板の配線は基本この 8 方向）。
 * - 両端（ピン・ビアに着いている点）は動かさない
 * - 各線分は、向きを近い 8 方向に変え、元の線分の中点（端の線分は端点）を通る直線に置き直す。
 *   折れ点は隣り合う直線の交点。同じ向きになった隣どうしは 1 本にまとめる
 * - 元の向きが 8 方向から maxAngleDeg より離れた線分は、本当にその角度の配線かもしれないので触らない
 * - 1 本の直線で両端の向きが合わないときは、45° と水平・垂直の 2 本（くの字）に分ける
 * - どれかの点が maxMove（基板の座標）より動くなら、写真から外れるおそれがあるので何も変えない
 *
 * cli/pcbt.mjs に同じ処理の写しがある（CLI は依存なしの 1 ファイルで配るため）。変えるときは両方直す。
 */
export function octilinear(pts: Pt[], opts: { maxAngleDeg?: number; maxMove?: number } = {}): { pts: Pt[]; changed: boolean } {
  const maxA = ((opts.maxAngleDeg ?? 15) * Math.PI) / 180;
  const maxMove = opts.maxMove ?? 4;
  const same = { pts, changed: false };
  if (pts.length < 2) return same;
  // 重なった点を除く
  const P: Pt[] = [pts[0]];
  for (const p of pts.slice(1)) if (Math.hypot(p[0] - P[P.length - 1][0], p[1] - P[P.length - 1][1]) > 0.3) P.push(p);
  if (P.length < 2) return same;
  const n = P.length - 1;
  const step = Math.PI / 4;
  const dirs: Array<Pt | null> = [];
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(P[i + 1][1] - P[i][1], P[i + 1][0] - P[i][0]);
    const s = Math.round(a / step) * step;
    dirs.push(Math.abs(a - s) <= maxA ? [Math.cos(s), Math.sin(s)] : null);
  }
  const out = n === 1 ? dogleg(P[0], P[1], dirs[0]) : snapChain(P, dirs);
  if (!out) return same;
  // 各点が元の折れ線からどれだけ離れたか（元の点の対応が崩れるので、折れ線までの距離で見る）
  for (const q of out) if (distToPolyline(q, P) > maxMove) return same;
  for (const q of P) if (distToPolyline(q, out) > maxMove) return same;
  const r = out.map((q) => [round1(q[0]), round1(q[1])] as Pt);
  const changed = r.length !== pts.length || r.some((q, i) => q[0] !== pts[i][0] || q[1] !== pts[i][1]);
  return { pts: changed ? r : pts, changed };
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const cross = (a: Pt, b: Pt) => a[0] * b[1] - a[1] * b[0];

function snapChain(P: Pt[], dirs: Array<Pt | null>): Pt[] | null {
  const n = P.length - 1;
  // 同じ向きになった隣の線分をまとめる
  const segs: Array<{ dir: Pt | null; from: number; to: number }> = [];
  for (let i = 0; i < n; i++) {
    const last = segs[segs.length - 1];
    if (last && last.dir && dirs[i] && Math.abs(cross(last.dir, dirs[i]!)) < 1e-9 && last.dir[0] * dirs[i]![0] + last.dir[1] * dirs[i]![1] > 0) last.to = i + 1;
    else segs.push({ dir: dirs[i], from: i, to: i + 1 });
  }
  const m = segs.length;
  if (m === 1) return segs[0].dir ? dogleg(P[0], P[n], segs[0].dir) : null;
  // 端・触らない線分に接する点は固定。両端とも固定で向きが合わない線分は、触らないことにする（落ち着くまで）。
  const fixedFrom = (k: number) => k === 0 || !segs[k - 1].dir;
  const fixedTo = (k: number) => k === m - 1 || !segs[k + 1].dir;
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 0; k < m; k++) {
      const s = segs[k];
      if (!s.dir || !fixedFrom(k) || !fixedTo(k)) continue;
      const v: Pt = [P[s.to][0] - P[s.from][0], P[s.to][1] - P[s.from][1]];
      if (Math.abs(cross(v, s.dir)) / Math.max(1e-9, Math.hypot(v[0], v[1])) > 0.02) { s.dir = null; changed = true; }
    }
  }
  // 各線分が通る点：固定の端があればそこ、なければ元の点の中点
  const anchor = (k: number): Pt => {
    const s = segs[k];
    if (fixedFrom(k)) return P[s.from];
    if (fixedTo(k)) return P[s.to];
    let x = 0, y = 0;
    for (let i = s.from; i <= s.to; i++) { x += P[i][0]; y += P[i][1]; }
    return [x / (s.to - s.from + 1), y / (s.to - s.from + 1)];
  };
  const out: Pt[] = [P[0]];
  for (let k = 0; k < m - 1; k++) {
    const a = segs[k], b = segs[k + 1];
    if (!a.dir || !b.dir) { out.push(P[a.to]); continue; }
    const pa = anchor(k), pb = anchor(k + 1);
    const d = cross(a.dir, b.dir);
    if (Math.abs(d) < 1e-9) return null;
    const t = cross([pb[0] - pa[0], pb[1] - pa[1]], b.dir) / d;
    out.push([pa[0] + a.dir[0] * t, pa[1] + a.dir[1] * t]);
  }
  out.push(P[n]);
  // 交点の取り方しだいで向きが逆になる（短い線分が消える）ことがあるので確かめる
  for (let k = 0; k < m; k++) {
    const s = segs[k];
    if (!s.dir) continue;
    const v: Pt = [out[k + 1][0] - out[k][0], out[k + 1][1] - out[k][1]];
    const len = Math.hypot(v[0], v[1]);
    if (len < 0.3) continue;
    if (Math.abs(cross(v, s.dir)) / len > 0.02 || v[0] * s.dir[0] + v[1] * s.dir[1] < 0) return null;
  }
  return out;
}

/** 2 点を 8 方向の 1 本か、45° と水平・垂直の 2 本でつなぐ。元の線に近い方を選ぶ。 */
function dogleg(a: Pt, b: Pt, dir: Pt | null): Pt[] | null {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (dir && Math.abs(cross([dx, dy], dir)) < 0.05) return [a, b];
  const ax = Math.abs(dx), ay = Math.abs(dy), sx = Math.sign(dx), sy = Math.sign(dy);
  const diag = Math.min(ax, ay);
  // 斜めを先に／まっすぐを先に の 2 通り
  const c1: Pt = [a[0] + sx * diag, a[1] + sy * diag];
  const c2: Pt = [b[0] - sx * diag, b[1] - sy * diag];
  const dev = (c: Pt) => distToPolyline(c, [a, b]);
  return [a, dev(c1) <= dev(c2) ? c1 : c2, b];
}

function distToPolyline(p: Pt, P: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const L = vx * vx + vy * vy;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L)) : 0;
    best = Math.min(best, Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t));
  }
  return P.length === 1 ? Math.hypot(p[0] - P[0][0], p[1] - P[0][1]) : best;
}

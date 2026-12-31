import type { Mat3, Pt } from '@pcb-tracer/shared';

export const I3 = (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function mul(a: Mat3, b: Mat3): Mat3 {
  const r = new Array(9);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return r;
}

export function inv(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

export function apply(m: Mat3, x: number, y: number): Pt {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
}

export const normalize = (m: Mat3): Mat3 => m.map((v) => v / m[8]);
export const translate = (tx: number, ty: number): Mat3 => [1, 0, tx, 0, 1, ty, 0, 0, 1];
export const scale = (s: number): Mat3 => [s, 0, 0, 0, s, 0, 0, 0, 1];
export const rotate = (a: number): Mat3 => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];
export const MIRROR_X: Mat3 = [-1, 0, 0, 0, 1, 0, 0, 0, 1];

/** 点 c を中心に変換 t を掛ける。 */
export function about(c: Pt, t: Mat3): Mat3 {
  return mul(translate(c[0], c[1]), mul(t, translate(-c[0], -c[1])));
}

export const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** 線分 ab 上で p に最も近い点と、その位置 t（0〜1）。 */
export function projectOnSegment(p: Pt, a: Pt, b: Pt): { pt: Pt; t: number } {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
  let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return { pt: [a[0] + t * dx, a[1] + t * dy], t };
}

export function constrain45(a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const L = Math.hypot(dx, dy);
  return [a[0] + L * Math.cos(ang), a[1] + L * Math.sin(ang)];
}

/* ---------- 対応点からの変換推定 ---------- */

function solveLeastSquares(A: number[][], b: number[]): number[] | null {
  const n = A[0].length;
  const N = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  for (let r = 0; r < A.length; r++)
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) N[i][j] += A[r][i] * A[r][j];
      N[i][n] += A[r][i] * b[r];
    }
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(N[r][c]) > Math.abs(N[p][c])) p = r;
    [N[c], N[p]] = [N[p], N[c]];
    if (Math.abs(N[c][c]) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = N[r][c] / N[c][c];
      for (let k = c; k <= n; k++) N[r][k] -= f * N[c][k];
    }
  }
  return N.map((row, i) => row[n] / row[i]);
}

/** 数値条件を良くするため、重心を原点・平均距離を √2 にそろえる（Hartley 正規化）。 */
function normalizer(pts: Pt[]): Mat3 {
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= pts.length; my /= pts.length;
  let d = 0;
  for (const p of pts) d += Math.hypot(p[0] - mx, p[1] - my);
  d = d / pts.length || 1;
  const s = Math.SQRT2 / d;
  return [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1];
}

export type FitMode = 'auto' | 'sim' | 'affine' | 'homo';

export function resolveMode(mode: FitMode, n: number): Exclude<FitMode, 'auto'> {
  let m: FitMode = mode === 'auto' ? (n >= 4 ? 'homo' : 'sim') : mode;
  if (m === 'homo' && n < 4) m = n >= 3 ? 'affine' : 'sim';
  if (m === 'affine' && n < 3) m = 'sim';
  return m as Exclude<FitMode, 'auto'>;
}

/**
 * src（写真の画素）→ dst（基板座標）の変換を最小二乗で求める。
 * mirrored のとき相似変換は鏡映込みで解く（相似変換の式は鏡映を表せないため）。
 */
export function fitTransform(src: Pt[], dst: Pt[], mode: FitMode, mirrored = false): Mat3 | null {
  const n = src.length;
  if (n < 2) return null;
  const m = resolveMode(mode, n);
  if (m === 'sim' && mirrored) {
    const H = fitTransform(src.map((p) => [-p[0], p[1]] as Pt), dst, 'sim', false);
    return H && mul(H, MIRROR_X);
  }
  const Ts = normalizer(src), Td = normalizer(dst);
  const s = src.map((p) => apply(Ts, p[0], p[1]));
  const d = dst.map((p) => apply(Td, p[0], p[1]));
  const A: number[][] = [], b: number[] = [];
  let Hn: Mat3;
  if (m === 'sim') {
    s.forEach((p, i) => {
      A.push([p[0], -p[1], 1, 0]); b.push(d[i][0]);
      A.push([p[1], p[0], 0, 1]); b.push(d[i][1]);
    });
    const h = solveLeastSquares(A, b);
    if (!h) return null;
    Hn = [h[0], -h[1], h[2], h[1], h[0], h[3], 0, 0, 1];
  } else if (m === 'affine') {
    s.forEach((p, i) => {
      A.push([p[0], p[1], 1, 0, 0, 0]); b.push(d[i][0]);
      A.push([0, 0, 0, p[0], p[1], 1]); b.push(d[i][1]);
    });
    const h = solveLeastSquares(A, b);
    if (!h) return null;
    Hn = [...h, 0, 0, 1];
  } else {
    s.forEach((p, i) => {
      const [x, y] = p, [u, v] = d[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    });
    const h = solveLeastSquares(A, b);
    if (!h) return null;
    Hn = [...h, 1];
  }
  return normalize(mul(inv(Td), mul(Hn, Ts)));
}

/** CSS の matrix3d（列優先 4x4）に直す。transform-origin は 0 0 前提。 */
export function toCssMatrix3d(m: Mat3): string {
  const n = normalize(m);
  return `matrix3d(${n[0]},${n[3]},0,${n[6]},${n[1]},${n[4]},0,${n[7]},0,0,1,0,${n[2]},${n[5]},0,${n[8]})`;
}

export function bbox(pts: Pt[]): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
}

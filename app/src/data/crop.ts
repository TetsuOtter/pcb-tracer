/**
 * 写真から基板の範囲を推定する（切り抜きの初期値。最後は人が調整する）。
 *
 * 基板はレジストの色（緑・青・赤など）がほぼ一様なので、写真の中央付近でいちばん多い色相を基板の色とみなし、
 * その色の画素のつながりのうち中央にかかる最大のものを囲む。部品や文字で穴が空いても外接矩形には影響しない。
 * 学習済みモデルを使わないのは、依存を増やさずブラウザ（iPad 含む）ですぐ動かすため。
 */

export interface Rect { x: number; y: number; w: number; h: number }

/** 解析用に縮める大きさ（長辺）。基板の外形を掴むには十分で、iPad でも数十 ms で終わる。 */
export const DETECT_SIZE = 400;
const HUE_BINS = 36;

function hsv(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 0) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, mx ? d / mx : 0, mx / 255];
}

/**
 * rgba: 縮小した画像の画素（RGBA）。戻り値はその縮小画像の座標。見つからなければ null。
 */
export function detectBoardRect(rgba: Uint8ClampedArray, w: number, h: number): Rect | null {
  const n = w * h;
  const H = new Float32Array(n), S = new Float32Array(n), V = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [hh, ss, vv] = hsv(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    H[i] = hh; S[i] = ss; V[i] = vv;
  }
  // 中央（縦横 4 割）で、鮮やかな画素の色相のヒストグラム
  const hist = new Float32Array(HUE_BINS);
  const cx0 = Math.floor(w * 0.3), cx1 = Math.ceil(w * 0.7), cy0 = Math.floor(h * 0.3), cy1 = Math.ceil(h * 0.7);
  for (let y = cy0; y < cy1; y++)
    for (let x = cx0; x < cx1; x++) {
      const i = y * w + x;
      if (S[i] > 0.25 && V[i] > 0.12) hist[Math.floor(H[i] / (360 / HUE_BINS)) % HUE_BINS] += 1;
    }
  const total = hist.reduce((a, b) => a + b, 0);
  if (total < (cx1 - cx0) * (cy1 - cy0) * 0.1) return null; // 中央に鮮やかな色がほとんどない（黒い基板など）
  // 中央でいちばん多い色が基板とは限らない（電源モジュールのラベルなど）。上位の色相それぞれで基板らしい塊を探し、
  // いちばん面積の大きいものを採る。
  const peaks: number[] = [];
  const score = (k: number) => hist[k] + hist[(k + 1) % HUE_BINS];
  const order = [...Array(HUE_BINS).keys()].sort((a, b) => score(b) - score(a));
  for (const k of order) {
    if (peaks.length >= 3 || score(k) < total * 0.08) break;
    if (peaks.every((p) => Math.min((k - p + HUE_BINS) % HUE_BINS, (p - k + HUE_BINS) % HUE_BINS) > 2)) peaks.push(k);
  }
  let best: Comp | null = null;
  for (const k of peaks) {
    const c = largestCenterComponent(H, S, V, w, h, (k + 1) * (360 / HUE_BINS), [cx0, cx1, cy0, cy1]);
    if (c && (!best || c.area > best.area)) best = c;
  }
  if (!best || best.area < n * 0.05) return null;
  return { x: best.x0, y: best.y0, w: best.x1 - best.x0 + 1, h: best.y1 - best.y0 + 1 };
}

interface Comp { area: number; center: number; x0: number; y0: number; x1: number; y1: number }

/** 色相 hue の近くの画素のつながりのうち、中央にかかる最大のもの。 */
function largestCenterComponent(H: Float32Array, S: Float32Array, V: Float32Array, w: number, h: number, hue: number, [cx0, cx1, cy0, cy1]: number[]): Comp | null {
  const n = w * h;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const dh = Math.abs(((H[i] - hue + 540) % 360) - 180);
    mask[i] = dh < 22 && S[i] > 0.18 && V[i] > 0.08 ? 1 : 0;
  }
  // 細い配線や文字で途切れた部分をつなぐため、1 画素ふくらませる
  const fat = new Uint8Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h) fat[yy * w + xx] = 1;
        }
    }
  const seen = new Uint8Array(n);
  const stack: number[] = [];
  const comps: Comp[] = [];
  for (let s = 0; s < n; s++) {
    if (!fat[s] || seen[s]) continue;
    const c: Comp = { area: 0, center: 0, x0: w, y0: h, x1: 0, y1: 0 };
    seen[s] = 1;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w, y = (i - x) / w;
      if (mask[i]) c.area++;
      if (x >= cx0 && x < cx1 && y >= cy0 && y < cy1) c.center++;
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of nb) if (j >= 0 && fat[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
    }
    comps.push(c);
  }
  let best: Comp | null = null;
  for (const c of comps) if (c.center > 0 && (!best || c.area > best.area)) best = c;
  if (!best) return null;
  // 部品の列やコネクタで基板の色が分断されることがある。近くにある同じ色の大きな塊は同じ基板とみなしてまとめる
  // （基板を切り落とすより、余分を残すほうが害が小さい）。
  const pad = Math.max(w, h) * 0.03;
  const merged = { ...best };
  let grew = true;
  const used = new Set<Comp>([best]);
  while (grew) {
    grew = false;
    for (const c of comps) {
      if (used.has(c) || c.area < best.area * 0.1) continue;
      if (c.x1 < merged.x0 - pad || c.x0 > merged.x1 + pad || c.y1 < merged.y0 - pad || c.y0 > merged.y1 + pad) continue;
      used.add(c);
      merged.area += c.area;
      merged.x0 = Math.min(merged.x0, c.x0); merged.y0 = Math.min(merged.y0, c.y0);
      merged.x1 = Math.max(merged.x1, c.x1); merged.y1 = Math.max(merged.y1, c.y1);
      grew = true;
    }
  }
  return merged;
}

/** 縮小画像での矩形を元画像の画素に戻し、少し余白を付ける（端の部品やネジ穴を切らないため）。 */
export function expandRect(r: Rect, scale: number, imgW: number, imgH: number, margin = 0.03): Rect {
  const m = Math.max(imgW, imgH) * margin;
  const x0 = Math.max(0, Math.floor(r.x / scale - m)), y0 = Math.max(0, Math.floor(r.y / scale - m));
  const x1 = Math.min(imgW, Math.ceil((r.x + r.w) / scale + m)), y1 = Math.min(imgH, Math.ceil((r.y + r.h) / scale + m));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 写真から基板の範囲を推定する。見つからなければ写真全体。 */
export async function detectBoard(bmp: ImageBitmap): Promise<Rect> {
  const full: Rect = { x: 0, y: 0, w: bmp.width, h: bmp.height };
  const s = Math.min(1, DETECT_SIZE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = cv.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!g) return full;
  g.drawImage(bmp, 0, 0, w, h);
  const r = detectBoardRect(g.getImageData(0, 0, w, h).data, w, h);
  return r ? expandRect(r, s, bmp.width, bmp.height) : full;
}

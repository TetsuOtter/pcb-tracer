import type { Rect } from './crop';
/**
 * アップロード前の写真の再圧縮。解像度はそのまま（細い配線を読むため）、WebP の高画質で符号化し直して容量を減らす。
 * 小さくならなければ元のファイルを使う。
 */

/** iOS Safari の canvas は約 16.7M 画素を超えると描けない。超える写真だけ、この面積に収まるよう僅かに縮める。 */
export const MAX_CANVAS_PIXELS = 16_777_216;
/**
 * 目標の容量。この大きさに収まる、いちばん高い WebP の品質を探す。
 * 品質の下限は 0.6：2 倍に拡大しても、ロゴの下の細い平行配線（0.3 mm 間隔程度）が 1 本ずつ見分けられる（PF 表示器の写真で確認）。
 * 一眼の写真は 0.8 前後で 1 MB を切る。スマホの写真はノイズが多く、0.6 でも 1 MB を少し超えることがある（その場合は 0.6 のまま）。
 */
export const TARGET_BYTES = 1_000_000;
export const WEBP_QUALITY_MAX = 0.9;
export const WEBP_QUALITY_MIN = 0.6;
const JPEG_QUALITY = 0.92;
/** 再圧縮しても元の 9 割より大きければ、元のファイルを使う（画質を落としてまで減らす意味がない）。 */
const KEEP_RATIO = 0.9;

export interface Compressed {
  blob: Blob;
  w: number;
  h: number;
  /** 元画像に対する縮小率（1 = 等倍）。位置合わせの行列を直すのに使う。 */
  scale: number;
  /** 切り抜いた左上（元画像の画素）。切り抜かなければ [0, 0]。 */
  offset: [number, number];
  /** 元の容量と、圧縮後の容量（表示用）。 */
  before: number;
  after: number;
}

export function fitScale(w: number, h: number, maxPixels = MAX_CANVAS_PIXELS): number {
  return w * h <= maxPixels ? 1 : Math.sqrt(maxPixels / (w * h));
}

/** crop は元画像（EXIF の向きを反映した後）の画素での切り抜き範囲。 */
export async function compressImage(file: Blob, crop?: Rect, bitmap?: ImageBitmap): Promise<Compressed> {
  // EXIF の向きを画素に焼き込む（表示側の <img> と同じ向きにそろえる）。
  const bmp = bitmap ?? await createImageBitmap(file, { imageOrientation: 'from-image' });
  const full = !crop || (crop.x <= 0 && crop.y <= 0 && crop.w >= bmp.width && crop.h >= bmp.height);
  const c: Rect = full ? { x: 0, y: 0, w: bmp.width, h: bmp.height } : crop!;
  const offset: [number, number] = [c.x, c.y];
  const w0 = c.w, h0 = c.h;
  const scale = fitScale(w0, h0);
  const w = Math.round(w0 * scale), h = Math.round(h0 * scale);
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) { if (!bitmap) bmp.close(); return { blob: file, w: bmp.width, h: bmp.height, scale: 1, offset: [0, 0], before: file.size, after: file.size }; }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, c.x, c.y, c.w, c.h, 0, 0, w, h);
  const W0 = bmp.width, H0 = bmp.height;
  if (!bitmap) bmp.close();
  let out = await encodeToTarget(canvas);
  // WebP で符号化できないブラウザ（PNG が返る）では JPEG にする。
  if (!out) out = await encode(canvas, 'image/jpeg', JPEG_QUALITY);
  if (out && (!full || scale < 1 || out.size < file.size * KEEP_RATIO)) return { blob: out, w, h, scale, offset, before: file.size, after: out.size };
  return { blob: file, w: W0, h: H0, scale: 1, offset: [0, 0], before: file.size, after: file.size };
}

/** 目標の容量に収まる、いちばん高い品質を二分探索で探す（符号化は最大 4 回）。 */
async function encodeToTarget(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Blob | null> {
  const hi = await encode(canvas, 'image/webp', WEBP_QUALITY_MAX);
  if (!hi || hi.type !== 'image/webp') return null;
  if (hi.size <= TARGET_BYTES) return hi;
  let lo = WEBP_QUALITY_MIN, top = WEBP_QUALITY_MAX;
  let best = await encode(canvas, 'image/webp', lo);
  if (!best || best.size > TARGET_BYTES) return best;
  for (let i = 0; i < 2; i++) {
    const q = (lo + top) / 2;
    const b = await encode(canvas, 'image/webp', q);
    if (b && b.size <= TARGET_BYTES) { best = b; lo = q; } else top = q;
  }
  return best;
}

async function encode(canvas: OffscreenCanvas | HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  try {
    if ('convertToBlob' in canvas) return await canvas.convertToBlob({ type, quality });
    return await new Promise((res) => (canvas as HTMLCanvasElement).toBlob(res, type, quality));
  } catch {
    return null;
  }
}

/** 縮小した写真に合わせて、写真の画素 → 基板座標 の行列を直す（H · diag(1/s)）。 */
export function rescaleH(H: number[], scale: number): number[] {
  if (scale === 1) return H;
  const k = 1 / scale;
  return [H[0] * k, H[1] * k, H[2], H[3] * k, H[4] * k, H[5], H[6] * k, H[7] * k, H[8]];
}

/**
 * 切り抜き・縮小した写真に合わせて行列を直す。新しい画素 q と元の画素 p の関係は p = offset + q / scale なので、
 * H' = H · T(offset) · diag(1/scale)。
 */
export function adjustH(H: number[], offset: [number, number], scale: number): number[] {
  const [ox, oy] = offset;
  const t = [H[0], H[1], H[0] * ox + H[1] * oy + H[2], H[3], H[4], H[3] * ox + H[4] * oy + H[5], H[6], H[7], H[6] * ox + H[7] * oy + H[8]];
  return rescaleH(t, scale);
}

/** 位置合わせの対応点（写真の画素）を、切り抜き・縮小後の画素に直す。 */
export function adjustPx(p: [number, number], offset: [number, number], scale: number): [number, number] {
  return [(p[0] - offset[0]) * scale, (p[1] - offset[1]) * scale];
}

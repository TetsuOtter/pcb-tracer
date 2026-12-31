import { CONFIDENCES, type EntityKind, type Layer } from './model';
import { LIMITS } from './api';

const KINDS: EntityKind[] = ['net', 'photo', 'trace', 'via', 'pad', 'link', 'component', 'note'];

export function isEntityKind(k: unknown): k is EntityKind {
  return typeof k === 'string' && (KINDS as string[]).includes(k);
}

/** entity の id は英数・ハイフン・アンダースコアで 1〜64 文字（Table の RowKey に使う）。 */
export function isValidId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function validateLayers(layers: unknown): string | null {
  if (!Array.isArray(layers) || layers.length < 1 || layers.length > LIMITS.maxLayers) return 'layers の数が不正です';
  const ids = new Set<string>();
  for (const l of layers as Layer[]) {
    if (!l || !isValidId(l.id) || typeof l.name !== 'string' || !['top', 'bottom', 'inner'].includes(l.side))
      return 'layer の形式が不正です';
    if (ids.has(l.id)) return 'layer id が重複しています';
    ids.add(l.id);
  }
  return null;
}

/** 形の最低限の検査（中身の意味は見ない）。サーバは保存前にこれを通す。 */
export function validateEntityData(kind: EntityKind, data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'data がオブジェクトではありません';
  const json = JSON.stringify(data);
  if (new TextEncoder().encode(json).length > LIMITS.maxEntityJsonBytes) return 'data が大きすぎます';
  const d = data as Record<string, unknown>;
  const isPt = (p: unknown) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v));
  switch (kind) {
    case 'net':
      if (typeof d.name !== 'string' || typeof d.color !== 'string') return 'net の形式が不正です';
      if (d.conf !== undefined && !(CONFIDENCES as readonly string[]).includes(d.conf as string)) return 'conf が不正です';
      return null;
    case 'photo':
      if (typeof d.blobKey !== 'string' || !Array.isArray(d.H) || d.H.length !== 9) return 'photo の形式が不正です';
      return null;
    case 'trace':
      if (!Array.isArray(d.pts) || d.pts.length < 2 || !d.pts.every(isPt)) return 'trace の形式が不正です';
      return null;
    case 'via':
    case 'pad':
      if (typeof d.x !== 'number' || typeof d.y !== 'number') return `${kind} の形式が不正です`;
      return null;
    case 'link': {
      const a = d.a as { pt?: unknown } | undefined, b = d.b as { pt?: unknown } | undefined;
      if (!a || !b || !isPt(a.pt) || !isPt(b.pt)) return 'link の形式が不正です';
      return null;
    }
    case 'component':
      if (typeof d.ref !== 'string' || !d.footprint || !d.place) return 'component の形式が不正です';
      return null;
    case 'note':
      if (!isPt(d.at) || typeof d.text !== 'string' || typeof d.author !== 'string') return 'note の形式が不正です';
      if (d.text.length > LIMITS.noteText) return `メモは ${LIMITS.noteText} 文字までです`;
      return null;
  }
}

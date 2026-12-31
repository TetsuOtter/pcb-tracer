import type { AnyEntity, Layer, PhotoData } from '@pcb-tracer/shared';
import type { DataSource } from './source';
import { adjustH, adjustPx, compressImage } from './compress';
import { detectBoard, type Rect } from './crop';

/**
 * プロジェクトの持ち運び用 JSON。写真は JSON に入れず、ファイル名で対応させる
 * （photo の blobKey を "file:<ファイル名>" にする）。取り込み時に同名の画像ファイルを一緒に選ぶ。
 */
export interface Bundle {
  format: 'pcb-tracer-bundle';
  version: 1;
  project: { name: string };
  boards: Array<{ name: string; layers: Layer[]; entities: Array<Pick<AnyEntity, 'id' | 'kind' | 'data'>> }>;
}

export async function importBundle(src: DataSource, files: File[], progress: (s: string) => void, opts: { autoCrop: boolean } = { autoCrop: true }): Promise<string> {
  const jsonFile = files.find((f) => f.name.endsWith('.json'));
  if (!jsonFile) throw new Error('bundle の JSON ファイルが選ばれていません');
  const b = JSON.parse(await jsonFile.text()) as Bundle;
  if (b.format !== 'pcb-tracer-bundle') throw new Error('PCB Tracer の bundle ではありません');
  const images = new Map(files.filter((f) => f !== jsonFile).map((f) => [f.name, f]));
  const missing: string[] = [];
  for (const bd of b.boards)
    for (const e of bd.entities)
      if (e.kind === 'photo') {
        const name = (e.data as PhotoData).blobKey.replace(/^file:/, '');
        if (!images.has(name)) missing.push(name);
      }
  if (missing.length) throw new Error(`写真ファイルが足りません: ${missing.join(', ')}`);

  const proj = await src.createProject(b.project.name);
  for (const bd of b.boards) {
    progress(`基板「${bd.name}」を作成中…`);
    const board = await src.createBoard(proj.id, bd.name, bd.layers);
    const ents = [...bd.entities];
    let i = 0;
    for (const e of ents) {
      if (e.kind !== 'photo') continue;
      const d = e.data as PhotoData;
      const file = images.get(d.blobKey.replace(/^file:/, ''))!;
      progress(`写真を圧縮中 (${++i}) ${file.name}`);
      let crop: Rect | undefined, bmp: ImageBitmap | undefined;
      if (opts.autoCrop) {
        bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        crop = await detectBoard(bmp);
      }
      const c = await compressImage(file, crop, bmp);
      bmp?.close();
      // 切り抜き・縮小したときは、位置合わせ（写真の画素座標）を新しい画素に直す。
      d.H = adjustH(d.H, c.offset, c.scale);
      d.pairs = d.pairs.map((p) => ({ ...p, px: adjustPx(p.px, c.offset, c.scale) }));
      d.w = c.w; d.h = c.h;
      progress(`写真をアップロード中 (${i}) ${file.name}（${(c.before / 1048576).toFixed(1)} → ${(c.after / 1048576).toFixed(1)} MB）`);
      d.blobKey = await src.uploadPhoto(proj.id, board.id, e.id, c.blob);
    }
    for (let k = 0; k < ents.length; k += 100) {
      progress(`基板「${bd.name}」のデータを保存中…`);
      await src.changes(proj.id, board.id, { upserts: ents.slice(k, k + 100) as never, deletes: [] });
    }
  }
  return proj.id;
}

export async function exportBundle(src: DataSource, projectId: string): Promise<Bundle> {
  const p = await src.getProject(projectId);
  const boards: Bundle['boards'] = [];
  for (const bd of p.boards) {
    const r = await src.entities(projectId, bd.id);
    boards.push({
      name: bd.name,
      layers: bd.layers,
      entities: r.entities.map((e) => {
        if (e.kind === 'photo') return { id: e.id, kind: e.kind, data: { ...e.data, blobKey: `file:${safeName(e.data.name)}` } };
        return { id: e.id, kind: e.kind, data: e.data };
      }),
    });
  }
  return { format: 'pcb-tracer-bundle', version: 1, project: { name: p.name }, boards };
}

/** 書き出し時の写真ファイル名（拡張子がなければ .jpg を付ける）。 */
export function safeName(name: string) {
  const n = name.replace(/[\\/:*?"<>|]/g, '_');
  return /\.(jpe?g|png|webp|heic)$/i.test(n) ? n : n + '.jpg';
}

export function download(name: string, data: BlobPart, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

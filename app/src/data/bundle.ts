import type { AnyEntity, ComponentData, Layer, PhotoData } from '@pcb-tracer/shared';
import { newId } from './ids';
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

export interface Progress {
  label: string;
  done: number;
  total: number;
}
type OnProgress = (p: Progress) => void;

const CHUNK = 100;

function parseBundleFiles(files: File[]) {
  const jsonFile = files.find((f) => f.name.toLowerCase().endsWith('.json'));
  if (!jsonFile) throw new Error('bundle の JSON ファイルが選ばれていません');
  const images = new Map(files.filter((f) => f !== jsonFile && f.type.startsWith('image/')).map((f) => [f.name, f]));
  return { jsonFile, images };
}

async function readBundle(jsonFile: File): Promise<Bundle> {
  const b = JSON.parse(await jsonFile.text()) as Bundle;
  if (b.format !== 'pcb-tracer-bundle') throw new Error('PCB Tracer の bundle ではありません');
  return b;
}

const photoFileName = (d: PhotoData) => d.blobKey.replace(/^file:/, '');

/** 写真を切り抜き・圧縮してアップロードし、photo の data を書き換える（2 段階ぶん進める）。 */
async function uploadBundlePhoto(src: DataSource, pid: string, boardId: string, e: Pick<AnyEntity, 'id' | 'data'>, file: File, autoCrop: boolean, step: (label: string) => void) {
  const d = e.data as PhotoData;
  step(`写真を圧縮中 ${file.name}`);
  let crop: Rect | undefined, bmp: ImageBitmap | undefined;
  if (autoCrop) {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    crop = await detectBoard(bmp);
  }
  const c = await compressImage(file, crop, bmp);
  bmp?.close();
  // 切り抜き・縮小したときは、位置合わせ（写真の画素座標）を新しい画素に直す。
  d.H = adjustH(d.H, c.offset, c.scale);
  d.pairs = d.pairs.map((p) => ({ ...p, px: adjustPx(p.px, c.offset, c.scale) }));
  d.w = c.w; d.h = c.h;
  d.crop = { x: c.offset[0], y: c.offset[1], scale: c.scale };
  step(`写真をアップロード中 ${file.name}（${(c.before / 1048576).toFixed(1)} → ${(c.after / 1048576).toFixed(1)} MB）`);
  d.blobKey = await src.uploadPhoto(pid, boardId, e.id, c.blob);
}

export async function importBundle(src: DataSource, files: File[], progress: OnProgress, opts: { autoCrop: boolean } = { autoCrop: true }): Promise<string> {
  const { jsonFile, images } = parseBundleFiles(files);
  const b = await readBundle(jsonFile);
  const missing: string[] = [];
  let photos = 0, chunks = 0;
  for (const bd of b.boards) {
    chunks += 1 + Math.ceil(bd.entities.length / CHUNK);
    for (const e of bd.entities)
      if (e.kind === 'photo') {
        photos++;
        const name = photoFileName(e.data as PhotoData);
        if (!images.has(name)) missing.push(name);
      }
  }
  if (missing.length) throw new Error(`写真ファイルが足りません: ${missing.join(', ')}`);

  // 写真 1 枚 = 圧縮 + アップロードの 2 段階。基板 1 枚 = 作成 + 保存のまとまりの数。
  const total = 1 + photos * 2 + chunks;
  let done = 0;
  const step = (label: string) => progress({ label, done: done++, total });
  step(`プロジェクト「${b.project.name}」を作成中`);
  const proj = await src.createProject(b.project.name);
  for (const bd of b.boards) {
    step(`基板「${bd.name}」を作成中`);
    const board = await src.createBoard(proj.id, bd.name, bd.layers);
    const ents = [...bd.entities];
    for (const e of ents) {
      if (e.kind !== 'photo') continue;
      await uploadBundlePhoto(src, proj.id, board.id, e, images.get(photoFileName(e.data as PhotoData))!, opts.autoCrop, step);
    }
    for (let k = 0; k < ents.length; k += CHUNK) {
      step(`基板「${bd.name}」のデータを保存中`);
      await src.changes(proj.id, board.id, { upserts: ents.slice(k, k + CHUNK) as never, deletes: [] });
    }
  }
  progress({ label: '完了', done: total, total });
  return proj.id;
}

/** 更新取り込みの結果。 */
export interface UpdateReport {
  boards: Array<{
    name: string; created: boolean; added: number; updated: number; deleted: number;
    photosKept: number; photosAdded: number; photosSkipped: string[];
    /** 位置合わせを bundle に合わせた写真の数と、切り抜きの記録が無くて合わせられなかった写真。 */
    photosRealigned: number; photosAlignSkipped: string[];
  }>;
}

type BEnt = Pick<AnyEntity, 'id' | 'kind' | 'data'>;

/**
 * 入っているプロジェクトを bundle の内容に合わせる（写真は送り直さない）。
 * - 基板は名前で、ネットは名前、部品は部品番号、ピンは「部品番号＋ピン番号」（部品の無いものは名前）、写真はファイル名で対応させる。
 *   対応したものは今の id のまま、bundle の内容で書き換える（色・タグ・太さと、空でないメモは今のまま）。
 * - 自動で作ったもの（auto の配線・結線・ビア）は、bundle に無くなったら消す。人が描いたものは消さない。
 * - 写真は、同じ名前のものがあれば今のものをそのまま使う。opts.alignPhotos のときだけ、位置合わせを bundle のものにする
 *   （取り込みのときの切り抜き・縮小の記録 crop を使って当て直す。記録の無い古い写真は合わせられない）。
 *   無い写真は、ファイルが選ばれていれば追加する。
 */
export async function updateFromBundle(src: DataSource, pid: string, files: File[], progress: OnProgress, opts: { autoCrop?: boolean; alignPhotos?: boolean } = {}): Promise<UpdateReport> {
  const autoCrop = opts.autoCrop ?? true;
  const { jsonFile, images } = parseBundleFiles(files);
  const b = await readBundle(jsonFile);
  const proj = await src.getProject(pid);
  const report: UpdateReport = { boards: [] };
  const total = b.boards.length * 3;
  let done = 0;
  const step = (label: string) => progress({ label, done: Math.min(done, total), total });

  for (const bd of b.boards) {
    const r: UpdateReport['boards'][number] = { name: bd.name, created: false, added: 0, updated: 0, deleted: 0, photosKept: 0, photosAdded: 0, photosSkipped: [], photosRealigned: 0, photosAlignSkipped: [] };
    report.boards.push(r);
    step(`基板「${bd.name}」を読み込み中`);
    let board = proj.boards.find((x) => x.name === bd.name);
    if (!board) { board = await src.createBoard(pid, bd.name, bd.layers); r.created = true; }
    const cur = board ? (r.created ? [] : (await src.entities(pid, board.id)).entities) : [];
    done++;

    // 今あるものの、対応づけの鍵
    const byId = new Map(cur.map((e) => [e.id, e]));
    const compRef = (ents: Iterable<BEnt>) => new Map([...ents].filter((e) => e.kind === 'component').map((e) => [e.id, (e.data as ComponentData).ref]));
    const curComp = compRef(cur), bComp = compRef(bd.entities);
    const keyOf = (e: BEnt, comps: Map<string, string>): string | null => {
      const d = e.data as unknown as Record<string, unknown>;
      switch (e.kind) {
        case 'net': return `net:${d.name}`;
        case 'component': return `comp:${d.ref}`;
        case 'pad': return d.comp ? `pad:${comps.get(d.comp as string) ?? '?'}#${d.pin}` : d.label ? `pad:${d.label}` : null;
        case 'photo': return `photo:${d.name}`;
        default: return null; // 配線・結線・ビアは id で対応させる（auto のものは作り直す）
      }
    };
    const curByKey = new Map<string, AnyEntity>();
    for (const e of cur) { const k = keyOf(e, curComp); if (k) curByKey.set(k, e); }

    // bundle の id → 入れる id
    const idMap = new Map<string, string>();
    for (const e of bd.entities) {
      const k = keyOf(e, bComp);
      const hit = k ? curByKey.get(k) : undefined;
      if (hit && hit.kind === e.kind) idMap.set(e.id, hit.id);
      else if (byId.has(e.id) && byId.get(e.id)!.kind !== e.kind) idMap.set(e.id, newId(e.kind.slice(0, 2)));
      else idMap.set(e.id, e.id);
    }
    const remap = (v: unknown): unknown => {
      if (typeof v === 'string') return idMap.get(v) ?? v;
      if (Array.isArray(v)) return v.map(remap);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x)]));
      return v;
    };

    step(`基板「${bd.name}」を比べています`);
    const upserts: BEnt[] = [];
    const keep = new Set<string>();
    for (const e of bd.entities) {
      const id = idMap.get(e.id)!;
      keep.add(id);
      const old = byId.get(id);
      if (e.kind === 'photo') {
        if (old) {
          r.photosKept++;
          if (!opts.alignPhotos) continue; // 位置合わせも含めて今のまま
          const od = old.data as PhotoData, bdata = e.data as PhotoData;
          if (!od.crop) { r.photosAlignSkipped.push(od.name); continue; }
          const off: [number, number] = [od.crop.x, od.crop.y];
          const H = adjustH(bdata.H, off, od.crop.scale);
          const pairs = bdata.pairs.map((p) => ({ ...p, px: adjustPx(p.px, off, od.crop!.scale) }));
          if (JSON.stringify([H, pairs, bdata.alignMode]) === JSON.stringify([od.H, od.pairs, od.alignMode])) continue;
          upserts.push({ id, kind: 'photo', data: { ...od, H, pairs, alignMode: bdata.alignMode } });
          r.photosRealigned++;
          continue;
        }
        const file = images.get(photoFileName(e.data as PhotoData));
        if (!file) { r.photosSkipped.push(photoFileName(e.data as PhotoData)); continue; }
        const data = structuredClone(e.data) as PhotoData;
        await uploadBundlePhoto(src, pid, board.id, { id, data }, file, autoCrop, (l) => step(l));
        upserts.push({ id, kind: 'photo', data });
        r.photosAdded++;
        continue;
      }
      const data = remap(e.data) as Record<string, unknown>;
      if (old) {
        // 見た目（色・タグ・太さ）は人が調整するので今のまま。メモは今が空のときだけ bundle のものにする。
        const o = old.data as unknown as Record<string, unknown>;
        for (const k of ['color', 'tag', 'weight'] as const) if (k in o) data[k] = o[k];
        if (typeof o.note === 'string' && o.note !== '') data.note = o.note;
        if (JSON.stringify(o) === JSON.stringify({ ...o, ...data })) continue;
        r.updated++;
      } else r.added++;
      upserts.push({ id, kind: e.kind, data } as unknown as BEnt);
    }
    // bundle に無くなった自動のもの（配線・結線・ビア）を消す
    const deletes = cur.filter((e) => !keep.has(e.id) && (e.kind === 'trace' || e.kind === 'link' || e.kind === 'via') && (e.data as { auto?: boolean }).auto === true).map((e) => e.id);
    r.deleted = deletes.length;
    done++;

    const n = Math.ceil(upserts.length / CHUNK) + Math.ceil(deletes.length / CHUNK);
    let i = 0;
    for (let k = 0; k < upserts.length; k += CHUNK) {
      step(`基板「${bd.name}」を保存中（${++i}/${n}）`);
      await src.changes(pid, board.id, { upserts: upserts.slice(k, k + CHUNK) as never, deletes: [] });
    }
    for (let k = 0; k < deletes.length; k += CHUNK) {
      step(`基板「${bd.name}」を保存中（${++i}/${n}）`);
      await src.changes(pid, board.id, { upserts: [], deletes: deletes.slice(k, k + CHUNK) });
    }
    done++;
  }
  progress({ label: '完了', done: total, total });
  return report;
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

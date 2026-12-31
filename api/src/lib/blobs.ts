import { LIMITS } from '@pcb-tracer/shared';
import { hmac, timingSafeEqual } from './deps';
import { jsonResponse } from './http';

/*
 * 写真は R2 に置き、ブラウザは同一オリジンの /api/blob/<key> で PUT / GET する。
 * R2 の S3 互換の presigned URL を使わないのは、R2 の API トークン（アクセスキー）を Worker の secret に
 * 持つ必要が出るのと、別オリジンになって CORS の設定が要るため。
 *
 * - PUT: 署名付き（?op=put&exp=&sig=、15 分）。権限は URL を発行したときに確かめ、署名で運ぶ。
 * - GET: 署名も期限も無い固定の URL で、要求のたびにセッションとメンバーかどうかを確かめる。
 *   写真はキーごとに不変なので、URL を固定すればブラウザは一度取れば二度と取りに来ない（immutable）。
 *   期限付きの署名 URL にすると、期限が変わるたびに URL が変わってキャッシュが外れる。
 *   メンバーから外した人は次の要求から 404 になる（手元のキャッシュに残った分は消せない）。
 */

export const UPLOAD_TTL_MS = 15 * 60 * 1000;
/** 読み出し URL は変わらないが、契約の expiresAt には「これより前に取り直さなくてよい」目安を返す。 */
export const READ_URL_VALID_MS = 30 * 24 * 60 * 60 * 1000;
const SIGN_PURPOSE = 'blob';
const IMMUTABLE = 'private, max-age=31536000, immutable';

export type BlobOp = 'put';

export interface PhotoBlobs {
  uploadUrl(blobKey: string, now: Date): Promise<{ url: string; expiresAt: Date }>;
  readUrl(blobKey: string, now: Date): Promise<{ url: string; expiresAt: Date }>;
  deletePrefix(prefix: string): Promise<number>;
}

export const photoBlobKey = (projectId: string, boardId: string, photoId: string) => `${projectId}/${boardId}/${photoId}`;

export const BLOB_PATH = '/api/blob/';

export const blobReadPath = (key: string) => BLOB_PATH + key.split('/').map(encodeURIComponent).join('/');

export async function signBlobUrl(secret: string, op: BlobOp, key: string, expiresAt: Date): Promise<string> {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const sig = await hmac(secret, SIGN_PURPOSE, `${op}\n${key}\n${exp}`);
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `${BLOB_PATH}${path}?op=${op}&exp=${exp}&sig=${sig}`;
}

/** 署名を確かめて key を返す。だめなら理由（応答に出す）。 */
export async function verifyBlobUrl(secret: string, url: URL, op: BlobOp, now: Date): Promise<{ key: string } | { error: string; status: number }> {
  const key = decodeURIComponent(url.pathname.slice(BLOB_PATH.length));
  const qOp = url.searchParams.get('op');
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') ?? '';
  if (!KEY_RE.test(key)) return { status: 404, error: '見つかりません' };
  if (qOp !== op) return { status: 403, error: 'この URL ではその操作はできません' };
  if (!Number.isInteger(exp) || exp * 1000 <= now.getTime()) return { status: 403, error: 'URL の期限が切れています' };
  const expected = await hmac(secret, SIGN_PURPOSE, `${op}\n${key}\n${exp}`);
  if (!timingSafeEqual(sig, expected)) return { status: 403, error: '署名が正しくありません' };
  return { key };
}

const IMAGE_TYPE = /^image\/(jpeg|png|webp|gif|bmp|tiff|avif)$/;

const KEY_RE = /^([A-Za-z0-9_-]{1,64})\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/;

/** 読み出しの可否。projectId のメンバーなら null、そうでなければ返す応答（401 / 404）。 */
export type AuthorizeRead = (projectId: string) => Promise<Response | null>;

/** /api/blob/* の PUT / GET。 */
export async function handleBlobRequest(request: Request, bucket: R2Bucket, secret: string, now: Date, authorizeRead: AuthorizeRead): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method === 'PUT') {
    const v = await verifyBlobUrl(secret, url, 'put', now);
    if ('error' in v) return jsonResponse(v.status, { error: v.error });
    // クライアントが付ける x-ms-blob-type（Azure Blob の作法）は R2 では要らないので見ない。
    const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPE.test(type)) return jsonResponse(415, { error: '画像の Content-Type ではありません' });
    const lenHeader = request.headers.get('content-length');
    if (lenHeader === null || !/^\d+$/.test(lenHeader)) return jsonResponse(411, { error: 'Content-Length が必要です' });
    const len = Number(lenHeader);
    if (len > LIMITS.maxPhotoBytes) return jsonResponse(413, { error: `写真は ${LIMITS.maxPhotoBytes / 1024 / 1024} MiB までです` });
    if (!request.body || len === 0) return jsonResponse(400, { error: '本文がありません' });
    // FixedLengthStream は申告と違う長さの本文を途中で失敗させるので、Content-Length の検査がそのまま上限になる。
    // workerd 以外（Node のテスト）には無いので、そこでは読み切ってから長さを比べる。
    let body: ReadableStream | ArrayBuffer;
    if (typeof FixedLengthStream === 'function') {
      const { readable, writable } = new FixedLengthStream(len);
      void request.body.pipeTo(writable).catch(() => {});
      body = readable;
    } else {
      body = await request.arrayBuffer();
      if (body.byteLength !== len) return jsonResponse(400, { error: '本文の長さが Content-Length と違います' });
    }
    try {
      const obj = await bucket.put(v.key, body, { httpMetadata: { contentType: type } });
      return jsonResponse(201, { etag: obj?.httpEtag });
    } catch {
      return jsonResponse(400, { error: '本文の長さが Content-Length と違います' });
    }
  }
  if (method === 'GET' || method === 'HEAD') {
    const key = decodeURIComponent(url.pathname.slice(BLOB_PATH.length));
    const m = KEY_RE.exec(key);
    if (!m) return jsonResponse(404, { error: '見つかりません' });
    const denied = await authorizeRead(m[1]);
    if (denied) return denied;
    const obj = await bucket.get(key, { onlyIf: request.headers });
    if (!obj) return jsonResponse(404, { error: '写真が見つかりません' });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('ETag', obj.httpEtag);
    headers.set('Cache-Control', IMMUTABLE);
    headers.set('X-Content-Type-Options', 'nosniff');
    // onlyIf の条件（If-None-Match など）に当たったときは本文の無いオブジェクトが返る。
    if (!('body' in obj)) return new Response(null, { status: 304, headers });
    return new Response(method === 'HEAD' ? null : (obj as R2ObjectBody).body, { status: 200, headers });
  }
  return jsonResponse(405, { error: 'このメソッドは使えません' });
}

export class R2PhotoBlobs implements PhotoBlobs {
  constructor(
    private bucket: R2Bucket,
    private secret: string,
  ) {}

  async uploadUrl(key: string, now: Date) {
    const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS);
    return { url: await signBlobUrl(this.secret, 'put', key, expiresAt), expiresAt };
  }

  async readUrl(key: string, now: Date) {
    return { url: blobReadPath(key), expiresAt: new Date(now.getTime() + READ_URL_VALID_MS) };
  }

  async deletePrefix(prefix: string) {
    let n = 0;
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      const keys = page.objects.map((o) => o.key);
      if (keys.length) await this.bucket.delete(keys);
      n += keys.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return n;
  }
}

import type { GithubResolver } from './github';
import type { PhotoBlobs } from './blobs';
import type { TableStore } from './store/types';

export interface Deps {
  tables: TableStore;
  github: GithubResolver;
  blobs: PhotoBlobs;
  now(): Date;
  /** project / board の id。isValidId を満たす。 */
  newId(): string;
  /** 保存したことを、その基板を開いている端末に知らせる（無ければ知らせない）。 */
  live?: { notify(projectId: string, boardId: string, rev: number, cid: string): Promise<void> };
}

export function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 22 文字の base64url（128bit）。推測されないことだけが要件で、順序は要らない。 */
export const randomId = () => randomToken(16);

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const keyCache = new Map<string, Promise<CryptoKey>>();

/** HMAC-SHA256 の base64url。purpose を混ぜて、同じ鍵の署名を別の用途に流用できないようにする。 */
export async function hmac(secret: string, purpose: string, message: string): Promise<string> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, key);
  }
  const sig = await crypto.subtle.sign('HMAC', await key, new TextEncoder().encode(`${purpose}\n${message}`));
  return base64url(new Uint8Array(sig));
}

/** 長さが同じなら内容によらず同じ時間で比べる（署名の総当たりを時間差で絞らせない）。 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

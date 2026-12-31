import { isValidId } from '@pcb-tracer/shared';
import { currentUser } from './lib/auth';
import type { Deps } from './lib/deps';
import { HttpError, jsonResponse } from './lib/http';
import { getBoardRow, requireRole } from './lib/projects';

/*
 * 同時編集の知らせ。基板ごとに 1 つの Durable Object（部屋）を作り、その基板を開いている端末と WebSocket でつなぐ。
 * データは D1 のまま。部屋は「rev が進んだ」ことと、開いている端末の一覧を配るだけで、受け取った端末が差分を取り直す。
 * WebSocket は Hibernation API で受けるので、黙っている間は部屋が眠り、課金の対象（実行時間）にならない。
 */

/** 部屋につながっている端末。 */
export interface Peer {
  /** 画面（タブ）ごとの id。自分の保存の知らせを見分けるのに使う。 */
  cid: string;
  login: string;
  /** 「iPad」「Mac」など、人が見分けるための名前。 */
  device: string;
}

/** 部屋 → 端末の知らせ。 */
export type LiveMessage = { t: 'rev'; rev: number; cid: string } | { t: 'presence'; peers: Peer[] };

export const LIVE_PATH = /^\/api\/projects\/([^/]+)\/boards\/([^/]+)\/live$/;

export class BoardRoom implements DurableObject {
  constructor(private state: DurableObjectState) {
    // 端末の生存確認（ping）は部屋を起こさずに返す。
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/connect') {
      if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket で接続してください', { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      const peer: Peer = { cid: req.headers.get('x-cid') ?? '', login: req.headers.get('x-login') ?? '', device: req.headers.get('x-device') ?? '' };
      this.state.acceptWebSocket(server);
      server.serializeAttachment(peer);
      this.presence();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/notify' && req.method === 'POST') {
      const { rev, cid } = (await req.json()) as { rev: number; cid: string };
      this.send({ t: 'rev', rev, cid });
      return new Response(null, { status: 204 });
    }
    return new Response('見つかりません', { status: 404 });
  }

  webSocketMessage(): void {
    // 端末から送るものは ping だけ（自動で返す）。それ以外は使わない。
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try { ws.close(code, reason); } catch { /* もう閉じている */ }
    this.presence(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.presence(ws);
  }

  private sockets(except?: WebSocket) {
    return this.state.getWebSockets().filter((w) => w !== except && w.readyState === WebSocket.OPEN);
  }

  private send(m: LiveMessage, except?: WebSocket) {
    const s = JSON.stringify(m);
    for (const w of this.sockets(except)) {
      try { w.send(s); } catch { /* 切れかけ。close で片付く */ }
    }
  }

  private presence(closed?: WebSocket) {
    const peers = this.sockets(closed).map((w) => w.deserializeAttachment() as Peer);
    this.send({ t: 'presence', peers }, closed);
  }
}

/** 保存した後、その基板の部屋に rev が進んだことを知らせる。 */
export interface LiveNotifier {
  notify(projectId: string, boardId: string, rev: number, cid: string): Promise<void>;
}

const roomName = (p: string, b: string) => `${p}/${b}`;

export function liveNotifier(ns: DurableObjectNamespace): LiveNotifier {
  return {
    async notify(p, b, rev, cid) {
      const stub = ns.get(ns.idFromName(roomName(p, b)));
      await stub.fetch('https://room/notify', { method: 'POST', body: JSON.stringify({ rev, cid }) });
    },
  };
}

/** GET /api/projects/{p}/boards/{b}/live（WebSocket）。ログインと閲覧以上の権限を確かめて部屋につなぐ。 */
export async function handleLive(request: Request, url: URL, m: RegExpMatchArray, deps: Deps, ns: DurableObjectNamespace | undefined): Promise<Response> {
  if (!ns) return jsonResponse(501, { error: '同時編集の知らせは使えません' });
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return jsonResponse(426, { error: 'WebSocket で接続してください' });
  // WebSocket には CORS が効かないので、別のサイトのページからの接続を Origin で断る。
  if (request.headers.get('origin') !== url.origin) return jsonResponse(403, { error: '別のサイトからの接続は受け付けません' });
  const [p, b] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
  try {
    const user = await currentUser(deps, request.headers);
    await requireRole(deps, p, user.githubId, 'viewer');
    await getBoardRow(deps, p, b);
    const cid = url.searchParams.get('cid') ?? '';
    if (!isValidId(cid)) return jsonResponse(400, { error: 'cid が不正です' });
    const device = (url.searchParams.get('device') ?? '').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 40);
    const stub = ns.get(ns.idFromName(roomName(p, b)));
    return await stub.fetch('https://room/connect', { headers: { Upgrade: 'websocket', 'x-cid': cid, 'x-login': user.login, 'x-device': device } });
  } catch (e) {
    if (e instanceof HttpError) return jsonResponse(e.status, { error: e.message });
    throw e;
  }
}

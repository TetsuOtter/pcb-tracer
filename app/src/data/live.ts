/*
 * 同時編集の知らせを受ける（サーバ側は api/src/live.ts）。基板の部屋に WebSocket でつなぎ、
 * 「rev が進んだ」と「開いている端末の一覧」を受け取る。切れたら間隔を空けながらつなぎ直す。
 */

export interface Peer {
  cid: string;
  login: string;
  device: string;
}

type LiveMessage = { t: 'rev'; rev: number; cid: string } | { t: 'presence'; peers: Peer[] };

export interface LiveHandlers {
  onRev(rev: number, cid: string): void;
  onPresence(peers: Peer[]): void;
  onState(connected: boolean): void;
}

/** 人が見分けるための端末の名前（「iPad」「Mac」など）。 */
export function deviceName(): string {
  const ua = navigator.userAgent;
  // iPadOS の Safari は Mac と名乗るので、タッチの点数で見分ける。
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'ブラウザ';
}

export class LiveChannel {
  connected = false;
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private onVisible = () => { if (document.visibilityState === 'visible' && !this.ws) this.open(); };

  constructor(private projectId: string, private boardId: string, private cid: string, private h: LiveHandlers) {}

  start() {
    this.stopped = false;
    document.addEventListener('visibilitychange', this.onVisible);
    this.open();
  }

  stop() {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.closeSocket();
  }

  private open() {
    if (this.stopped || this.ws) return;
    const q = new URLSearchParams({ cid: this.cid, device: deviceName() });
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/projects/${encodeURIComponent(this.projectId)}/boards/${encodeURIComponent(this.boardId)}/live?${q}`;
    let ws: WebSocket;
    try { ws = new WebSocket(url); } catch { this.schedule(); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setConnected(true);
      // 経路の途中で黙って切られないよう、ときどき ping を送る（部屋は起こさずに pong が返る）。
      this.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, 25_000);
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let m: LiveMessage;
      try { m = JSON.parse(String(e.data)) as LiveMessage; } catch { return; }
      if (m.t === 'rev') this.h.onRev(m.rev, m.cid);
      else if (m.t === 'presence') this.h.onPresence(m.peers);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.closeSocket();
      this.schedule();
    };
    ws.onerror = () => ws.close();
  }

  private closeSocket() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) { ws.onclose = null; ws.close(); }
    this.setConnected(false);
    this.h.onPresence([]);
  }

  private schedule() {
    if (this.stopped || this.retryTimer) return;
    // 1, 2, 4 … 30 秒。画面が裏にある間はつながない（表に戻ったらすぐつなぐ）。
    const ms = Math.min(30_000, 1000 * 2 ** this.retry++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (document.visibilityState === 'visible') this.open();
    }, ms);
  }

  private setConnected(v: boolean) {
    if (this.connected === v) return;
    this.connected = v;
    this.h.onState(v);
  }
}

#!/usr/bin/env node
// PCB Tracer の CLI。AI（Claude Code など）や手元のスクリプトから、基板のデータを読み、
// 配線・結線・ビア・吹き出しメモを書く。依存は Node 18 以上だけ。
//
// 認証は画面の「AI 連携」で作る API トークン（pct_…）。`pcbt login` で ~/.config/pcb-tracer/config.json に
// 保存するか、環境変数 PCBT_TOKEN・PCBT_URL で渡す。

import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const DEFAULT_URL = 'https://app.pcb-tracer.workers.dev';
const CONFIG = process.env.PCBT_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pcb-tracer', 'config.json');
const CHUNK = 100;

const HELP = `pcbt — PCB Tracer の CLI（AI・スクリプト用）

使い方: pcbt <コマンド> [引数] [--オプション]
  <p> はプロジェクト、<b> は基板。id でも名前でもよい。

接続
  login [--url URL] [--name 名前] [--no-browser]
                                    ブラウザで承認してログイン（トークンを保存）
  login --token [--url URL]         画面の「AI 連携」で作ったトークンを標準入力から読んで保存
  whoami                            トークンの持ち主
読む（JSON を出す）
  projects                          プロジェクトの一覧
  boards <p>                        基板の一覧（層を含む）
  dump <p> <b> [--kind k,k] [--since REV]
                                    entity をそのまま。kind: net photo trace via pad link component note
  netlist <p> <b>                   ネットごとのピン（部品番号-ピン番号）
  find <p> <b> <ラベル|REF-pin>...  ピン・ビア・部品の id と座標を探す
  photos <p> <b>                    写真の一覧（H は写真の画素 → 基板の座標）
  photo <p> <b> <写真の id|名前> -o FILE
                                    写真を保存
  notes <p> <b> [--all]             吹き出しメモ（--all で解決済みも）
書く（作った id を出す）
  note <p> <b> --at X,Y --text 本文 [--ref ID] [--layer L] [--color #RGB] [--author 名前]
  reply <p> <b> <メモ id> --text 本文   メモに追記
  resolve <p> <b> <メモ id>... [--reopen]
  trace <p> <b> --layer L --pts "X,Y X,Y ..." [--net 名前] [--weight W] [--note 文]
  link <p> <b> --a 端 --b 端 [--net 名前] [--conf 推定|実測|写真|…] [--note 文]
        端: ピン・ビアの id、REF-pin、ラベル、配線の id:頂点番号、または X,Y
  via <p> <b> --at X,Y [--net 名前] [--label 文]
  net <p> <b> --name 名前 [--color #RGB]      ネットを作る（あれば何もしない）
  assign <p> <b> <id>... --net 名前           ネットを割り当てる（--net "" で外す）
  straighten <p> <b> [--net 名前] [--layer L] [--ids id,id] [--max-move 4] [--max-angle 15]
                                    配線を水平・垂直・45° にそろえる（両端は動かさない）
  rm <p> <b> <id>...                削除
  apply <p> <b> <FILE|->            {"upserts":[{id,kind,data}],"deletes":[id]} をそのまま送る

共通: --net に知らない名前を渡すとネットを作る。--dry-run で送らずに中身を出す。

座標は基板の座標（画面と同じ。表から見た向き、単位は基準写真の画素）。
`;

/* ---------- 引数 ---------- */

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o') { opt.o = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { opt[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2), next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opt[k] = true;
      else { opt[k] = next; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}

class UsageError extends Error {}
const need = (v, what) => { if (v === undefined || v === true || v === '') throw new UsageError(`${what} がありません`); return v; };

function pt(s, what = '座標') {
  const m = /^\s*(-?[\d.]+(?:e-?\d+)?)\s*,\s*(-?[\d.]+(?:e-?\d+)?)\s*$/i.exec(String(s));
  if (!m) throw new UsageError(`${what} は X,Y の形です: ${s}`);
  return [Number(m[1]), Number(m[2])];
}
const pts = (s) => String(s).trim().split(/[\s;]+/).map((x) => pt(x, '--pts'));

/* ---------- 設定と通信 ---------- */

function loadConfig() {
  let file = {};
  if (existsSync(CONFIG)) file = JSON.parse(readFileSync(CONFIG, 'utf8'));
  return { url: (process.env.PCBT_URL || file.url || DEFAULT_URL).replace(/\/$/, ''), token: process.env.PCBT_TOKEN || file.token || '' };
}

function newId(prefix) {
  const a = randomBytes(9);
  let s = '';
  for (const v of a) s += (v % 36).toString(36);
  return prefix + Date.now().toString(36) + s;
}

function client(cfg) {
  if (!cfg.token) throw new UsageError('API トークンがありません。画面の「AI 連携」で作り、pcbt login で保存するか PCBT_TOKEN に入れてください');
  const call = async (method, path, body) => {
    const res = await fetch(`${cfg.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, 'x-client-id': 'cli', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data?.error ?? text}`);
    return data;
  };
  return { call, url: cfg.url };
}

/* ---------- 名前の解決 ---------- */

async function resolveProject(api, key) {
  need(key, 'プロジェクト');
  const list = await api.call('GET', '/projects');
  const hit = list.find((p) => p.id === key) ?? list.filter((p) => p.name === key);
  if (Array.isArray(hit)) {
    if (hit.length === 1) return hit[0].id;
    throw new UsageError(hit.length ? `同じ名前のプロジェクトが ${hit.length} 個あります。id で指定してください` : `プロジェクトが見つかりません: ${key}`);
  }
  return hit.id;
}

async function resolveBoard(api, pkey, bkey) {
  const p = await resolveProject(api, pkey);
  need(bkey, '基板');
  const detail = await api.call('GET', `/projects/${p}`);
  const b = detail.boards.find((x) => x.id === bkey) ?? detail.boards.find((x) => x.name === bkey);
  if (!b) throw new UsageError(`基板が見つかりません: ${bkey}（${detail.boards.map((x) => x.name).join(', ')}）`);
  return { p, b: b.id, board: b, base: `/projects/${p}/boards/${b.id}` };
}

/** 基板の中身を読んで、名前から引けるようにする。 */
async function loadBoard(api, ctx) {
  const r = await api.call('GET', `${ctx.base}/entities`);
  const ents = r.entities.filter((e) => !e.deleted);
  const byId = new Map(ents.map((e) => [e.id, e]));
  const comps = new Map(ents.filter((e) => e.kind === 'component').map((e) => [e.id, e.data.ref]));
  const padName = (e) => (e.data.comp && comps.has(e.data.comp) ? `${comps.get(e.data.comp)}-${e.data.pin}` : e.data.label || e.id);
  const nets = ents.filter((e) => e.kind === 'net');
  return { rev: r.rev, ents, byId, comps, padName, nets };
}

function lookup(st, key) {
  if (st.byId.has(key)) return st.byId.get(key);
  const hits = st.ents.filter((e) =>
    (e.kind === 'pad' && (st.padName(e) === key || e.data.label === key)) ||
    (e.kind === 'via' && e.data.label === key) ||
    (e.kind === 'component' && e.data.ref === key));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new UsageError(`"${key}" に当たるものが ${hits.length} 個あります: ${hits.map((e) => e.id).join(', ')}`);
  return null;
}

/** --net の名前（または id）からネットの id。無ければ作る（changes に足す）。 */
function netFor(st, name, upserts, color) {
  if (name === undefined) return undefined;
  if (name === '' || name === true) return null;
  const hit = st.byId.get(name)?.kind === 'net' ? st.byId.get(name) : st.nets.find((n) => n.data.name === name);
  if (hit) return hit.id;
  const id = newId('n');
  const e = { id, kind: 'net', data: { name, color: color || '#ffd54f', conf: '', note: '' } };
  upserts.push(e);
  st.nets.push(e);
  st.byId.set(id, e);
  return id;
}

function linkEnd(st, s) {
  if (/^\s*-?[\d.]+\s*,\s*-?[\d.]+\s*$/.test(s)) return { ref: null, vtx: null, pt: pt(s) };
  const m = /^(.+):(\d+)$/.exec(s);
  if (m && st.byId.get(m[1])?.kind === 'trace') {
    const t = st.byId.get(m[1]), v = Number(m[2]);
    if (v >= t.data.pts.length) throw new UsageError(`${m[1]} には頂点 ${v} がありません（0〜${t.data.pts.length - 1}）`);
    return { ref: t.id, vtx: v, pt: t.data.pts[v] };
  }
  const e = lookup(st, s);
  if (!e || (e.kind !== 'pad' && e.kind !== 'via')) throw new UsageError(`結線の端が見つかりません: ${s}（ピン・ビア・配線の id:頂点・X,Y）`);
  return { ref: e.id, vtx: null, pt: [e.data.x, e.data.y] };
}

async function send(api, ctx, upserts, deletes, opt) {
  if (opt['dry-run']) { out({ upserts, deletes }); return null; }
  let rev = null;
  for (let i = 0; i < Math.max(upserts.length, deletes.length); i += CHUNK)
    rev = (await api.call('POST', `${ctx.base}/changes`, { upserts: upserts.slice(i, i + CHUNK), deletes: deletes.slice(i, i + CHUNK) })).rev;
  return rev;
}

const out = (v) => process.stdout.write(JSON.stringify(v, null, 2) + '\n');

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/* ---------- 角度をそろえる（shared/src/octilinear.ts の写し。変えるときは両方直す） ---------- */

function octilinear(pts, opts = {}) {
  const maxA = ((opts.maxAngleDeg ?? 15) * Math.PI) / 180;
  const maxMove = opts.maxMove ?? 4;
  const same = { pts, changed: false };
  if (pts.length < 2) return same;
  // 重なった点を除く
  const P = [pts[0]];
  for (const p of pts.slice(1)) if (Math.hypot(p[0] - P[P.length - 1][0], p[1] - P[P.length - 1][1]) > 0.3) P.push(p);
  if (P.length < 2) return same;
  const n = P.length - 1;
  const step = Math.PI / 4;
  const dirs = [];
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(P[i + 1][1] - P[i][1], P[i + 1][0] - P[i][0]);
    const s = Math.round(a / step) * step;
    dirs.push(Math.abs(a - s) <= maxA ? [Math.cos(s), Math.sin(s)] : null);
  }
  const out = n === 1 ? dogleg(P[0], P[1], dirs[0]) : snapChain(P, dirs);
  if (!out) return same;
  // 各点が元の折れ線からどれだけ離れたか（元の点の対応が崩れるので、折れ線までの距離で見る）
  for (const q of out) if (distToPolyline(q, P) > maxMove) return same;
  for (const q of P) if (distToPolyline(q, out) > maxMove) return same;
  const r = out.map((q) => [round1(q[0]), round1(q[1])]);
  const changed = r.length !== pts.length || r.some((q, i) => q[0] !== pts[i][0] || q[1] !== pts[i][1]);
  return { pts: changed ? r : pts, changed };
}

const round1 = (v) => Math.round(v * 10) / 10;
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];

function snapChain(P, dirs) {
  const n = P.length - 1;
  // 同じ向きになった隣の線分をまとめる
  const segs = [];
  for (let i = 0; i < n; i++) {
    const last = segs[segs.length - 1];
    if (last && last.dir && dirs[i] && Math.abs(cross(last.dir, dirs[i])) < 1e-9 && last.dir[0] * dirs[i][0] + last.dir[1] * dirs[i][1] > 0) last.to = i + 1;
    else segs.push({ dir: dirs[i], from: i, to: i + 1 });
  }
  const m = segs.length;
  if (m === 1) return segs[0].dir ? dogleg(P[0], P[n], segs[0].dir) : null;
  // 端・触らない線分に接する点は固定。両端とも固定で向きが合わない線分は、触らないことにする（落ち着くまで）。
  const fixedFrom = (k) => k === 0 || !segs[k - 1].dir;
  const fixedTo = (k) => k === m - 1 || !segs[k + 1].dir;
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 0; k < m; k++) {
      const s = segs[k];
      if (!s.dir || !fixedFrom(k) || !fixedTo(k)) continue;
      const v = [P[s.to][0] - P[s.from][0], P[s.to][1] - P[s.from][1]];
      if (Math.abs(cross(v, s.dir)) / Math.max(1e-9, Math.hypot(v[0], v[1])) > 0.02) { s.dir = null; changed = true; }
    }
  }
  // 各線分が通る点：固定の端があればそこ、なければ元の点の中点
  const anchor = (k) => {
    const s = segs[k];
    if (fixedFrom(k)) return P[s.from];
    if (fixedTo(k)) return P[s.to];
    let x = 0, y = 0;
    for (let i = s.from; i <= s.to; i++) { x += P[i][0]; y += P[i][1]; }
    return [x / (s.to - s.from + 1), y / (s.to - s.from + 1)];
  };
  const out = [P[0]];
  for (let k = 0; k < m - 1; k++) {
    const a = segs[k], b = segs[k + 1];
    if (!a.dir || !b.dir) { out.push(P[a.to]); continue; }
    const pa = anchor(k), pb = anchor(k + 1);
    const d = cross(a.dir, b.dir);
    if (Math.abs(d) < 1e-9) return null;
    const t = cross([pb[0] - pa[0], pb[1] - pa[1]], b.dir) / d;
    out.push([pa[0] + a.dir[0] * t, pa[1] + a.dir[1] * t]);
  }
  out.push(P[n]);
  // 交点の取り方しだいで向きが逆になる（短い線分が消える）ことがあるので確かめる
  for (let k = 0; k < m; k++) {
    const s = segs[k];
    if (!s.dir) continue;
    const v = [out[k + 1][0] - out[k][0], out[k + 1][1] - out[k][1]];
    const len = Math.hypot(v[0], v[1]);
    if (len < 0.3) continue;
    if (Math.abs(cross(v, s.dir)) / len > 0.02 || v[0] * s.dir[0] + v[1] * s.dir[1] < 0) return null;
  }
  return out;
}

/** 2 点を 8 方向の 1 本か、45° と水平・垂直の 2 本でつなぐ。元の線に近い方を選ぶ。 */
function dogleg(a, b, dir) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (dir && Math.abs(cross([dx, dy], dir)) < 0.05) return [a, b];
  const ax = Math.abs(dx), ay = Math.abs(dy), sx = Math.sign(dx), sy = Math.sign(dy);
  const diag = Math.min(ax, ay);
  // 斜めを先に／まっすぐを先に の 2 通り
  const c1 = [a[0] + sx * diag, a[1] + sy * diag];
  const c2 = [b[0] - sx * diag, b[1] - sy * diag];
  const dev = (c) => distToPolyline(c, [a, b]);
  return [a, dev(c1) <= dev(c2) ? c1 : c2, b];
}

function distToPolyline(p, P) {
  let best = Infinity;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const L = vx * vx + vy * vy;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L)) : 0;
    best = Math.min(best, Math.hypot(p[0] - a[0] - vx * t, p[1] - a[1] - vy * t));
  }
  return P.length === 1 ? Math.hypot(p[0] - P[0][0], p[1] - P[0][1]) : best;
}

/* ---------- ブラウザで承認するログイン ---------- */

async function publicCall(url, path, body) {
  const res = await fetch(`${url}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data?.error ?? ''}`);
  return data;
}

function openBrowser(u) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [u]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : ['xdg-open', [u]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* 開けなくても URL は出してある */ }
}

async function browserLogin(url, name, open) {
  const s = await publicCall(url, '/cli/start', { name });
  process.stderr.write(`\nブラウザで次の URL を開き、確認コードが同じことを確かめて「許可」を押してください。\n\n  ${s.verifyUrl}\n\n  確認コード: ${s.userCode}\n\n`);
  if (open) openBrowser(s.verifyUrl);
  const until = Date.parse(s.expiresAt);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, s.interval * 1000));
    const r = await publicCall(url, '/cli/poll', { deviceCode: s.deviceCode });
    if (r.status === 'ok') return r.token;
    if (r.status === 'denied') throw new Error('ブラウザで拒否されました');
  }
  throw new Error('時間切れです（10 分）。もう一度 pcbt login してください');
}

/* ---------- コマンド ---------- */

const commands = {
  async login(_, opt) {
    const url = String(opt.url || process.env.PCBT_URL || DEFAULT_URL).replace(/\/$/, '');
    let token;
    if (opt.token) {
      if (process.stdin.isTTY) process.stderr.write('API トークン（pct_…）を貼り付けて Enter（Ctrl-D）: ');
      token = (await readStdin().catch(() => '')).trim().split(/\s+/)[0] ?? '';
      if (!token.startsWith('pct_')) throw new UsageError('pct_ で始まるトークンを標準入力から渡してください（例: pbpaste | pcbt login --token）');
    } else {
      token = await browserLogin(url, String(opt.name && opt.name !== true ? opt.name : `pcbt（${hostname()}）`), !opt['no-browser']);
    }
    const me = await client({ url, token }).call('GET', '/me');
    mkdirSync(dirname(CONFIG), { recursive: true });
    writeFileSync(CONFIG, JSON.stringify({ url, token }, null, 2) + '\n', { mode: 0o600 });
    chmodSync(CONFIG, 0o600);
    process.stderr.write(`保存しました（${CONFIG}）。${me.login} として ${url} を使います\n`);
  },

  async whoami(api) { out(await api.call('GET', '/me')); },
  async projects(api) { out(await api.call('GET', '/projects')); },
  async boards(api, opt, [p]) {
    const d = await api.call('GET', `/projects/${await resolveProject(api, p)}`);
    out(d.boards.map((b) => ({ id: b.id, name: b.name, layers: b.layers })));
  },

  async dump(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const q = opt.since !== undefined ? `?since=${Number(opt.since)}` : '';
    const r = await api.call('GET', `${ctx.base}/entities${q}`);
    const kinds = opt.kind ? new Set(String(opt.kind).split(',')) : null;
    out({ board: ctx.board, rev: r.rev, entities: r.entities.filter((e) => !kinds || kinds.has(e.kind)).map(({ id, kind, data, deleted }) => (deleted ? { id, kind, deleted } : { id, kind, data })) });
  },

  async netlist(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const res = st.nets.map((n) => ({
      id: n.id, net: n.data.name,
      pins: st.ents.filter((e) => e.kind === 'pad' && e.data.net === n.id).map(st.padName).sort(),
      vias: st.ents.filter((e) => e.kind === 'via' && e.data.net === n.id).length,
      traces: st.ents.filter((e) => e.kind === 'trace' && e.data.net === n.id).length,
      links: st.ents.filter((e) => e.kind === 'link' && e.data.net === n.id).length,
    })).sort((a, c) => a.net.localeCompare(c.net));
    out(res);
  },

  async find(api, opt, [p, b, ...keys]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    out(keys.map((k) => {
      const e = lookup(st, k);
      if (!e) return { key: k, found: false };
      const pos = e.kind === 'component' ? e.data.place.origin : [e.data.x, e.data.y];
      const net = e.data.net ? st.byId.get(e.data.net)?.data.name ?? e.data.net : null;
      return { key: k, id: e.id, kind: e.kind, at: pos, net, layer: e.data.layer ?? null };
    }));
  },

  async photos(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const r = await api.call('GET', `${ctx.base}/entities`);
    out(r.entities.filter((e) => e.kind === 'photo' && !e.deleted).map((e) => ({ id: e.id, name: e.data.name, side: e.data.side, w: e.data.w, h: e.data.h, H: e.data.H, mirrored: e.data.mirrored })));
  },

  async photo(api, opt, [p, b, key]) {
    const ctx = await resolveBoard(api, p, b);
    const file = need(opt.o, '-o FILE');
    const r = await api.call('GET', `${ctx.base}/entities`);
    const ph = r.entities.find((e) => e.kind === 'photo' && !e.deleted && (e.id === key || e.data.name === key));
    if (!ph) throw new UsageError(`写真が見つかりません: ${key}`);
    const { url } = await api.call('GET', `${ctx.base}/photos/${ph.id}/url`);
    const res = await fetch(new URL(url, api.url));
    if (!res.ok) throw new Error(`写真を取れませんでした: ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    out({ id: ph.id, name: ph.data.name, file, w: ph.data.w, h: ph.data.h, H: ph.data.H, side: ph.data.side });
  },

  async notes(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const r = await api.call('GET', `${ctx.base}/entities`);
    out(r.entities.filter((e) => e.kind === 'note' && !e.deleted && (opt.all || !e.data.resolved)).map((e) => ({ id: e.id, ...e.data, updatedAt: e.updatedAt })));
  },

  async note(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    let at = opt.at !== undefined ? pt(opt.at, '--at') : null;
    let ref = null;
    if (opt.ref !== undefined) {
      const e = lookup(st, String(opt.ref));
      if (!e) throw new UsageError(`--ref が見つかりません: ${opt.ref}`);
      ref = e.id;
      if (!at) at = e.kind === 'component' ? e.data.place.origin : e.kind === 'trace' ? e.data.pts[0] : e.kind === 'link' ? e.data.a.pt : [e.data.x, e.data.y];
    }
    if (!at) throw new UsageError('--at X,Y か --ref がありません');
    const id = newId('m');
    const data = { at, text: String(need(opt.text, '--text')), author: String(opt.author || process.env.PCBT_AUTHOR || 'AI'), offset: null, ref, layer: opt.layer ? String(opt.layer) : null, resolved: false, color: opt.color ? String(opt.color) : null };
    const rev = await send(api, ctx, [{ id, kind: 'note', data }], [], opt);
    if (rev !== null) out({ id, rev });
  },

  async reply(api, opt, [p, b, id]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const n = st.byId.get(need(id, 'メモの id'));
    if (!n || n.kind !== 'note') throw new UsageError(`メモが見つかりません: ${id}`);
    const author = String(opt.author || process.env.PCBT_AUTHOR || 'AI');
    const data = { ...n.data, text: `${n.data.text}\n— ${author}: ${need(opt.text, '--text')}`, resolved: false };
    const rev = await send(api, ctx, [{ id: n.id, kind: 'note', data }], [], opt);
    if (rev !== null) out({ id: n.id, rev });
  },

  async resolve(api, opt, [p, b, ...ids]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const ups = ids.map((id) => {
      const n = st.byId.get(id);
      if (!n || n.kind !== 'note') throw new UsageError(`メモが見つかりません: ${id}`);
      return { id, kind: 'note', data: { ...n.data, resolved: !opt.reopen } };
    });
    if (!ups.length) throw new UsageError('メモの id がありません');
    const rev = await send(api, ctx, ups, [], opt);
    if (rev !== null) out({ ids, rev });
  },

  async trace(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const layer = String(need(opt.layer, '--layer'));
    if (!ctx.board.layers.some((l) => l.id === layer)) throw new UsageError(`層が見つかりません: ${layer}（${ctx.board.layers.map((l) => `${l.id}=${l.name}`).join(', ')}）`);
    const st = await loadBoard(api, ctx);
    const ups = [];
    const net = netFor(st, opt.net, ups) ?? null;
    const P = pts(need(opt.pts, '--pts'));
    if (P.length < 2) throw new UsageError('--pts は 2 点以上です');
    const id = newId('t');
    ups.push({ id, kind: 'trace', data: { layer, pts: P, net, note: opt.note ? String(opt.note) : '', weight: opt.weight ? Number(opt.weight) : null } });
    const rev = await send(api, ctx, ups, [], opt);
    if (rev !== null) out({ id, net, rev });
  },

  async link(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const ups = [];
    const a = linkEnd(st, String(need(opt.a, '--a'))), c = linkEnd(st, String(need(opt.b, '--b')));
    const net = netFor(st, opt.net, ups) ?? st.byId.get(a.ref ?? '')?.data.net ?? st.byId.get(c.ref ?? '')?.data.net ?? null;
    const id = newId('k');
    ups.push({ id, kind: 'link', data: { a, b: c, net, conf: opt.conf ? String(opt.conf) : '推定', note: opt.note ? String(opt.note) : '', auto: false } });
    const rev = await send(api, ctx, ups, [], opt);
    if (rev !== null) out({ id, net, rev });
  },

  async via(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const ups = [];
    const [x, y] = pt(need(opt.at, '--at'), '--at');
    const id = newId('v');
    ups.push({ id, kind: 'via', data: { x, y, r: null, fromLayer: null, toLayer: null, net: netFor(st, opt.net, ups) ?? null, tag: null, label: opt.label ? String(opt.label) : '', note: '' } });
    const rev = await send(api, ctx, ups, [], opt);
    if (rev !== null) out({ id, rev });
  },

  async net(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const ups = [];
    const id = netFor(st, String(need(opt.name, '--name')), ups, opt.color ? String(opt.color) : undefined);
    const rev = ups.length ? await send(api, ctx, ups, [], opt) : st.rev;
    if (rev !== null) out({ id, created: ups.length > 0, rev });
  },

  async assign(api, opt, [p, b, ...keys]) {
    const ctx = await resolveBoard(api, p, b);
    if (opt.net === undefined) throw new UsageError('--net がありません（外すときは --net ""）');
    const st = await loadBoard(api, ctx);
    const ups = [];
    const net = netFor(st, opt.net, ups);
    for (const k of keys) {
      const e = lookup(st, k);
      if (!e || !('net' in e.data) || e.kind === 'net') throw new UsageError(`ネットを付けられるものが見つかりません: ${k}`);
      ups.push({ id: e.id, kind: e.kind, data: { ...e.data, net } });
    }
    const rev = await send(api, ctx, ups, [], opt);
    if (rev !== null) out({ net, ids: ups.map((u) => u.id), rev });
  },

  async straighten(api, opt, [p, b]) {
    const ctx = await resolveBoard(api, p, b);
    const st = await loadBoard(api, ctx);
    const net = opt.net !== undefined ? (st.byId.get(String(opt.net))?.kind === 'net' ? String(opt.net) : st.nets.find((x) => x.data.name === opt.net)?.id) : undefined;
    if (opt.net !== undefined && !net) throw new UsageError(`ネットが見つかりません: ${opt.net}`);
    const ids = opt.ids ? new Set(String(opt.ids).split(',')) : null;
    const o = { maxMove: opt['max-move'] ? Number(opt['max-move']) : 4, maxAngleDeg: opt['max-angle'] ? Number(opt['max-angle']) : 15 };
    const ups = [];
    let skipped = 0;
    for (const e of st.ents) {
      if (e.kind !== 'trace' || (ids && !ids.has(e.id)) || (net && e.data.net !== net) || (opt.layer && e.data.layer !== opt.layer)) continue;
      const r = octilinear(e.data.pts, o);
      if (r.changed) ups.push({ id: e.id, kind: 'trace', data: { ...e.data, pts: r.pts } });
      else skipped++;
    }
    const rev = ups.length ? await send(api, ctx, ups, [], opt) : st.rev;
    if (rev !== null) out({ changed: ups.length, unchanged: skipped, rev });
  },

  async rm(api, opt, [p, b, ...ids]) {
    const ctx = await resolveBoard(api, p, b);
    if (!ids.length) throw new UsageError('id がありません');
    const rev = await send(api, ctx, [], ids, opt);
    if (rev !== null) out({ deleted: ids, rev });
  },

  async apply(api, opt, [p, b, file]) {
    const ctx = await resolveBoard(api, p, b);
    const text = need(file, 'FILE') === '-' ? await readStdin() : readFileSync(file, 'utf8');
    const body = JSON.parse(text);
    const ups = (body.upserts ?? []).map((u) => ({ id: u.id || newId(u.kind?.[0] ?? 'x'), kind: u.kind, data: u.data }));
    const rev = await send(api, ctx, ups, body.deletes ?? [], opt);
    if (rev !== null) out({ upserted: ups.map((u) => u.id), deleted: body.deletes ?? [], rev });
  },
};

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return; }
  const f = commands[cmd];
  if (!f) throw new UsageError(`知らないコマンドです: ${cmd}（pcbt help）`);
  const { pos, opt } = parseArgs(rest);
  if (cmd === 'login') return f(pos, opt);
  await f(client(loadConfig()), opt, pos);
}

main().catch((e) => {
  process.stderr.write(`pcbt: ${e.message}\n`);
  process.exit(e instanceof UsageError ? 2 : 1);
});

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

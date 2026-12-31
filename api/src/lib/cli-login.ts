import type { CliApproveRequest, CliPollResponse, CliRequestInfo, CliStartResponse } from '@pcb-tracer/shared';
import { LIMITS } from '@pcb-tracer/shared';
import { randomToken, sha256Hex, type Deps } from './deps';
import { badRequest, HttpError, notFound } from './http';
import { createToken, validateCreateToken } from './tokens';

/*
 * sessions: PK sha256(deviceCode) / RK 'dev'   userCode, name, status, expiresAt, [githubId, role, projects, days]
 *           PK 'uc_' + userCode    / RK 'dev'   hash（userCode から上の行を引く）、expiresAt
 * どちらも 10 分で切れ、期限切れのセッションと一緒に cron で消える。
 */

const TTL_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_S = 3;
// 見間違えやすい文字（0/O・1/I/L など）を除く。
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newUserCode(): string {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  const s = [...a].map((v) => ALPHA[v % ALPHA.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export const normUserCode = (s: unknown) => (typeof s === 'string' ? s.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2') : '');

export async function startCliLogin(deps: Deps, origin: string, nameIn: unknown): Promise<CliStartResponse> {
  const name = typeof nameIn === 'string' ? nameIn.trim().slice(0, LIMITS.tokenName) : '';
  if (!name) throw badRequest('name がありません');
  const deviceCode = 'pcd_' + randomToken();
  const userCode = newUserCode();
  const expiresAt = new Date(deps.now().getTime() + TTL_MS).toISOString();
  const hash = await sha256Hex(deviceCode);
  const sessions = deps.tables.table('sessions');
  await sessions.insert({ partitionKey: `uc_${userCode}`, rowKey: 'dev', hash, expiresAt });
  await sessions.insert({ partitionKey: hash, rowKey: 'dev', userCode, name, status: 'pending', expiresAt });
  return { deviceCode, userCode, verifyUrl: `${origin}/#/ai/approve?code=${userCode}`, interval: POLL_INTERVAL_S, expiresAt };
}

async function byUserCode(deps: Deps, code: unknown) {
  const uc = normUserCode(code);
  const sessions = deps.tables.table('sessions');
  const idx = uc ? await sessions.get(`uc_${uc}`, 'dev') : null;
  const gone = () => notFound('このコードは見つからないか、期限が切れました。CLI でもう一度 login してください');
  if (!idx || String(idx.expiresAt) <= deps.now().toISOString()) throw gone();
  const row = await sessions.get(String(idx.hash), 'dev');
  if (!row || row.status !== 'pending') throw gone();
  return { uc, hash: String(idx.hash), row };
}

export async function cliRequestInfo(deps: Deps, code: unknown): Promise<CliRequestInfo> {
  const { uc, row } = await byUserCode(deps, code);
  return { userCode: uc, name: String(row.name), expiresAt: String(row.expiresAt) };
}

export async function decideCliLogin(deps: Deps, githubId: number, body: Partial<CliApproveRequest>, approve: boolean) {
  const { uc, hash, row } = await byUserCode(deps, body.userCode);
  const sessions = deps.tables.table('sessions');
  if (!approve) {
    await sessions.merge({ partitionKey: hash, rowKey: 'dev', status: 'denied' });
  } else {
    const req = validateCreateToken({ ...body, name: String(row.name) });
    await sessions.merge({ partitionKey: hash, rowKey: 'dev', status: 'approved', githubId, role: req.role, projects: req.projects ? JSON.stringify(req.projects) : '', days: req.days });
  }
  // 同じコードで 2 度承認させない。
  await sessions.delete(`uc_${uc}`, 'dev');
}

export async function pollCliLogin(deps: Deps, deviceCode: unknown): Promise<CliPollResponse> {
  if (typeof deviceCode !== 'string' || !deviceCode.startsWith('pcd_') || deviceCode.length > 100) throw badRequest('deviceCode が不正です');
  const hash = await sha256Hex(deviceCode);
  const sessions = deps.tables.table('sessions');
  const row = await sessions.get(hash, 'dev');
  if (!row || String(row.expiresAt) <= deps.now().toISOString()) throw new HttpError(410, '期限が切れました。もう一度 login してください');
  if (row.status === 'pending') return { status: 'pending' };
  await sessions.delete(hash, 'dev');
  if (row.status !== 'approved' || typeof row.githubId !== 'number') return { status: 'denied' };
  const projects = row.projects ? (JSON.parse(String(row.projects)) as string[]) : null;
  const { token, info } = await createToken(deps, row.githubId, { name: String(row.name), role: row.role === 'viewer' ? 'viewer' : 'editor', projects, days: Number(row.days) });
  return { status: 'ok', ...info, token };
}

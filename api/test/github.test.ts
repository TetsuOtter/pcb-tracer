import { describe, expect, it, vi } from 'vitest';
import { fakeGithubId, HttpGithubResolver, isValidLogin } from '../src/lib/github';

describe('HttpGithubResolver', () => {
  it('users/{login} の id・login・アイコンを返し、User-Agent と（あれば）トークンを付ける', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 583231, login: 'Octocat', name: 'The Octocat', avatar_url: 'https://a/1' }), { status: 200 }));
    const r = new HttpGithubResolver('tok', fetchMock as unknown as typeof fetch);
    expect(await r.resolveLogin('octocat')).toEqual({ githubId: 583231, login: 'Octocat', name: 'The Octocat', avatarUrl: 'https://a/1' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/users/octocat');
    expect(init.headers).toMatchObject({ 'User-Agent': 'pcb-tracer', Authorization: 'Bearer tok' });
  });

  it('トークンが無ければ Authorization を送らない', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 1, login: 'a' })));
    await new HttpGithubResolver(undefined, fetchMock as unknown as typeof fetch).resolveLogin('a');
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty('Authorization');
  });

  it('404 は null、それ以外の失敗は例外', async () => {
    const notFound = new HttpGithubResolver(undefined, (async () => new Response('', { status: 404 })) as unknown as typeof fetch);
    expect(await notFound.resolveLogin('nobody')).toBeNull();
    const limited = new HttpGithubResolver(undefined, (async () => new Response('', { status: 403 })) as unknown as typeof fetch);
    await expect(limited.resolveLogin('x')).rejects.toThrow('403');
  });
});

describe('fakeGithubId', () => {
  it('大文字小文字を区別せず、同じ login なら同じ正の整数', () => {
    expect(fakeGithubId('Alice')).toBe(fakeGithubId('alice'));
    expect(fakeGithubId('alice')).not.toBe(fakeGithubId('bob'));
    expect(fakeGithubId('alice')).toBeGreaterThan(0);
    expect(Number.isInteger(fakeGithubId('alice'))).toBe(true);
  });
});

describe('isValidLogin', () => {
  it('GitHub のアカウント名の規則に合うものだけ通す', () => {
    expect(isValidLogin('octo-cat1')).toBe(true);
    expect(isValidLogin('-bad')).toBe(false);
    expect(isValidLogin('a'.repeat(40))).toBe(false);
    expect(isValidLogin('a/b')).toBe(false);
  });
});

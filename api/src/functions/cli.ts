import { jsonBody, noContent, ok } from '../lib/http';
import type { RouteDef } from '../lib/router';
import { publicOrigin } from '../lib/oauth';
import { cliRequestInfo, decideCliLogin, pollCliLogin, startCliLogin } from '../lib/cli-login';

export const cliStart: RouteDef = {
  name: 'cliStart',
  route: 'cli/start',
  public: true,
  handlers: { POST: async ({ req, deps }) => ok(await startCliLogin(deps, publicOrigin(req, req.url), (jsonBody(req) as { name?: unknown })?.name)) },
};

export const cliPoll: RouteDef = {
  name: 'cliPoll',
  route: 'cli/poll',
  public: true,
  handlers: { POST: async ({ req, deps }) => ok(await pollCliLogin(deps, (jsonBody(req) as { deviceCode?: unknown })?.deviceCode)) },
};

/** 承認の画面（cookie のログインだけ。トークンでトークンを増やさせない）。 */
export const cliRequest: RouteDef = {
  name: 'cliRequest',
  route: 'cli/requests/{userCode}',
  noToken: true,
  handlers: { GET: async ({ req, deps }) => ok(await cliRequestInfo(deps, req.params.userCode)) },
};

export const cliApprove: RouteDef = {
  name: 'cliApprove',
  route: 'cli/approve',
  noToken: true,
  handlers: { POST: async ({ req, deps, user }) => { await decideCliLogin(deps, user.githubId, jsonBody(req) as object, true); return noContent(); } },
};

export const cliDeny: RouteDef = {
  name: 'cliDeny',
  route: 'cli/deny',
  noToken: true,
  handlers: { POST: async ({ req, deps, user }) => { await decideCliLogin(deps, user.githubId, jsonBody(req) as object, false); return noContent(); } },
};

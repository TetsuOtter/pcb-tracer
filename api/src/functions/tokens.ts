import type { CreateTokenRequest, CreateTokenResponse } from '@pcb-tracer/shared';
import { created, jsonBody, noContent, ok } from '../lib/http';
import type { RouteDef } from '../lib/router';
import { createToken, listTokens, revokeToken, validateCreateToken } from '../lib/tokens';

export const tokens: RouteDef = {
  name: 'tokens',
  route: 'tokens',
  noToken: true,
  handlers: {
    GET: async ({ deps, user }) => ok(await listTokens(deps, user.githubId)),
    POST: async ({ req, deps, user }) => {
      const body = validateCreateToken(jsonBody(req) as Partial<CreateTokenRequest>);
      const { token, info } = await createToken(deps, user.githubId, body);
      return created({ ...info, token } satisfies CreateTokenResponse);
    },
  },
};

export const token: RouteDef = {
  name: 'token',
  route: 'tokens/{tokenId}',
  noToken: true,
  handlers: {
    DELETE: async ({ req, deps, user }) => {
      await revokeToken(deps, user.githubId, req.params.tokenId);
      return noContent();
    },
  },
};

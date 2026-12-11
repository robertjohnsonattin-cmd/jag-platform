// JAG connector for Claude (MCP) — HTTP endpoint.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]  — RFC 9728 metadata (public)
//   POST /mcp                                         — MCP Streamable HTTP, stateless, JSON responses
//   GET/DELETE /mcp                                   — 405 (no server-initiated streams, no sessions)
//
// Requests without a valid token get 401 + WWW-Authenticate pointing at the
// metadata, which names Keycloak (realm jag) as the only authorization server.
// Served publicly at https://mcp.jagcorporate.com/mcp via Caddy → api:3000.

import { Router, type Request, type Response } from 'express';
import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { logger } from '../lib/logger';
import { MCP_SCOPE_READ, MCP_SCOPE_WRITE, resourceMetadataPath, resourceMetadataUrl, type McpConfig } from './config';
import { McpAuthError, TokenExchanger, verifyMcpToken } from './auth';
import { buildJagMcpServer, JagApiError, type JagApiCall } from './tools';

export interface McpRouterDeps {
  cfg: McpConfig;
  jwks?: JWTVerifyGetKey;
  exchanger?: Pick<TokenExchanger, 'exchange'>;
  fetchFn?: typeof fetch;
}

function rpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

export function createMcpRouter(deps: McpRouterDeps): Router {
  const { cfg } = deps;
  const jwks = deps.jwks ?? createRemoteJWKSet(new URL(cfg.jwksUrl));
  const exchanger = deps.exchanger ?? new TokenExchanger(cfg, deps.fetchFn);
  const fetchFn = deps.fetchFn ?? fetch;
  const metadataUrl = resourceMetadataUrl(cfg);

  const router = Router();

  const metadata = (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      resource: cfg.publicUrl,
      authorization_servers: [cfg.issuer],
      scopes_supported: [MCP_SCOPE_READ, MCP_SCOPE_WRITE],
      bearer_methods_supported: ['header'],
      resource_name: 'JAG Platform',
    });
  };
  router.get(resourceMetadataPath(cfg), metadata);
  router.get('/.well-known/oauth-protected-resource', metadata);

  const unauthorized = (res: Response, e: McpAuthError) => {
    const parts = [`resource_metadata="${metadataUrl}"`, `scope="${MCP_SCOPE_READ} ${MCP_SCOPE_WRITE}"`];
    if (e.message !== 'missing') parts.unshift(`error="invalid_token"`, `error_description="${e.message.replace(/"/g, "'")}"`);
    res.setHeader('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
    rpcError(res, 401, e.message === 'missing' ? 'Sign-in required.' : e.message);
  };

  router.post('/mcp', async (req: Request, res: Response) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) { unauthorized(res, new McpAuthError('invalid_token', 'missing')); return; }

    let caller;
    try {
      caller = await verifyMcpToken(header.slice(7), cfg, jwks);
    } catch (e) {
      unauthorized(res, e instanceof McpAuthError ? e : new McpAuthError('invalid_token', 'Invalid token.'));
      return;
    }

    const api: JagApiCall = async (method, path, body) => {
      const apiToken = await exchanger.exchange(caller.token);
      const r = await fetchFn(`${cfg.apiBase}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'X-Via': 'claude-connector',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const j = (await r.json().catch(() => null)) as { success?: boolean; data?: unknown; error?: string; code?: string } | null;
      if (!r.ok || !j || j.success === false) {
        throw new JagApiError(r.status, j?.code, j?.error ?? `Request failed (${r.status}).`);
      }
      return j.data;
    };

    const server = buildJagMcpServer(caller, api);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      logger.error({ entity: 'MCP', action: 'REQUEST_FAILED', user_sub: caller.sub, error_message: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) rpcError(res, 500, 'Internal error.');
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    rpcError(res, 405, 'Method not allowed.');
  };
  router.get('/mcp', notAllowed);
  router.delete('/mcp', notAllowed);

  return router;
}

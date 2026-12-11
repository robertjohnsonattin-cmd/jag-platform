// JAG connector for Claude (MCP) — sign-in checks and token exchange.
//
// 1. Claude sends a Keycloak access token issued to the `claude-connector`
//    client, with audience `jag-mcp` and scopes maintenance:read / :write.
//    verifyMcpToken() checks signature, issuer, audience, expiry and type.
// 2. That token is never forwarded. TokenExchanger swaps it at Keycloak
//    (standard token exchange, Keycloak 26.2+) for a token issued to `jag-mcp`
//    for the same user. The API only lets `jag-mcp` tokens reach the
//    maintenance routes (see middleware/auth.ts mcpTokenAllowed()).

import { createHash } from 'crypto';
import { jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { McpConfig } from './config';

export class McpAuthError extends Error {
  constructor(
    public readonly kind: 'invalid_token' | 'insufficient_scope',
    message: string,
  ) {
    super(message);
  }
}

export interface McpCaller {
  sub: string;
  username?: string;
  scopes: Set<string>;
  /** Claude's raw token — only ever sent to Keycloak for exchange. */
  token: string;
  exp: number;
}

interface KeycloakAccessClaims extends JWTPayload {
  typ?: string;
  scope?: string;
  azp?: string;
  preferred_username?: string;
}

export async function verifyMcpToken(
  token: string,
  cfg: McpConfig,
  jwks: JWTVerifyGetKey,
): Promise<McpCaller> {
  let payload: KeycloakAccessClaims;
  try {
    ({ payload } = await jwtVerify<KeycloakAccessClaims>(token, jwks, {
      issuer: cfg.issuer,
      audience: cfg.clientId,
    }));
  } catch {
    throw new McpAuthError('invalid_token', 'Token is missing, expired, or not issued for this connector.');
  }
  if (payload.typ && payload.typ !== 'Bearer') {
    throw new McpAuthError('invalid_token', 'Not an access token.');
  }
  if (!payload.sub || !payload.exp) {
    throw new McpAuthError('invalid_token', 'Token has no subject or expiry.');
  }
  return {
    sub: payload.sub,
    username: payload.preferred_username,
    scopes: new Set((payload.scope ?? '').split(' ').filter(Boolean)),
    token,
    exp: payload.exp,
  };
}

export function requireScope(caller: McpCaller, scope: string): void {
  if (!caller.scopes.has(scope)) {
    throw new McpAuthError('insufficient_scope', `This action needs the ${scope} permission, which was not granted when Claude was connected.`);
  }
}

type FetchFn = typeof fetch;

/**
 * Keycloak (hostname v2, KC_HOSTNAME without a scheme) derives its issuer from
 * the request. Reached internally at http://keycloak:8080 it calls itself
 * http://auth.jagcorporate.com:8080/realms/jag, so a token Claude got from the
 * public https issuer fails "subject_token validation". Sending the public
 * origin as X-Forwarded-* (Keycloak runs with KC_PROXY_HEADERS=xforwarded)
 * makes the internal call see the public issuer. Found live 2026-12-11.
 */
export function forwardedHeadersFor(cfg: McpConfig): Record<string, string> {
  const pub = new URL(cfg.issuer);
  if (pub.origin === new URL(cfg.tokenUrl).origin) return {};
  return {
    'X-Forwarded-Proto': pub.protocol.replace(':', ''),
    'X-Forwarded-Host': pub.hostname,
    'X-Forwarded-Port': pub.port || (pub.protocol === 'https:' ? '443' : '80'),
  };
}

/** Swaps Claude's token for a jag-mcp token for the same user. Caches until shortly before expiry. */
export class TokenExchanger {
  private cache = new Map<string, { token: string; until: number }>();

  constructor(private readonly cfg: McpConfig, private readonly fetchFn: FetchFn = fetch) {}

  async exchange(subjectToken: string): Promise<string> {
    const key = createHash('sha256').update(subjectToken).digest('hex');
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.until > now) return hit.token;

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
      subject_token: subjectToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    });
    const r = await this.fetchFn(this.cfg.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...forwardedHeadersFor(this.cfg) },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      // Keycloak's error body never contains the token; keep only its code.
      let code = `HTTP ${r.status}`;
      try { code = ((await r.json()) as { error?: string }).error ?? code; } catch { /* ignore */ }
      throw new McpAuthError('invalid_token', `Keycloak refused the token exchange (${code}).`);
    }
    const j = (await r.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new McpAuthError('invalid_token', 'Keycloak returned no token.');
    const ttlMs = Math.max(0, ((j.expires_in ?? 60) - 30) * 1000);

    if (this.cache.size > 200) this.prune(now);
    this.cache.set(key, { token: j.access_token, until: now + ttlMs });
    return j.access_token;
  }

  private prune(now: number): void {
    for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
    if (this.cache.size > 200) this.cache.clear();
  }
}

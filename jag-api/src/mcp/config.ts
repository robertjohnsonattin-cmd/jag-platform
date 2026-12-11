// JAG connector for Claude (MCP) — settings.
//
// The connector is OFF unless MCP_ENABLED=true. Turning it off removes the
// /mcp endpoint and its metadata document; nothing else in the API changes.
//
// Not to be confused with the Planner's Google Calendar link or the WhatsApp
// webhooks — this is only the Model Context Protocol endpoint that Claude
// (claude.ai) calls as a custom connector.

export const MCP_SCOPE_READ = 'maintenance:read';
export const MCP_SCOPE_WRITE = 'maintenance:write';

export interface McpConfig {
  /** Public URL of the MCP endpoint, e.g. https://mcp.jagcorporate.com/mcp */
  publicUrl: string;
  /** Token issuer Claude's tokens must carry, e.g. https://auth.jagcorporate.com/realms/jag */
  issuer: string;
  /** Keycloak signing keys (internal address). */
  jwksUrl: string;
  /** Keycloak token endpoint (internal address), used for token exchange. */
  tokenUrl: string;
  /** Confidential Keycloak client that does the token exchange; also the audience of Claude's tokens. */
  clientId: string;
  clientSecret: string;
  /** Keycloak client Claude signs in through. Its tokens are refused by the rest of the API. */
  oauthClientId: string;
  /** Base URL of the JAG API as the connector calls it (same process, loopback). */
  apiBase: string;
}

export function mcpEnabled(): boolean {
  return process.env['MCP_ENABLED'] === 'true';
}

/** Client id of the connector's exchange client (tokens it obtains are limited to maintenance routes). */
export function mcpExchangeClientId(): string {
  return process.env['MCP_CLIENT_ID'] || 'jag-mcp';
}

/** Client id Claude signs in through (its raw tokens never work on the API). */
export function mcpOAuthClientId(): string {
  return process.env['MCP_OAUTH_CLIENT_ID'] || 'claude-connector';
}

/** Reads settings. Throws a clear error when MCP_ENABLED=true but a required value is missing. */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`MCP connector: missing required env var ${name}`);
    return v;
  };
  const keycloakUrl = need('KEYCLOAK_URL').replace(/\/$/, '');
  const realm = need('KEYCLOAK_REALM');
  const issuerBase = (env['KEYCLOAK_ISSUER_URL'] || keycloakUrl).replace(/\/$/, '');
  const port = env['PORT'] || '3000';
  return {
    publicUrl: (env['MCP_PUBLIC_URL'] || 'https://mcp.jagcorporate.com/mcp').replace(/\/$/, ''),
    issuer: `${issuerBase}/realms/${realm}`,
    jwksUrl: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/certs`,
    tokenUrl: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`,
    clientId: env['MCP_CLIENT_ID'] || 'jag-mcp',
    clientSecret: need('MCP_CLIENT_SECRET'),
    oauthClientId: env['MCP_OAUTH_CLIENT_ID'] || 'claude-connector',
    apiBase: (env['MCP_API_BASE'] || `http://127.0.0.1:${port}/api/v1`).replace(/\/$/, ''),
  };
}

/** Path of the protected-resource metadata document for the configured endpoint (RFC 9728). */
export function resourceMetadataPath(cfg: McpConfig): string {
  const path = new URL(cfg.publicUrl).pathname.replace(/\/$/, '');
  return `/.well-known/oauth-protected-resource${path}`;
}

export function resourceMetadataUrl(cfg: McpConfig): string {
  return new URL(cfg.publicUrl).origin + resourceMetadataPath(cfg);
}

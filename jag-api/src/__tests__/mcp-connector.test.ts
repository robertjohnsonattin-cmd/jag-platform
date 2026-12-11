// JAG connector for Claude (src/mcp) — sign-in checks, the four tools, and
// the API-side route fence. No database: Keycloak and the JAG API are faked.

import express from 'express';
import request from 'supertest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from 'jose';
import { createMcpRouter } from '../mcp/router';
import type { McpConfig } from '../mcp/config';
import { loadMcpConfig, resourceMetadataUrl } from '../mcp/config';
import { mcpTokenAllowed } from '../middleware/auth';

const cfg: McpConfig = {
  publicUrl: 'https://mcp.jagcorporate.com/mcp',
  issuer: 'https://auth.jagcorporate.com/realms/jag',
  jwksUrl: 'http://keycloak:8080/realms/jag/protocol/openid-connect/certs',
  tokenUrl: 'http://keycloak:8080/realms/jag/protocol/openid-connect/token',
  clientId: 'jag-mcp',
  clientSecret: 'test-secret',
  oauthClientId: 'claude-connector',
  apiBase: 'http://api.test/api/v1',
};

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pub: JWK = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwks = createLocalJWKSet({ keys: [pub] });
});

async function token(opts: { aud?: string; iss?: string; scope?: string; exp?: number; typ?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: opts.scope ?? 'openid maintenance:read maintenance:write', typ: opts.typ ?? 'Bearer', azp: 'claude-connector', preferred_username: 'robert' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? cfg.issuer)
    .setAudience(opts.aud ?? 'jag-mcp')
    .setSubject('kc-user-1')
    .setIssuedAt(now)
    .setExpirationTime(opts.exp ?? now + 300)
    .sign(privateKey);
}

interface ApiCall { method: string; url: string; auth: string | null; body: unknown }

function harness(apiResponses: Record<string, { status?: number; body: unknown }>) {
  const calls: ApiCall[] = [];
  const exchanged: string[] = [];
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method, url: u, auth: headers['Authorization'] ?? null, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${u.replace(cfg.apiBase, '')}`;
    const hit = apiResponses[key];
    if (!hit) return new Response(JSON.stringify({ success: false, data: null, error: 'not faked', code: 'NOT_FOUND' }), { status: 404 });
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const exchanger = { exchange: async (t: string) => { exchanged.push(t); return 'EXCHANGED-API-TOKEN'; } };
  const app = express();
  app.use(express.json());
  app.use(createMcpRouter({ cfg, jwks, exchanger, fetchFn }));
  return { app, calls, exchanged };
}

const rpc = (app: express.Express, tok: string | null, method: string, params: unknown = {}) => {
  const r = request(app).post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json');
  if (tok) r.set('Authorization', `Bearer ${tok}`);
  return r.send({ jsonrpc: '2.0', id: 1, method, params });
};

const callTool = (app: express.Express, tok: string, name: string, args: unknown = {}) =>
  rpc(app, tok, 'tools/call', { name, arguments: args });

const textOf = (res: request.Response) => JSON.parse(res.body.result.content[0].text);

describe('MCP connector — metadata and sign-in', () => {
  test('protected-resource metadata names the endpoint, Keycloak and both scopes', async () => {
    const { app } = harness({});
    const res = await request(app).get('/.well-known/oauth-protected-resource/mcp');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({
      resource: 'https://mcp.jagcorporate.com/mcp',
      authorization_servers: ['https://auth.jagcorporate.com/realms/jag'],
      scopes_supported: ['maintenance:read', 'maintenance:write'],
    }));
    expect(resourceMetadataUrl(cfg)).toBe('https://mcp.jagcorporate.com/.well-known/oauth-protected-resource/mcp');
  });

  test('no token → 401 pointing at the metadata', async () => {
    const { app } = harness({});
    const res = await rpc(app, null, 'tools/list');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://mcp.jagcorporate.com/.well-known/oauth-protected-resource/mcp"');
  });

  test.each([
    ['wrong audience (e.g. a jag-web token)', { aud: 'jag-web' }],
    ['wrong issuer', { iss: 'https://evil.example/realms/jag' }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['refresh/ID token type', { typ: 'Refresh' }],
  ])('%s → 401 invalid_token', async (_n, opts) => {
    const { app, calls } = harness({});
    const res = await rpc(app, await token(opts), 'tools/list');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
    expect(calls).toHaveLength(0);
  });

  test('GET /mcp → 405', async () => {
    const { app } = harness({});
    expect((await request(app).get('/mcp')).status).toBe(405);
  });
});

describe('MCP connector — tools', () => {
  test('initialize and tools/list: four tools, list tools read-only, no delete tool', async () => {
    const { app } = harness({});
    const tok = await token();
    const init = await rpc(app, tok, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('jag-platform');

    const res = await rpc(app, tok, 'tools/list');
    const tools = res.body.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: Record<string, unknown> } }>;
    expect(tools.map(t => t.name).sort()).toEqual(['add_maintenance_item', 'list_maintenance_schedules', 'list_properties', 'update_maintenance_item']);
    expect(tools.find(t => t.name === 'list_properties')!.annotations!.readOnlyHint).toBe(true);
    expect(tools.find(t => t.name === 'list_maintenance_schedules')!.annotations!.readOnlyHint).toBe(true);
    expect(tools.find(t => t.name === 'add_maintenance_item')!.annotations!.readOnlyHint).toBe(false);
    expect(Object.keys(tools.find(t => t.name === 'add_maintenance_item')!.inputSchema.properties!)).toEqual(
      expect.arrayContaining(['property_id', 'title', 'next_due_date', 'frequency']));
  });

  test('list_properties calls the API with the exchanged token, never Claude\'s', async () => {
    const { app, calls, exchanged } = harness({
      'GET /properties?limit=500': { body: { success: true, data: { properties: [
        { id: 'p1', property_code: 'SKT', name: 'Skinner Terrace', address_line1: '4 Skinner Terrace', city: 'Port of Spain', property_type: 'RESIDENTIAL', total_units: '3', rented_units: '2' },
      ] } } },
    });
    const tok = await token();
    const res = await callTool(app, tok, 'list_properties');
    expect(res.body.result.isError).toBeFalsy();
    expect(textOf(res)).toEqual({ count: 1, properties: [expect.objectContaining({ id: 'p1', name: 'Skinner Terrace', address: '4 Skinner Terrace, Port of Spain', total_units: 3 })] });
    expect(exchanged).toEqual([tok]);
    expect(calls[0].auth).toBe('Bearer EXCHANGED-API-TOKEN');
  });

  test('list_maintenance_schedules passes filters and applies the due-date range', async () => {
    const pid = '11111111-1111-4111-8111-111111111111';
    const row = (id: string, due: string) => ({ id, property_id: pid, property_name: 'SKT', title: `T${id}`, frequency: 'MONTHLY', next_due_date: due, status: 'ACTIVE', last_done_date: null });
    const { app, calls } = harness({
      [`GET /properties/scheduled-maintenance?property_id=${pid}&status=ACTIVE`]: { body: { success: true, data: [row('a', '2027-01-05'), row('b', '2027-02-10'), row('c', '2027-04-01')] } },
    });
    const res = await callTool(app, await token(), 'list_maintenance_schedules', { property_id: pid, status: 'ACTIVE', due_from: '2027-01-10', due_to: '2027-03-31' });
    const out = textOf(res);
    expect(out.count).toBe(1);
    expect(out.items[0]).toEqual(expect.objectContaining({ id: 'b', next_due_date: '2027-02-10' }));
    expect(calls).toHaveLength(1);
  });

  test('write tools need maintenance:write — read-only sign-in gets a clear error and no API call', async () => {
    const { app, calls } = harness({});
    const res = await callTool(app, await token({ scope: 'openid maintenance:read' }), 'add_maintenance_item', {
      property_id: '11111111-1111-4111-8111-111111111111', title: 'Service AC', next_due_date: '2027-01-15', frequency: 'QUARTERLY',
    });
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/maintenance:write/);
    expect(calls).toHaveLength(0);
  });

  test('read tools need maintenance:read', async () => {
    const { app, calls } = harness({});
    const res = await callTool(app, await token({ scope: 'openid' }), 'list_properties');
    expect(res.body.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test('add_maintenance_item posts the task to the API', async () => {
    const pid = '11111111-1111-4111-8111-111111111111';
    const { app, calls } = harness({
      'POST /properties/scheduled-maintenance': { status: 201, body: { success: true, data: { id: 'new1', property_id: pid, title: 'Service AC', frequency: 'QUARTERLY', next_due_date: '2027-01-15', status: 'ACTIVE' } } },
    });
    const args = { property_id: pid, title: 'Service AC', next_due_date: '2027-01-15', frequency: 'QUARTERLY', responsible: 'CONTRACTOR', notes: 'All 3 units' };
    const res = await callTool(app, await token(), 'add_maintenance_item', args);
    expect(res.body.result.isError).toBeFalsy();
    expect(textOf(res).created.id).toBe('new1');
    expect(calls[0]).toEqual(expect.objectContaining({ method: 'POST', body: args }));
  });

  test('add_maintenance_item rejects a bad date before calling the API', async () => {
    const { app, calls } = harness({});
    const res = await callTool(app, await token(), 'add_maintenance_item', {
      property_id: '11111111-1111-4111-8111-111111111111', title: 'X', next_due_date: '15/01/2027', frequency: 'QUARTERLY',
    });
    expect(res.body.result?.isError ?? res.body.error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  test('update_maintenance_item: mark_done logs completion, other fields are patched', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const { app, calls } = harness({
      [`POST /properties/scheduled-maintenance/${id}/complete`]: { body: { success: true, data: { log_id: 'l1', next_due_date: '2027-04-15' } } },
      [`PATCH /properties/scheduled-maintenance/${id}`]: { body: { success: true, data: { id, property_id: 'p', title: 'Service AC', frequency: 'QUARTERLY', next_due_date: '2027-04-15', status: 'ACTIVE', notes: 'Filters changed' } } },
    });
    const res = await callTool(app, await token(), 'update_maintenance_item', {
      id, mark_done: { completed_date: '2027-01-14', completed_by: 'CoolAir Ltd' }, notes: 'Filters changed',
    });
    expect(res.body.result.isError).toBeFalsy();
    expect(calls.map(c => `${c.method} ${c.url.replace(cfg.apiBase, '')}`)).toEqual([
      `POST /properties/scheduled-maintenance/${id}/complete`,
      `PATCH /properties/scheduled-maintenance/${id}`,
    ]);
    expect(calls[1].body).toEqual({ notes: 'Filters changed' });
  });

  test('update_maintenance_item with nothing to change is refused', async () => {
    const { app, calls } = harness({});
    const res = await callTool(app, await token(), 'update_maintenance_item', { id: '22222222-2222-4222-8222-222222222222' });
    expect(res.body.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test('API errors come back to Claude as tool errors with the API message', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const { app } = harness({
      [`PATCH /properties/scheduled-maintenance/${id}`]: { status: 404, body: { success: false, data: null, error: 'Scheduled maintenance task not found.', code: 'NOT_FOUND' } },
    });
    const res = await callTool(app, await token(), 'update_maintenance_item', { id, status: 'PAUSED' });
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toBe('JAG API 404 NOT_FOUND: Scheduled maintenance task not found.');
  });
});

describe('API fence for connector tokens (middleware/auth.ts)', () => {
  test.each([
    ['GET', '/api/v1/properties', true],
    ['GET', '/api/v1/properties?limit=500', true],
    ['GET', '/api/v1/properties/scheduled-maintenance?property_id=x', true],
    ['GET', '/api/v1/properties/scheduled-maintenance/22222222-2222-4222-8222-222222222222', true],
    ['POST', '/api/v1/properties/scheduled-maintenance', true],
    ['PATCH', '/api/v1/properties/scheduled-maintenance/22222222-2222-4222-8222-222222222222', true],
    ['POST', '/api/v1/properties/scheduled-maintenance/22222222-2222-4222-8222-222222222222/complete', true],
    ['DELETE', '/api/v1/properties/scheduled-maintenance/22222222-2222-4222-8222-222222222222', false],
    ['GET', '/api/v1/properties/22222222-2222-4222-8222-222222222222', false],
    ['GET', '/api/v1/properties/arrears', false],
    ['POST', '/api/v1/properties', false],
    ['GET', '/api/v1/finance/accounts', false],
    ['GET', '/api/v1/tenants', false],
    ['GET', '/api/v1/properties/scheduled-maintenance/occurrences', false],
  ])('%s %s → allowed=%s', (method, url, allowed) => {
    expect(mcpTokenAllowed(method, url)).toBe(allowed);
  });
});

describe('settings', () => {
  test('loadMcpConfig builds public issuer and internal Keycloak URLs', () => {
    const c = loadMcpConfig({
      KEYCLOAK_URL: 'http://keycloak:8080', KEYCLOAK_ISSUER_URL: 'https://auth.jagcorporate.com', KEYCLOAK_REALM: 'jag',
      MCP_CLIENT_SECRET: 's', PORT: '3000',
    } as NodeJS.ProcessEnv);
    expect(c.issuer).toBe('https://auth.jagcorporate.com/realms/jag');
    expect(c.tokenUrl).toBe('http://keycloak:8080/realms/jag/protocol/openid-connect/token');
    expect(c.apiBase).toBe('http://127.0.0.1:3000/api/v1');
    expect(c.publicUrl).toBe('https://mcp.jagcorporate.com/mcp');
  });

  test('loadMcpConfig refuses to start without the exchange client secret', () => {
    expect(() => loadMcpConfig({ KEYCLOAK_URL: 'http://k', KEYCLOAK_REALM: 'jag' } as NodeJS.ProcessEnv)).toThrow(/MCP_CLIENT_SECRET/);
  });
});

describe('token exchange (auth.ts)', () => {
  test('internal Keycloak call carries the public origin so the issuer matches', async () => {
    const { TokenExchanger } = await import('../mcp/auth');
    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
      return new Response(JSON.stringify({ access_token: 'API-TOKEN', expires_in: 300 }), { status: 200 });
    }) as typeof fetch;
    const ex = new TokenExchanger(cfg, fetchFn);
    expect(await ex.exchange('claude-token')).toBe('API-TOKEN');
    expect(await ex.exchange('claude-token')).toBe('API-TOKEN'); // cached
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://keycloak:8080/realms/jag/protocol/openid-connect/token');
    expect(seen[0].headers).toEqual(expect.objectContaining({
      'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'auth.jagcorporate.com', 'X-Forwarded-Port': '443',
    }));
    expect(seen[0].body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange');
    expect(seen[0].body).toContain('client_id=jag-mcp');
  });

  test('Keycloak refusal becomes a clear error without echoing the token', async () => {
    const { TokenExchanger } = await import('../mcp/auth');
    const fetchFn = (async () => new Response(JSON.stringify({ error: 'invalid_token', error_description: 'subject_token validation failure' }), { status: 400 })) as unknown as typeof fetch;
    await expect(new TokenExchanger(cfg, fetchFn).exchange('secret-claude-token')).rejects.toThrow(/invalid_token/);
    await expect(new TokenExchanger(cfg, fetchFn).exchange('secret-claude-token')).rejects.not.toThrow(/secret-claude-token/);
  });
});

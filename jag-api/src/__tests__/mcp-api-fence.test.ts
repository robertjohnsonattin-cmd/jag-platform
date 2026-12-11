// The API's own sign-in check (middleware/auth.ts requireAuth) must refuse
// Claude's sign-in tokens outright and keep connector tokens to the
// scheduled-maintenance routes. jose's jwtVerify is faked; the checks run
// before any database lookup, so no database is needed.

jest.mock('jose', () => {
  const actual = jest.requireActual('jose');
  return { ...actual, createRemoteJWKSet: jest.fn(() => jest.fn()), jwtVerify: jest.fn() };
});
jest.mock('../db/index', () => ({ corePool: { connect: jest.fn(() => { throw new Error('DB must not be reached'); }) } }));

import express from 'express';
import request from 'supertest';
import { jwtVerify } from 'jose';
import { requireAuth } from '../middleware/auth';

process.env['KEYCLOAK_URL'] = 'http://keycloak:8080';
process.env['KEYCLOAK_REALM'] = 'jag';

const app = express();
app.use('/api/v1', requireAuth(), (_req, res) => { res.json({ reached: true }); });
app.use((e: Error, _req: express.Request, res: express.Response, _n: express.NextFunction) => { res.status(500).json({ error: e.message }); });

const asAzp = (azp: string) => (jwtVerify as jest.Mock).mockResolvedValue({ payload: { sub: 'kc-user-1', azp } });

test('a token issued to claude-connector is refused by the API', async () => {
  asAzp('claude-connector');
  const res = await request(app).get('/api/v1/properties').set('Authorization', 'Bearer x');
  expect(res.status).toBe(401);
  expect(res.body.code).toBe('TOKEN_NOT_FOR_API');
});

test.each([
  ['GET', '/api/v1/finance/accounts'],
  ['GET', '/api/v1/tenants'],
  ['DELETE', '/api/v1/properties/scheduled-maintenance/22222222-2222-4222-8222-222222222222'],
])('a jag-mcp token may not %s %s', async (method, url) => {
  asAzp('jag-mcp');
  const res = await (request(app) as unknown as Record<string, (u: string) => request.Test>)[method.toLowerCase()](url).set('Authorization', 'Bearer x');
  expect(res.status).toBe(403);
  expect(res.body.code).toBe('MCP_ROUTE_NOT_ALLOWED');
});

test('a jag-mcp token on an allowed route goes on to the user lookup', async () => {
  asAzp('jag-mcp');
  const res = await request(app).get('/api/v1/properties/scheduled-maintenance').set('Authorization', 'Bearer x');
  // Passed the fence; stopped only by the (faked, absent) database.
  expect(res.body.code).not.toBe('MCP_ROUTE_NOT_ALLOWED');
  expect(res.body.code).not.toBe('TOKEN_NOT_FOR_API');
});

test('ordinary jag-web tokens are unaffected by the fence', async () => {
  asAzp('jag-web');
  const res = await request(app).get('/api/v1/finance/accounts').set('Authorization', 'Bearer x');
  expect(res.body.code).not.toBe('MCP_ROUTE_NOT_ALLOWED');
  expect(res.body.code).not.toBe('TOKEN_NOT_FOR_API');
});

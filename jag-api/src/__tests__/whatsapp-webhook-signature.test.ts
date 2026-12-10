/**
 * STD-03 — POST /internal/whatsapp/webhook must carry Meta's X-Hub-Signature-256.
 *
 * Until 2026-11-30 the handler checked the signature only when the header was
 * present, so an unsigned POST was processed as a real inbound message: it
 * created an enquiry and the bot replied from the business number to whatever
 * number was in `from`.
 *
 * Mounts the real router the way src/index.ts does (express.raw, the Buffer kept
 * on rawBody, then parsed into req.body). No database: the DB layer is mocked,
 * so the test shows only whether a request gets past the signature check and
 * into message processing. Every WhatsApp send is mocked. The sender number is
 * fictional (555-01xx), never a real tenant's.
 */

const SECRET = 'test-app-secret-not-real';
const OWNER = 'f7000000-0000-0000-0001-000000000001';
process.env.WHATSAPP_APP_SECRET = SECRET;
process.env.JAG_OWNER_ID = OWNER; // read by the router when it loads

jest.mock('../db/index', () => ({
  propertiesPool: { connect: jest.fn(), query: jest.fn() },
}));
jest.mock('../middleware/rls', () => ({ withOwnerRLS: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../lib/whatsapp', () => ({
  ...jest.requireActual('../lib/whatsapp'),
  sendTemplate: jest.fn().mockResolvedValue({}),
  sendText: jest.fn().mockResolvedValue({ messages: [{ id: 'wamid.sig-text' }] }),
  sendList: jest.fn().mockResolvedValue({ messages: [{ id: 'wamid.sig-list' }] }),
  downloadMedia: jest.fn().mockResolvedValue(null),
}));
jest.mock('../lib/notifications', () => ({ enqueueNotification: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../lib/minio', () => ({
  BUCKET_DOCUMENTS: 'x',
  minioClient: { putObject: jest.fn() },
  ensureBucket: jest.fn(),
  mediaObjectKey: jest.fn(),
}));

import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { createHmac } from 'crypto';
import { propertiesPool } from '../db/index';
import { withOwnerRLS } from '../middleware/rls';
import { sendText, sendList, sendTemplate } from '../lib/whatsapp';
import { logger } from '../lib/logger';

// A prospect's first text message, as Meta delivers it.
const payload = JSON.stringify({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'waba-test',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        messages: [{
          from: '18685550142', id: 'wamid.sig-test-1', timestamp: '1764500000',
          type: 'text', text: { body: 'Hi, is the apartment available?' },
        }],
      },
    }],
  }],
});

const sign = (body: string, secret: string) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

const waitFor = async (check: () => boolean, ms = 5000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 20));
  }
};

describe('WhatsApp webhook — the signature is mandatory (STD-03)', () => {
  let app: express.Express;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    const { whatsappWebhookRouter } = await import('../routes/internal/whatsapp-webhook');
    app = express();
    // Same mount as src/index.ts.
    app.use('/internal/whatsapp/webhook', express.raw({ type: 'application/json', limit: '1mb' }),
      (req: Request, _res: Response, next: NextFunction) => {
        const buf = req.body as Buffer;
        (req as Request & { rawBody?: Buffer }).rawBody = Buffer.isBuffer(buf) ? buf : Buffer.alloc(0);
        try {
          req.body = Buffer.isBuffer(buf) && buf.length ? JSON.parse(buf.toString('utf8')) : {};
        } catch {
          req.body = {};
        }
        next();
      },
      whatsappWebhookRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const post = () => request(app).post('/internal/whatsapp/webhook').set('Content-Type', 'application/json');

  const expectNothingProcessed = () => {
    expect(withOwnerRLS).not.toHaveBeenCalled();
    expect(propertiesPool.connect).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(sendList).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  };

  it('rejects an unsigned POST with 403 and processes nothing', async () => {
    const r = await post().send(payload);
    expect(r.status).toBe(403);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ entity: 'WHATSAPP_WEBHOOK', action: 'SIG_MISSING' }));
    expectNothingProcessed();
  });

  it('rejects a POST signed with the wrong secret with 403 and processes nothing', async () => {
    const r = await post().set('X-Hub-Signature-256', sign(payload, 'not-the-app-secret')).send(payload);
    expect(r.status).toBe(403);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ entity: 'WHATSAPP_WEBHOOK', action: 'SIG_INVALID' }));
    expectNothingProcessed();
  });

  it('accepts a correctly signed POST with 200 and hands the message to processing', async () => {
    const r = await post().set('X-Hub-Signature-256', sign(payload, SECRET)).send(payload);
    expect(r.status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
    await waitFor(() => (withOwnerRLS as jest.Mock).mock.calls.length > 0);
    expect(withOwnerRLS).toHaveBeenCalledWith(propertiesPool, OWNER, expect.any(Function));
  });
});

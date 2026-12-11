/**
 * Morning brief by email (routes/daily-brief.ts + lib/owner-brief.ts briefEmail + lib/email.ts).
 * No database, no network: the brief builder, WhatsApp and nodemailer are mocked.
 * Proves the brief goes by email, never WhatsApp (Meta charges per template message).
 */

const OWNER = 'c9000000-0000-0000-0001-000000000001';

jest.mock('../middleware/auth', () => ({
  requireAuth: () => (req: { rlsCtx: unknown }, _res: unknown, next: () => void) => {
    req.rlsCtx = { userId: OWNER, tenantId: '', isOwner: true, ownerId: OWNER }; next();
  },
}));
jest.mock('../lib/whatsapp', () => ({ sendTemplate: jest.fn(), sendText: jest.fn() }));
const sendMail = jest.fn();
const createTransport = jest.fn(() => ({ sendMail }));
jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: (...a: unknown[]) => (createTransport as jest.Mock)(...a) } }));

const quiet = {
  dateLabel: 'Thu, 10 Dec',
  rentLate: { count: 0, totalTtd: 0 },
  slipsToConfirm: 0, waApprovals: 0, urgentRepairs: 0,
  expensesToApprove: 0, expenseDrafts: 0, leasesEnding60d: 0, insuranceRenewals: 0,
};
let current = { ...quiet };
jest.mock('../lib/owner-brief', () => {
  const actual = jest.requireActual('../lib/owner-brief');
  return { ...actual, buildOwnerBrief: jest.fn(async () => current) };
});

import express from 'express';
import request from 'supertest';
import { dailyBriefRouter } from '../routes/daily-brief';
import { sendTemplate, sendText } from '../lib/whatsapp';
import { briefEmail, briefItemCount } from '../lib/owner-brief';
import { resetEmailTransport } from '../lib/email';

const app = express();
app.use(express.json());
app.use('/daily-brief', dailyBriefRouter);

beforeEach(() => {
  jest.clearAllMocks();
  resetEmailTransport();
  current = { ...quiet };
  process.env.SMTP_USER = 'robert@example.com';
  process.env.SMTP_PASS = 'app-password';
  delete process.env.OWNER_BRIEF_EMAIL;
  sendMail.mockResolvedValue({ messageId: '<m1@example.com>' });
});

describe('brief email content', () => {
  it('subject counts what needs you; links point into JAG', () => {
    const b = { ...quiet, rentLate: { count: 2, totalTtd: 8300 }, expenseDrafts: 3 };
    expect(briefItemCount(b)).toBe(2);
    const m = briefEmail(b);
    expect(m.subject).toBe('JAG brief, Thu, 10 Dec: 2 things need you');
    expect(m.text).toContain('Rent late: 2 (TT$8,300)');
    expect(m.html).toContain('https://jagcorporate.com/properties?tab=rent');
    expect(m.html).toContain('2 (TT$8,300)');
    expect(briefEmail({ ...quiet, urgentRepairs: 1 }).subject).toBe('JAG brief, Thu, 10 Dec: 1 thing needs you');
    expect(briefEmail(quiet).subject).toBe('JAG brief, Thu, 10 Dec: nothing needs you');
  });
});

describe('POST /daily-brief/send', () => {
  it('emails the brief to SMTP_USER via Gmail, and never touches WhatsApp', async () => {
    current = { ...quiet, urgentRepairs: 1 };
    const r = await request(app).post('/daily-brief/send').send({});
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ sent: true, via: 'email' });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: 'robert@example.com', pass: 'app-password' },
    }));
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe('robert@example.com');
    expect(mail.from).toBe('"JAG" <robert@example.com>');
    expect(mail.subject).toContain('1 thing needs you');
    expect(mail.html).toContain('Urgent repairs');
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('OWNER_BRIEF_EMAIL overrides the recipient', async () => {
    process.env.OWNER_BRIEF_EMAIL = 'other@example.com';
    current = { ...quiet, expenseDrafts: 2 };
    await request(app).post('/daily-brief/send').send({});
    expect(sendMail.mock.calls[0][0].to).toBe('other@example.com');
  });

  it('quiet day sends nothing unless forced', async () => {
    const r = await request(app).post('/daily-brief/send').send({});
    expect(r.body.data).toMatchObject({ sent: false, reason: 'nothing_due' });
    expect(sendMail).not.toHaveBeenCalled();
    const f = await request(app).post('/daily-brief/send').send({ force: true });
    expect(f.body.data.sent).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('email not set up → 503, nothing sent anywhere', async () => {
    delete process.env.SMTP_PASS;
    current = { ...quiet, urgentRepairs: 1 };
    const r = await request(app).post('/daily-brief/send').send({});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('EMAIL_NOT_SET');
    expect(sendMail).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it('Gmail refuses → 503 (never 502: Cloudflare swallows it), no WhatsApp fallback', async () => {
    sendMail.mockRejectedValueOnce(new Error('535 Username and Password not accepted'));
    current = { ...quiet, urgentRepairs: 1 };
    const r = await request(app).post('/daily-brief/send').send({});
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('BRIEF_SEND_FAILED');
    expect(sendText).not.toHaveBeenCalled();
  });

  it('GET previews subject and says whether email is set up', async () => {
    current = { ...quiet, leasesEnding60d: 1 };
    const r = await request(app).get('/daily-brief');
    expect(r.body.data).toMatchObject({ has_items: true, email_configured: true });
    expect(r.body.data.subject).toContain('1 thing needs you');
  });
});

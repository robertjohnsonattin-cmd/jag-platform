// Owner morning brief — by EMAIL (free). Switched from WhatsApp 2026-12-10 at Robert's
// request: Meta charges per template message; Gmail SMTP costs nothing.
//
// GET  /api/v1/daily-brief          the brief as JSON + the text/subject it would send (no side effects)
// POST /api/v1/daily-brief/send     email it to OWNER_BRIEF_EMAIL (default: SMTP_USER)  { force?: boolean }
//
// Called daily by jag-infra/scripts/daily-brief.sh (jag-cron-service → owner context).
// Quiet days (nothing to act on) send nothing unless force=true.
// WhatsApp is no longer used for the brief: nothing here calls lib/whatsapp.ts, so no
// Meta charge. The old template `jag_owner_daily_brief` is unused (never sent = never billed).

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireOwner } from '../middleware/owner';
import { logger } from '../lib/logger';
import { ok, err } from '../lib/response';
import { emailConfigured, sendEmail } from '../lib/email';
import { buildOwnerBrief, briefHasItems, briefAsText, briefEmail } from '../lib/owner-brief';

export const dailyBriefRouter = Router();
dailyBriefRouter.use(requireAuth());
dailyBriefRouter.use(requireOwner());

const SendSchema = z.object({ force: z.boolean().default(false) }).strict();

const briefRecipient = (): string | undefined => process.env.OWNER_BRIEF_EMAIL || process.env.SMTP_USER || undefined;

dailyBriefRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const brief = await buildOwnerBrief(req.rlsCtx.ownerId);
    const mail = briefEmail(brief);
    ok(res, { brief, has_items: briefHasItems(brief), subject: mail.subject, text: briefAsText(brief), email_configured: emailConfigured() });
  } catch (e) { next(e); }
});

dailyBriefRouter.post('/send', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = SendSchema.safeParse(req.body ?? {});
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Body may only contain { force: boolean }.'); return; }
    const to = briefRecipient();
    if (!emailConfigured() || !to) {
      err(res, 503, 'EMAIL_NOT_SET', 'Email is not set up: SMTP_USER and SMTP_PASS (Gmail app password) are needed.');
      return;
    }

    const { ownerId } = req.rlsCtx;
    const brief = await buildOwnerBrief(ownerId);
    if (!briefHasItems(brief) && !parsed.data.force) {
      logger.info({ entity: 'OWNER_BRIEF', action: 'SKIPPED_NOTHING_DUE', user_id: ownerId });
      ok(res, { sent: false, reason: 'nothing_due', brief });
      return;
    }

    try {
      await sendEmail({ to, ...briefEmail(brief) });
    } catch (e) {
      logger.error({ entity: 'OWNER_BRIEF', action: 'SEND_FAILED', user_id: ownerId, via: 'email', error_message: (e as Error).message });
      err(res, 502, 'BRIEF_SEND_FAILED', 'Emailing the brief failed.');
      return;
    }
    logger.info({ entity: 'OWNER_BRIEF', action: 'SENT', user_id: ownerId, via: 'email' });
    ok(res, { sent: true, via: 'email', brief });
  } catch (e) { next(e); }
});

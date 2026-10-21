// Owner morning brief over WhatsApp
//
// GET  /api/v1/daily-brief          the brief as JSON + the text it would send (no side effects)
// POST /api/v1/daily-brief/send     send it to JAG_OWNER_PHONE  { force?: boolean }
//
// Called daily by jag-infra/scripts/daily-brief.sh (jag-cron-service → owner
// context). Quiet days (nothing to act on) send nothing unless force=true.
// Uses approved template `jag_owner_daily_brief`; if that send fails (e.g. the
// template is still PENDING at Meta) it falls back to a free-form text, which
// Meta only delivers if Robert has messaged the business number in the last
// 24 hours — so the fallback is best-effort and the response says which path
// was used.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireOwner } from '../middleware/owner';
import { logger } from '../lib/logger';
import { ok, err } from '../lib/response';
import { sendTemplate, sendText } from '../lib/whatsapp';
import { buildOwnerBrief, briefHasItems, briefTemplateParams, briefAsText } from '../lib/owner-brief';

export const dailyBriefRouter = Router();
dailyBriefRouter.use(requireAuth());
dailyBriefRouter.use(requireOwner());

const SendSchema = z.object({ force: z.boolean().default(false) }).strict();

dailyBriefRouter.get('/', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const brief = await buildOwnerBrief(req.rlsCtx.ownerId);
    ok(res, { brief, has_items: briefHasItems(brief), text: briefAsText(brief) });
  } catch (e) { next(e); }
});

dailyBriefRouter.post('/send', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const parsed = SendSchema.safeParse(req.body ?? {});
    if (!parsed.success) { err(res, 422, 'VALIDATION_ERROR', 'Body may only contain { force: boolean }.'); return; }
    const to = process.env.JAG_OWNER_PHONE;
    if (!to) { err(res, 503, 'OWNER_PHONE_NOT_SET', 'JAG_OWNER_PHONE is not configured.'); return; }

    const { ownerId } = req.rlsCtx;
    const brief = await buildOwnerBrief(ownerId);
    if (!briefHasItems(brief) && !parsed.data.force) {
      logger.info({ entity: 'OWNER_BRIEF', action: 'SKIPPED_NOTHING_DUE', user_id: ownerId });
      ok(res, { sent: false, reason: 'nothing_due', brief });
      return;
    }

    let via: 'template' | 'text' | null = null;
    let templateError: string | null = null;
    try {
      await sendTemplate({
        to,
        templateName: 'jag_owner_daily_brief',
        components: [{ type: 'body', parameters: briefTemplateParams(brief).map(text => ({ type: 'text', text })) }],
      });
      via = 'template';
    } catch (e) {
      templateError = (e as Error).message;
      try {
        await sendText({ to, body: briefAsText(brief) });
        via = 'text';
      } catch (e2) {
        logger.error({ entity: 'OWNER_BRIEF', action: 'SEND_FAILED', user_id: ownerId, template_error: templateError, text_error: (e2 as Error).message });
        err(res, 502, 'BRIEF_SEND_FAILED', 'WhatsApp send failed (template and text fallback).');
        return;
      }
    }
    logger.info({ entity: 'OWNER_BRIEF', action: 'SENT', user_id: ownerId, via, template_error: templateError });
    ok(res, { sent: true, via, template_error: templateError, brief });
  } catch (e) { next(e); }
});

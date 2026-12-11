// Outgoing email for JAG's own notices to Robert (first user: the morning brief).
//
// Sends through Gmail's SMTP server as Robert's own Gmail account, signed in with a
// Gmail *app password* (not his real password). Free: Gmail allows ~500 messages a day.
//   SMTP_USER   the Gmail address it sends from
//   SMTP_PASS   the 16-character app password (lives only in /opt/jag/.env, STD-07)
//   SMTP_HOST / SMTP_PORT   optional, default smtp.gmail.com:465 (TLS)
// Not set = emailConfigured() is false and callers report "not set up"; nothing throws at import.
//
// Not tenant email: tenants are reached over WhatsApp (lib/whatsapp.ts). Not Documenso's
// email, which stays off (docker-compose "json" transport).

import nodemailer, { type Transporter } from 'nodemailer';

let transport: Transporter | null = null;

export function emailConfigured(): boolean {
  return !!(process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransport(): Transporter {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT ?? 465);
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST ?? 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }
  return transport;
}

export interface EmailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** Send one email. Throws on failure (caller decides how to report it). */
export async function sendEmail(msg: EmailInput): Promise<{ messageId: string }> {
  if (!emailConfigured()) throw new Error('Email is not set up (SMTP_USER / SMTP_PASS).');
  const info = await getTransport().sendMail({
    from: `"JAG" <${process.env.SMTP_USER}>`,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    ...(msg.html ? { html: msg.html } : {}),
  });
  return { messageId: info.messageId };
}

/** For tests: forget the cached connection so changed env vars take effect. */
export function resetEmailTransport(): void { transport = null; }

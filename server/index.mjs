// Production server: serves the built site from dist/ and receives contact
// form submissions at POST /api/contact.
//
// Each submission is
//   1. written to the log (always visible in the Railway dashboard),
//   2. appended to $DATA_DIR/submissions.jsonl when DATA_DIR is set (a Railway volume),
//   3. emailed to $NOTIFY_TO, with a thank-you email to the visitor, when
//      RESEND_API_KEY (preferred) or SMTP_HOST, SMTP_USER and SMTP_PASS are set.
//
// Environment: PORT, DATA_DIR, NOTIFY_TO, RESEND_API_KEY, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM.

import express from 'express';
import compression from 'compression';
import nodemailer from 'nodemailer';
import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = resolve(new URL('..', import.meta.url).pathname);
const dist = join(root, 'dist');
const port = Number(process.env.PORT || 8080);
const dataDir = process.env.DATA_DIR;
const notifyTo = process.env.NOTIFY_TO || 'Info@lucidaccuracy.com';
const PHONE = process.env.CONTACT_PHONE || '+1 307-999-9564';

export const SERVICES = JSON.parse(readFileSync(join(root, 'src/data/contact-services.json'), 'utf8')).map((s) => s.value);

// Email goes through Resend's HTTPS API when RESEND_API_KEY is set (works on every
// Railway plan), otherwise through SMTP (Railway allows SMTP on the Pro plan only).
const smtp =
  process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS
    ? nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 465),
        secure: Number(process.env.SMTP_PORT || 465) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      })
    : null;

const resend = process.env.RESEND_API_KEY
  ? {
      name: 'Resend',
      async sendMail({ from, to, replyTo, subject, text, html }) {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, to: [to], reply_to: replyTo ? [replyTo] : undefined, subject, text, html }),
          signal: AbortSignal.timeout(15000),
        });
        const body = await res.text();
        if (!res.ok) throw new Error(`Resend ${res.status}: ${body}`);
        return JSON.parse(body);
      },
      // Ask Resend about the key and the sending domain; a sending-only key can't list domains, which is fine.
      async verify() {
        const res = await fetch('https://api.resend.com/domains', {
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
          signal: AbortSignal.timeout(15000),
        });
        const body = await res.text();
        if (res.ok) {
          const list = JSON.parse(body).data || [];
          console.log(`[contact] Resend domains: ${list.map((d) => `${d.name} (${d.status})`).join(', ') || 'none'}`);
          // An unverified domain can't send: log the DNS records it needs and ask Resend to check them.
          for (const d of list.filter((x) => x.status !== 'verified')) {
            const auth = { Authorization: `Bearer ${process.env.RESEND_API_KEY}` };
            const info = await (await fetch(`https://api.resend.com/domains/${d.id}`, { headers: auth })).json();
            for (const r of info.records || [])
              console.log(`[contact] Resend DNS for ${d.name}: ${r.type} ${r.name} -> ${r.value}${r.priority ? ` (priority ${r.priority})` : ''} [${r.status}]`);
            await fetch(`https://api.resend.com/domains/${d.id}/verify`, { method: 'POST', headers: auth });
          }
          return;
        }
        if (/restricted_api_key/.test(body)) return; // valid sending-only key
        throw new Error(`Resend ${res.status}: ${body}`);
      },
    }
  : null;

const mailer = resend || (smtp && { name: `SMTP ${process.env.SMTP_HOST}`, sendMail: (m) => smtp.sendMail(m), verify: () => smtp.verify() });

// ---------- validation ----------
const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');
const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);

export function validate(body) {
  const data = {
    name: clean(body.name, 120),
    email: clean(body.email, 200),
    phone: clean(body.phone, 40),
    company: clean(body.company, 160),
    country: clean(body.country, 80),
    services: (Array.isArray(body.services) ? body.services : [body.services]).map((s) => clean(s, 80)).filter((s) => SERVICES.includes(s)),
    message: typeof body.message === 'string' ? body.message.trim().slice(0, 4000) : '',
    consent: body.consent === true || body.consent === 'on' || body.consent === 'true',
  };
  const errors = {};
  if (data.name.length < 2) errors.name = 'Enter your name.';
  if (!emailOk(data.email)) errors.email = 'Enter an email address like name@company.com.';
  if (data.phone && !/^[+()\d\s.-]{6,}$/.test(data.phone)) errors.phone = 'Enter a phone number using digits, spaces or +.';
  if (!data.services.length) errors.services = 'Choose at least one service you are interested in.';
  if (data.message.length < 10) errors.message = 'Tell us a little more: at least 10 characters.';
  if (!data.consent) errors.consent = 'Please agree to the privacy policy so we can reply.';
  return { data, errors };
}

// ---------- simple per-IP rate limit ----------
const hits = new Map();
const limited = (ip) => {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 5;
};
setInterval(() => hits.clear(), 60 * 60 * 1000).unref();

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function deliver(sub) {
  console.log('[contact] submission', JSON.stringify(sub));
  if (dataDir) {
    await mkdir(dataDir, { recursive: true });
    await appendFile(join(dataDir, 'submissions.jsonl'), JSON.stringify(sub) + '\n');
  }
  if (!mailer) return;
  const from = process.env.MAIL_FROM || `LucidAccuracy <${process.env.SMTP_USER || notifyTo}>`;
  const rows = [
    ['Name', sub.name],
    ['Email', sub.email],
    ['Phone', sub.phone || '—'],
    ['Company', sub.company || '—'],
    ['Country', sub.country || '—'],
    ['Interested in', sub.services.join(', ')],
    ['Page', sub.page || '—'],
    ['Received', sub.receivedAt],
    ['Reference', sub.id],
  ];
  const font = 'font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933';
  const table = rows.map(([k, v]) => `<tr><td style="color:#555;padding:6px 12px 6px 0;vertical-align:top"><b>${k}</b></td><td style="padding:6px 0">${escape(v)}</td></tr>`).join('');

  // 1. Notification to the team. 2. Thank-you to the visitor. Sent separately so one failing doesn't stop the other.
  const results = await Promise.allSettled([
    mailer.sendMail({
      from,
      to: notifyTo,
      replyTo: `${sub.name} <${sub.email}>`,
      subject: `New enquiry: ${sub.services.join(', ')} — ${sub.name}${sub.company ? `, ${sub.company}` : ''}`,
      text: `New enquiry from the website.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nMessage:\n${sub.message}\n\nReply to this email to answer ${sub.name} directly.`,
      html: `<div style="${font}"><p>New enquiry from the website.</p><table style="border-collapse:collapse;${font}">${table}</table><p><b>Message</b></p><p style="white-space:pre-wrap">${escape(sub.message)}</p><p style="color:#555">Reply to this email to answer ${escape(sub.name)} directly.</p></div>`,
    }),
    mailer.sendMail({
      from,
      to: `${sub.name} <${sub.email}>`,
      replyTo: notifyTo,
      subject: 'Thank you for contacting LucidAccuracy',
      text: [
        `Hi ${sub.name},`,
        '',
        'Thank you for getting in touch with LucidAccuracy. We have received your request and someone from our team will contact you within 24–48 hours.',
        '',
        `You asked about: ${sub.services.join(', ')}`,
        `Your reference: ${sub.id}`,
        '',
        'Your message:',
        sub.message,
        '',
        `If you need us sooner, reply to this email or call ${PHONE}.`,
        '',
        'Kind regards,',
        'The LucidAccuracy team',
        'https://lucidaccuracy.com',
      ].join('\n'),
      html: `<div style="${font};max-width:560px">
<p>Hi ${escape(sub.name)},</p>
<p>Thank you for getting in touch with LucidAccuracy. We have received your request and someone from our team will contact you within <b>24–48 hours</b>.</p>
<table style="border-collapse:collapse;${font}"><tr><td style="color:#555;padding:4px 12px 4px 0"><b>You asked about</b></td><td>${escape(sub.services.join(', '))}</td></tr><tr><td style="color:#555;padding:4px 12px 4px 0"><b>Your reference</b></td><td>${escape(sub.id)}</td></tr></table>
<p style="margin-top:18px"><b>Your message</b></p>
<p style="white-space:pre-wrap;background:#f4f7f6;padding:12px 14px;border-radius:8px">${escape(sub.message)}</p>
<p>If you need us sooner, reply to this email or call <a href="tel:${PHONE.replace(/[^+\d]/g, '')}">${PHONE}</a>.</p>
<p>Kind regards,<br>The LucidAccuracy team<br><a href="https://lucidaccuracy.com">lucidaccuracy.com</a></p>
</div>`,
    }),
  ]);
  results.forEach((r, i) => {
    const what = i === 0 ? `notification to ${notifyTo}` : `thank-you to ${sub.email}`;
    if (r.status === 'fulfilled') console.log(`[contact] sent ${what} (${sub.id})`);
    else console.error(`[contact] failed to send ${what} (${sub.id})`, r.reason);
  });
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(compression());

// Old URLs from the previous website: one permanent redirect straight to the new page.
const REDIRECTS = JSON.parse(readFileSync(join(root, 'src/data/redirects.json'), 'utf8'));
app.use((req, res, next) => {
  const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
  const to = REDIRECTS[path];
  if (to && to !== req.path) return res.redirect(301, to);
  next();
});

// One canonical host: www.lucidaccuracy.com -> lucidaccuracy.com.
app.use((req, res, next) => {
  if (req.hostname === 'www.lucidaccuracy.com') return res.redirect(301, `https://lucidaccuracy.com${req.originalUrl}`);
  next();
});

app.post('/api/contact', express.json({ limit: '20kb' }), express.urlencoded({ extended: false, limit: '20kb' }), async (req, res) => {
  const body = req.body || {};
  // Honeypot: real visitors never see or fill this field.
  if (body.website) return res.json({ ok: true, id: randomUUID() });
  if (limited(req.ip)) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again in a few minutes, or email Info@lucidaccuracy.com.' });
  const { data, errors } = validate(body);
  if (Object.keys(errors).length) return res.status(422).json({ ok: false, errors });
  const sub = { id: randomUUID(), receivedAt: new Date().toISOString(), page: clean(body.page, 200), ...data };
  try {
    await deliver(sub);
    res.json({ ok: true, id: sub.id });
  } catch (err) {
    console.error('[contact] delivery failed', err);
    // The submission is already in the log; tell the visitor it was received.
    res.json({ ok: true, id: sub.id });
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, email: Boolean(mailer), storage: Boolean(dataDir) }));

app.use(
  express.static(dist, {
    extensions: ['html'],
    setHeaders(res, path) {
      if (/\/(_astro|og|audio|flags|video|images)\//.test(path)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else if (path.endsWith('.html')) res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    },
  }),
);

// Folder URLs without a trailing slash redirect, as the static host did.
app.use((req, res, next) => {
  if (!req.path.endsWith('/') && existsSync(join(dist, req.path, 'index.html'))) return res.redirect(308, req.path + '/');
  next();
});

app.use((_req, res) => res.status(404).sendFile(join(dist, '404.html')));

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  app.listen(port, () => console.log(`LucidAccuracy listening on ${port} (email ${mailer ? 'on' : 'off'}, storage ${dataDir || 'off'})`));
  // Check the mailbox login once at startup so a wrong password shows up in the log straight away.
  mailer?.verify().then(
    () => console.log(`[contact] email ready via ${mailer.name}`),
    (err) => console.error(`[contact] email login FAILED via ${mailer.name}: ${err.message}`),
  );
}

export default app;

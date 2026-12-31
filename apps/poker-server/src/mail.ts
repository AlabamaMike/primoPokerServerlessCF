import { signal } from './inbox';
import { EmailMessage } from 'cloudflare:email';
import { z } from 'zod';
const messages = {
  verify: [
    'noreply',
    'Verify your email',
    'Enter this code in Primo Poker to confirm your email address.',
  ],
  reset: [
    'security',
    'Reset your password',
    'Enter this code in Primo Poker to choose a new password.',
  ],
  security: [
    'security',
    'Your password was changed',
    'Your password has changed and all sessions have been signed out. If this was unexpected, secure your email and contact support from Primo Poker.',
  ],
  support: [
    'support',
    'Your support case has an update',
    'Sign in to Primo Poker and open your support cases to read the latest response.',
  ],
  tournament: [
    'tournaments',
    'Your tournament starts soon',
    'Sign in to Primo Poker and check your registered tournaments for the latest start time.',
  ],
} as const;
type Kind = keyof typeof messages;
export interface MailEnv {
  DB: D1Database;
  EMAIL?: SendEmail;
  ENVIRONMENT: string;
}
const hour = 3600000;
const safeCode = /^[a-f0-9]{48}$/;
export function template(kind: Kind, stage: boolean, code?: string) {
  const [sender, title, copy] = messages[kind];
  const needsCode = kind === 'verify' || kind === 'reset';
  if (needsCode ? !code || !safeCode.test(code) : code !== undefined)
    throw Error('Invalid mail parameters');
  const subject = (stage ? '[Staging] ' : '') + 'Primo Poker | ' + title;
  const footer = needsCode
    ? 'This code expires in 15 minutes. Never share it, even with support. If you did not request it, ignore this message.'
    : kind === 'security'
      ? 'Primo Poker staff will never ask for your password.'
      : 'You can change notification preferences in your account settings.';
  const text = [stage ? 'PRIMO POKER / STAGING' : 'PRIMO POKER', title, copy, code, footer]
    .filter(Boolean)
    .join('\n\n');
  // All content is fixed except a validated opaque code. Never include a
  // username, case text, tournament title, redirect URL or tracking pixel.
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
 <body style="margin:0;background:#edf3ef;color:#14352f;font-family:Arial,sans-serif">
 <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
 <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:544px;background:white;border-radius:14px">
 <tr><td style="background:#103b32;color:#fff;border-radius:14px 14px 0 0;padding:24px 30px;letter-spacing:2px;font-weight:bold"><span style="color:#8de1be;font-size:24px">♠</span> PRIMO POKER${stage ? ' · STAGING' : ''}</td></tr>
 <tr><td style="padding:30px"><h1 style="font-size:25px;margin:0 0 14px">${title}</h1><p style="font-size:16px;line-height:1.55">${copy}</p>
 ${code ? '<div style="word-break:break-all;overflow-wrap:anywhere;padding:18px;border-radius:8px;background:#edf6f0;font:16px/1.6 monospace">' + code + '</div>' : ''}
 <p style="color:#47635d;font-size:14px;line-height:1.6;margin:22px 0 0">${footer}</p></td></tr></table></td></tr></table></body></html>`;
  return { from: sender + '@mail.primopoker.club', subject, html, text };
}
const encode = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .match(/.{1,76}/g)!
    .join('\r\n');
export function mime(to: string, m: ReturnType<typeof template>) {
  if (!z.string().email().max(254).safeParse(to).success || /[\r\n]/.test(to))
    throw Error('Invalid recipient');
  const boundary = 'primo-' + crypto.randomUUID();
  const part = (type: string, content: string) => [
    '--' + boundary,
    'Content-Type: text/' + type + '; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encode(content),
  ];
  return [
    'From: Primo Poker <' + m.from + '>',
    'To: ' + to,
    'Subject: ' + m.subject,
    'Message-ID: <' + crypto.randomUUID() + '@mail.primopoker.club>',
    'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
    ...part('plain', m.text),
    ...part('html', m.html),
    '--' + boundary + '--',
    '',
  ].join('\r\n');
}
export async function track(db: D1Database, kind: Kind | 'staff', outcome: string) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO mail_events VALUES(?,?,?,1,?)
 ON CONFLICT(hour,kind,outcome) DO UPDATE SET volume=volume+1, updated=excluded.updated`
    )
    .bind(Math.floor(now / hour), kind, outcome, now)
    .run();
}
async function claim(db: D1Database, key: string, expires: number, limit: number) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const bucket = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return !!(
    await db
      .prepare(
        `INSERT INTO mail_guard VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts<?`
      )
      .bind(bucket, expires, limit)
      .run()
  ).meta.changes;
}
export async function send(env: MailEnv, to: string, kind: Kind, code?: string) {
  if (!env.EMAIL) return false;
  let outcome = 'failed';
  try {
    const window = Math.floor(Date.now() / hour);
    if (
      !(await claim(env.DB, window + '/' + kind + '/' + to.toLowerCase(), (window + 1) * hour, 5))
    )
      outcome = 'limited';
    else {
      const msg = template(kind, env.ENVIRONMENT !== 'production', code);
      await env.EMAIL.send(new EmailMessage(msg.from, to, mime(to, msg)));
      outcome = 'accepted';
    }
  } catch (error) {
    const key = (error as { code?: string })?.code;
    if (key === 'E_RECIPIENT_SUPPRESSED' || key === 'E_RECIPIENT_NOT_ALLOWED') outcome = 'blocked';
    if (key === 'E_RATE_LIMIT_EXCEEDED') outcome = 'limited';
  }
  // A counter outage must not invalidate a code already accepted by Cloudflare.
  await track(env.DB, kind, outcome).catch(() => console.warn('Mail counters unavailable'));
  return outcome === 'accepted';
}
export async function notify(
  env: MailEnv,
  player: string,
  kind: 'support' | 'security' | 'tournament',
  event?: string
) {
  if (!env.EMAIL) return;
  const email = await env.DB.prepare(
    `SELECT p.email FROM players p JOIN player_security s ON s.player=p.id AND s.verified_email=p.email
 LEFT JOIN mail_preferences m ON m.player=p.id AND m.address=p.email
 WHERE p.id=? AND (?='security' OR NOT EXISTS(SELECT 1 FROM inbox_settings WHERE player=p.id AND quiet_until>unixepoch()*1000)) AND (?='security' OR (?='support' AND m.support=1) OR (?='tournament' AND m.tournaments=1))`
  )
    .bind(player, kind, kind, kind, kind)
    .first<string>('email');
  if (!email || email.endsWith('.invalid')) return;
  if (event && !(await claim(env.DB, kind + '/' + event + '/' + player, Date.now() + 86400000, 1)))
    return;
  await send(env, email, kind);
}
export async function reminders(env: MailEnv & { LOBBY_COORDINATOR: DurableObjectNamespace }) {
  const ns = env.LOBBY_COORDINATOR;
  for (let offset = 0; ; offset += 100) {
    const r = await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/staff', {
      method: 'POST',
      body: JSON.stringify({ kind: 'reminders', offset }),
    });
    if (!r.ok) throw Error('Tournament reminder scan unavailable');
    const rows = await r.json<{ player: string; event: string; starts: number }[]>();
    for (let i = 0; i < rows.length; i += 5)
      await Promise.all(
        rows
          .slice(i, i + 5)
          .map(x =>
            x.starts > Date.now()
              ? Promise.all([
                  signal(env, x.player, 'tournament', x.event, x.event),
                  notify(env, x.player, 'tournament', x.event),
                ])
              : undefined
          )
      );
    if (rows.length < 100) break;
  }
}

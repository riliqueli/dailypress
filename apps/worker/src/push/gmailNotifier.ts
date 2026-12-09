import type { Env } from '../core.ts';
import { appOrigin } from '../core.ts';
import type { DeliveryResult } from './webPush.ts';
import { retrySeconds } from './webPush.ts';

export async function sendGmailReminder(
  env: Env, digestId: string, count: number, send = fetch
): Promise<DeliveryResult> {
  if (!env.GMAIL_TO || !env.MAIL_FROM || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.GMAIL_TO)) return { status: 'terminal' };
  const message = {
    from: env.MAIL_FROM, to: env.GMAIL_TO,
    subject: 'DailyPress 每日三报汇总',
    text: '今日新到 ' + count + ' 篇日报。\n\n' + appOrigin(env) + '/digest/' + digestId
  };
  try {
    if (env.EMAIL) {
      const result = await env.EMAIL.send(message);
      return { status: 'accepted', id: result?.messageId };
    }
    if (!env.RESEND_API_KEY) return { status: 'terminal' };
    const response = await send('https://api.resend.com/emails', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json',
        'Idempotency-Key': 'daily-reader/digest/' + digestId },
      body: JSON.stringify(message)
    });
    if (response.ok) {
      const payload: { id?: string } = await response.json();
      return { status: 'accepted', id: payload.id };
    }
    if (response.status === 429 || response.status >= 500) {
      return { status: 'retryable', retryAfter: retrySeconds(response.headers.get('Retry-After'), Date.now()) };
    }
    return { status: 'terminal' };
  } catch { return { status: 'unknown' }; }
}

import { sha256Hex } from '@daily-reader/contract';
import { encoder } from '../core.ts';

function fold(line: string) {
  const segments: string[] = [];
  let current = '', bytes = 0;
  for (const c of line) {
    const length = encoder.encode(c).length;
    if (bytes + length > 75) { segments.push(current); current = ' '; bytes = 1; }
    current += c;
    bytes += length;
  }
  return [...segments, current].join('\r\n');
}
export function calendarText(origin: string) {
  const home = new URL('/', origin);
  const escapeText = (input: string) => input.replace(/\\/g, '\\\\').replace(/[\r\n]+/g, '\\n')
    .replace(/;/g, '\\;').replace(/,/g, '\\,');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DailyPress//Daily Reader//ZH', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', 'UID:daily-reader-1830@' + home.hostname, 'DTSTAMP:20261207T000000Z',
    'DTSTART:20261207T103000Z', 'RRULE:FREQ=DAILY', 'SUMMARY:' + escapeText('DailyPress 每日三报汇总'),
    'URL:' + home.href, 'END:VEVENT', 'END:VCALENDAR'
  ].map(fold).join('\r\n') + '\r\n';
}
export async function icsFeed(request: Request, origin: string) {
  const payload = calendarText(origin);
  const etag = '"' + await sha256Hex(payload) + '"';
  const headers = { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ETag: etag };
  return request.headers.get('If-None-Match') === etag ?
    new Response(null, { status: 304, headers }) : new Response(payload, { headers });
}

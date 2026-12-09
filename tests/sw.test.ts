import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../apps/web/public/sw.js', import.meta.url), 'utf8');
const origin = 'https://daily-reader.example';
const digestId = '01JF3000000000000000000001';

test('M3 SW consumes the five Worker fields and only acknowledges after display', async () => {
  const handlers = new Map<string, (event: object) => void>();
  const calls: unknown[] = [];
  const self = {
    location: { origin },
    registration: { showNotification: async (title: string, options: object) => { calls.push([title, options]); } },
    clients: { matchAll: async () => [], openWindow: async (target: string) => { calls.push(target); } },
    addEventListener: (name: string, handler: (event: object) => void) => handlers.set(name, handler)
  };
  runInNewContext(script, {
    self, URL, fetch: async (path: string, options: RequestInit) => { calls.push([path, options]); }
  });
  let pending: Promise<unknown> | undefined;
  const waitUntil = (promise: Promise<unknown>) => { pending = promise; };
  handlers.get('push')!({ waitUntil, data: { json: () => ({
    title: '日报', body: '新到两篇', digestId, ackTicket: 'receipt', url: '/digest/' + digestId
  }) } });
  await pending;
  const [title, options] = calls[0] as [string, { body: string; data: { url: string; digestId: string } }];
  assert.equal(title, '日报');
  assert.equal(options.body, '新到两篇');
  assert.equal(options.data.digestId, digestId);
  assert.equal(options.data.url, '/digest/' + digestId);
  const [path, post] = calls[1] as [string, RequestInit];
  assert.equal(path, '/v1/push/ack');
  assert.equal(post.credentials, 'omit');
  assert.deepEqual(JSON.parse(String(post.body)), { ackTicket: 'receipt' });
  handlers.get('notificationclick')!({ waitUntil, notification: {
    close() {}, data: { url: 'https://elsewhere.example/', digestId }
  } });
  await pending;
  assert.equal(calls[2], '/digest/' + digestId);
  handlers.get('notificationclick')!({ waitUntil, notification: {
    close() {}, data: { url: 'https://elsewhere.example/' }
  } });
  await pending;
  assert.equal(calls[3], '/');
});

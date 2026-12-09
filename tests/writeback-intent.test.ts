import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex, WRITEBACK_INTENT_DIVERGED, WRITEBACK_INTENT_NOT_APPLIED } from '@daily-reader/contract';
import { recoverWriteIntent, writeWithIntent, type WriteIntent } from '../apps/obsidian-plugin/src/writeIntent.ts';

async function fixture() {
  const [before, after] = await Promise.all([sha256Hex('original'), sha256Hex('patched')]);
  const intent: WriteIntent = {
    repoPath: '艺术指导日报/01-日报/验收.md',
    origin: 'https://daily-reader.local',
    beforeSha256: before,
    expectedAfterSha256: after,
    ack: { jobId: 'job', writerEpoch: 1, leaseToken: 'example-lease-token', targetRev: 3,
      outcome: 'applied_local', localFileSha256: after, localLineByteHash: null,
      localLineContentHash: null, blockEol: null, eofFlag: null }
  };
  let journal = '';
  let disk = before;
  const persist = async (value: WriteIntent) => { journal = JSON.stringify(value); };
  const readDisk = async () => disk;
  const restart = () => recoverWriteIntent(JSON.parse(journal), disk);
  return { intent, persist, readDisk, restart, get journal() { return journal; }, set disk(value: string) { disk = value; } };
}

test('W1 waits for a durable intent before attempting to write', async () => {
  const { intent } = await fixture();
  await assert.rejects(writeWithIntent(intent, async () => { throw new Error('saveData failed'); },
    async () => assert.fail('disk modified before journal was durable'), async () => assert.fail('unexpected readback')), /saveData failed/);
});

test('W1 restarts after applying exact bytes with the same journaled ACK', async () => {
  const f = await fixture();
  await assert.rejects(writeWithIntent(f.intent, f.persist, async () => {
    assert.ok(f.journal);
    f.disk = f.intent.expectedAfterSha256;
    throw new Error('interrupted after write');
  }, f.readDisk), /interrupted after write/);
  assert.deepEqual(f.restart(), f.intent.ack);
  assert.deepEqual(f.restart(), f.intent.ack);
});

test('W1 restart releases untouched bytes and blocks a third byte state', async () => {
  const f = await fixture();
  await assert.rejects(writeWithIntent(f.intent, f.persist, async () => { throw new Error('interrupted before write'); },
    f.readDisk), /interrupted before write/);
  const keys = { jobId: f.intent.ack.jobId, targetRev: 3, writerEpoch: 1, leaseToken: f.intent.ack.leaseToken };
  assert.deepEqual(f.restart(), { ...keys, outcome: 'retryable', errorCode: WRITEBACK_INTENT_NOT_APPLIED });
  f.disk = await sha256Hex('concurrent edit');
  assert.deepEqual(f.restart(), { ...keys, outcome: 'blocked', errorCode: WRITEBACK_INTENT_DIVERGED });
  assert.deepEqual(recoverWriteIntent(f.intent, null), f.restart());
});

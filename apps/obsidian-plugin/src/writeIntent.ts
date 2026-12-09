import { WRITEBACK_INTENT_DIVERGED, WRITEBACK_INTENT_NOT_APPLIED } from '@daily-reader/contract';
import type { WritebackAckRequest } from '@daily-reader/contract';

export type WriteIntent = {
  repoPath: string;
  origin: string;
  beforeSha256: string;
  expectedAfterSha256: string;
  ack: Extract<WritebackAckRequest, { outcome: 'applied_local' }>;
};

function unconfirmedAck(intent: WriteIntent, unchanged: boolean): WritebackAckRequest {
  const { jobId, targetRev, writerEpoch, leaseToken } = intent.ack;
  const attempt = { jobId, targetRev, writerEpoch, leaseToken };
  return unchanged
    ? { ...attempt, outcome: 'retryable', errorCode: WRITEBACK_INTENT_NOT_APPLIED }
    : { ...attempt, outcome: 'blocked', errorCode: WRITEBACK_INTENT_DIVERGED };
}

export function recoverWriteIntent(intent: WriteIntent, diskSha256: string | null): WritebackAckRequest {
  if (diskSha256 === intent.expectedAfterSha256) return intent.ack;
  return unconfirmedAck(intent, diskSha256 === intent.beforeSha256);
}

export async function writeWithIntent(intent: WriteIntent, persist: (intent: WriteIntent) => Promise<void>,
  writeIfCurrent: () => Promise<boolean>, readDiskSha: () => Promise<string | null>): Promise<WritebackAckRequest> {
  await persist(intent);
  if (!await writeIfCurrent()) return unconfirmedAck(intent, true);
  return recoverWriteIntent(intent, await readDiskSha());
}

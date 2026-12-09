import type { AnnotationRecord, WritebackStatus } from '@daily-reader/contract';

export const WB_LABELS: Record<WritebackStatus, string> = {
  pending: '待写回原笔记',
  leased: '插件写回中',
  applied_local: '已落盘本地',
  verified_remote: '已验证入库',
  conflict: '发现本地冲突',
  blocked: '写回已暂停',
  retryable: '待重试写回',
  superseded: '已由新版本覆盖',
};

export const WB_REASON_LABELS: Record<string, string> = {
  consumer_filter_pending: '等待消费端过滤放行',
  production_write_disabled: '服务端写回开关未开启',
  lease_recovery_required: '上次同步中断，正待插件核对恢复',
  FILE_OPEN_IN_EDITOR: '原笔记正在 Obsidian 编辑中，关闭或切走后自动重试',
  CONCURRENT_DISK_CHANGE: '磁盘文件同步变动，下轮自动重试',
  prior_conflict_requires_review: '前序冲突未处理，暂缓后续写回',
  local_manual_conversion_required: '需在 Obsidian 中手动整理该行',
  document_path_inactive: '原笔记路径已归档或移动',
  LOCAL_FILE_MISSING: '本机未找到对应原笔记文件',
  ORPHAN_MANAGED_LINE: '检测到残留批注行但托管标记已丢失',
  MANAGED_LINE_OUTSIDE_BLOCK: '检测到托管标记外残留的批注行，请手动核对',
  MANAGED_LINE_MODIFIED_LOCALLY: '原笔记中该批注行已被本地手动修改',
  MANAGED_LINE_MODIFIED_LOCALLY_ON_DELETE: '删除前检测到本地手动修改了该批注行',
  MANAGED_BLOCK_MISSING_ON_UPDATE: '原笔记托管区块已不存在',
  WRITEBACK_INTENT_NOT_APPLIED: '上次写盘前中断，下轮自动重试',
  WRITEBACK_INTENT_DIVERGED: '写盘中断后文件已变化，已安全暂停请核对',
  WRITEBACK_PATH_REJECTED: '文件路径未通过安全白名单',
};

export function formatWritebackStatus(ann: AnnotationRecord): string {
  const base = WB_LABELS[ann.writeback.status] ?? ann.writeback.status;
  if (ann.deletedAt) {
    if (ann.writeback.status === 'pending' || ann.writeback.status === 'retryable') return '待从原笔记移除';
    if (ann.writeback.status === 'leased') return '插件移除中';
    if (ann.writeback.status === 'applied_local') return '已从本地移除';
    if (ann.writeback.status === 'verified_remote') return '已同步移除';
  }
  return base;
}

export function formatBlockedReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return WB_REASON_LABELS[reason] ?? reason;
}

export function needsDeleteAttention(ann: AnnotationRecord): boolean {
  if (!ann.deletedAt) return false;
  return (
    ann.writeback.status === 'pending' ||
    ann.writeback.status === 'leased' ||
    ann.writeback.status === 'retryable' ||
    ann.writeback.status === 'conflict' ||
    ann.writeback.status === 'blocked'
  );
}

export function hasActiveWriteback(ann: AnnotationRecord): boolean {
  const s = ann.writeback.status;
  return s === 'pending' || s === 'leased' || s === 'retryable' || s === 'applied_local';
}

import React, { useEffect, useState } from 'react';
import type { Scope } from '@daily-reader/contract';
import { api, ApiClientError, type DeviceInfo } from '../lib/api.ts';

export type ThemeMode = 'paper' | 'ink';
export type FontSizeMode = 'compact' | 'standard' | 'large';
export const APP_BUILD_ID = 'v2026.12.09-r1';

interface SettingsModalProps {
  theme: ThemeMode;
  fontSize: FontSizeMode;
  vapidPublicKey: string | null;
  onChangeTheme: (t: ThemeMode) => void;
  onChangeFontSize: (s: FontSizeMode) => void;
  onClose: () => void;
  onLoggedOut: () => Promise<void>;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  theme,
  fontSize,
  vapidPublicKey,
  onChangeTheme,
  onChangeFontSize,
  onClose,
  onLoggedOut,
}) => {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [pairCode, setPairCode] = useState('');
  const [pairScope, setPairScope] = useState<Scope>('user_session');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [icsUrl, setIcsUrl] = useState<string | null>(null);
  const [pushStatus, setPushStatus] = useState<string>('');

  async function refreshDevices() {
    try {
      const res = await api.devices();
      setDevices(res.devices);
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    refreshDevices();
    if ('Notification' in window) {
      setPushStatus(Notification.permission === 'granted' ? '已授权通知' : Notification.permission === 'denied' ? '已被浏览器禁止' : '未开启');
    } else {
      setPushStatus('当前浏览器不支持 Web Push');
    }
  }, []);

  async function handleApprovePair(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setErr(null);
    try {
      const res = await api.approvePairing(pairCode.trim(), pairScope);
      const scopeLabel =
        res.scope === 'agent_writeback'
          ? 'Obsidian 写回插件'
          : res.scope === 'agent_kindle'
            ? 'Kindle 本地同步脚本'
            : '阅读设备';
      setMsg(`已批准「${res.deviceName}」接入（${scopeLabel}）`);
      setPairCode('');
      refreshDevices();
    } catch (e2) {
      setErr(e2 instanceof ApiClientError ? e2.message : '配对码无效或已过期');
    }
  }

  async function handleEnablePush() {
    setMsg(null);
    setErr(null);
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setErr('请将本站「添加到主屏幕」以独立全屏 PWA 打开后再开启推送。');
      return;
    }
    if (!vapidPublicKey) {
      setErr('服务端尚未配置 VAPID 公钥（部署配好 VAPID_PUBLIC_KEY 后即可开启）。');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setErr('未授予系统通知权限');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const applicationServerKey = urlBase64ToUint8Array(vapidPublicKey);
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const existingKey = new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0));
        if (existingKey.length !== applicationServerKey.length ||
            existingKey.some((byte, index) => byte !== applicationServerKey[index])) {
          await sub.unsubscribe();
          sub = null;
        }
      }
      sub ??= await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey as BufferSource,
      });
      await api.subscribePush({
        endpoint: sub.endpoint,
        keys: {
          p256dh: bytesToBase64Url(sub.getKey('p256dh')),
          auth: bytesToBase64Url(sub.getKey('auth')),
        },
      });
      setPushStatus('已订阅 18:30 滚动晚报推送');
      setMsg('Web Push 推送已启用！未回执时将于 18:45 自动补发 Gmail 提醒。');
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '开启 Web Push 失败');
    }
  }

  async function handleRotateIcs() {
    setMsg(null);
    setErr(null);
    try {
      const { token } = await api.rotateCalendarToken();
      const url = `${window.location.origin}/v1/calendar/${token}.ics`;
      setIcsUrl(url);
      setMsg('已生成新的每日 18:30 私有日历订阅链接（旧链接自动失效）。');
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '生成日历链接失败');
    }
  }

  async function handleLogout() {
    setErr(null);
    try {
      // Revocation occurs on the server before the local session is cleared.
      await api.logout();
    } catch (error) {
      if (!(error instanceof ApiClientError && (error.status === 401 || error.code === 'DEVICE_REVOKED'))) {
        setErr('暂时无法退出，请联网后重试。');
        return;
      }
    }
    await onLoggedOut();
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.getRegistration().then(async reg => {
        if (!reg) return;
        (await reg.getNotifications()).forEach(notification => notification.close());
        await (await reg.pushManager.getSubscription())?.unsubscribe();
      }).catch(() => undefined);
    }
  }

  return (
    <div className="dp-backdrop" onClick={onClose}>
      <div className="dp-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dp-modal-header">
          <h2>编辑部设置与设备配对</h2>
          <button type="button" className="dp-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="dp-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {msg && <div style={{ padding: '9px 12px', border: '1px solid var(--accent-study)', background: 'var(--bg-surface)', color: 'var(--accent-study)', fontSize: 13 }}>{msg}</div>}
          {err && <div className="dp-alert">{err}</div>}

          {/* 排版与纸色 */}
          <section>
            <div className="dp-col-kicker" style={{ marginBottom: 8 }}>TYPOGRAPHY · 阅读排版</div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <div className="dp-binary-switch">
                <button type="button" className={theme === 'paper' ? 'active' : ''} onClick={() => onChangeTheme('paper')}>暖纸日间</button>
                <button type="button" className={theme === 'ink' ? 'active' : ''} onClick={() => onChangeTheme('ink')}>墨夜暗色</button>
              </div>
              <div className="dp-binary-switch">
                <button type="button" className={fontSize === 'compact' ? 'active' : ''} onClick={() => onChangeFontSize('compact')}>紧凑</button>
                <button type="button" className={fontSize === 'standard' ? 'active' : ''} onClick={() => onChangeFontSize('standard')}>标准</button>
                <button type="button" className={fontSize === 'large' ? 'active' : ''} onClick={() => onChangeFontSize('large')}>大字</button>
              </div>
            </div>
          </section>

          {/* 18:30 推送与日历订阅 */}
          <section style={{ paddingTop: 14, borderTop: '1px solid var(--rule-hairline)' }}>
            <div className="dp-col-kicker" style={{ marginBottom: 8 }}>DISPATCH · 18:30 定时推送与日历订阅</div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
              <button type="button" className="dp-btn dp-btn-primary" onClick={handleEnablePush}>
                开启本机 18:30 Web Push
              </button>
              <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>当前状态：{pushStatus}</span>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <button type="button" className="dp-btn" onClick={handleRotateIcs}>
                生成 / 轮换每日 18:30 日历订阅 (.ics)
              </button>
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>可导入 Google 日历或三星日历，零代理每日提醒</span>
            </div>
            {icsUrl && (
              <div style={{ marginTop: 10, padding: 10, background: 'var(--bg-surface)', border: '1px solid var(--rule-hairline)' }}>
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, wordBreak: 'break-all', marginBottom: 6 }}>{icsUrl}</div>
                <button
                  type="button"
                  className="dp-btn"
                  onClick={() => navigator.clipboard?.writeText(icsUrl).then(() => setMsg('已复制 .ics 订阅地址'))}
                >
                  复制订阅链接
                </button>
              </div>
            )}
          </section>

          {/* 6 位反向配对批准 */}
          <section style={{ paddingTop: 14, borderTop: '1px solid var(--rule-hairline)' }}>
            <div className="dp-col-kicker" style={{ marginBottom: 8 }}>PAIRING · 批准新设备、Kindle 同步脚本或 Obsidian 写回插件</div>
            <form onSubmit={handleApprovePair} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="dp-binary-switch" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
                <button type="button" className={pairScope === 'user_session' ? 'active' : ''} onClick={() => setPairScope('user_session')}>
                  阅读设备 (S26U / Tab S9U)
                </button>
                <button type="button" className={pairScope === 'agent_kindle' ? 'active' : ''} onClick={() => setPairScope('agent_kindle')}>
                  Kindle 本地同步脚本
                </button>
                <button type="button" className={pairScope === 'agent_writeback' ? 'active' : ''} onClick={() => setPairScope('agent_writeback')}>
                  Windows Obsidian 写回插件 (高权限)
                </button>
              </div>
              {pairScope === 'agent_kindle' && (
                <div style={{ fontSize: 12, color: 'var(--accent-study)' }}>
                  最小权限凭据：仅允许推送 Kindle 划线与查看书库同步状态，不影响阅读会话与 Obsidian 写回插件。
                </div>
              )}
              {pairScope === 'agent_writeback' && (
                <div style={{ fontSize: 12, color: 'var(--accent-art)' }}>
                  注意：批准后将向单台主力 Windows Obsidian 插件签发写回凭据并自动停用旧插件实例。
                </div>
              )}
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="dp-input"
                  placeholder="输入 6 位数字配对码"
                  value={pairCode}
                  onChange={(e) => setPairCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  inputMode="numeric"
                  style={{ fontFamily: 'var(--font-mono)', letterSpacing: '0.2em' }}
                  required
                />
                <button type="submit" className="dp-btn dp-btn-primary" style={{ flexShrink: 0 }} disabled={pairCode.length !== 6}>
                  批准接入
                </button>
              </div>
            </form>
          </section>

          {/* 已接入设备列表 */}
          <section style={{ paddingTop: 14, borderTop: '1px solid var(--rule-hairline)' }}>
            <div className="dp-col-kicker" style={{ marginBottom: 8 }}>DEVICES · 已授权设备（{devices.filter((d) => !d.revokedAt).length} 台在线）</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {devices.filter((d) => !d.revokedAt).map((d) => (
                <div key={d.deviceId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 10px', background: 'var(--bg-surface)', border: '1px solid var(--rule-hairline)', fontSize: 12.5 }}>
                  <div>
                    <strong>{d.deviceName}</strong>
                    <span style={{ marginLeft: 8, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-muted)' }}>
                      {d.scope === 'agent_writeback'
                        ? `W1 插件 (epoch ${d.writerEpoch})`
                        : d.scope === 'agent_kindle'
                          ? 'Kindle 同步脚本'
                          : '阅读端'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="dp-btn"
                    onClick={() => api.revokeDevice(d.deviceId).then(refreshDevices)}
                  >
                    吊销
                  </button>
                </div>
              ))}
            </div>
          </section>

          <div style={{ paddingTop: 12, borderTop: '1px solid var(--rule-hairline)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-muted)' }}>
                版本 {APP_BUILD_ID}
              </span>
              <button
                type="button"
                className="dp-btn"
                onClick={async () => {
                  try {
                    if ('caches' in window) {
                      const keys = await caches.keys();
                      await Promise.all(keys.filter((k) => k.startsWith('dailypress-shell-')).map((k) => caches.delete(k)));
                    }
                    if ('serviceWorker' in navigator) {
                      const regs = await navigator.serviceWorker.getRegistrations();
                      await Promise.all(regs.map((r) => r.update().catch(() => undefined)));
                    }
                  } finally {
                    window.location.reload();
                  }
                }}
              >
                ↻ 检查更新并重载应用
              </button>
            </div>
            <button type="button" className="dp-btn" style={{ color: 'var(--accent-art)', borderColor: 'var(--accent-art)' }} onClick={handleLogout}>
              退出登录并清理本机私有缓存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

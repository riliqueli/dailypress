import React, { useEffect, useState } from 'react';
import { api, ApiClientError, type PairingStartResponse } from '../lib/api.ts';

interface AuthGateProps {
  onAuthenticated: () => void;
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  if (/SM-S9/i.test(ua)) return 'Galaxy S26 Ultra';
  if (/SM-X91/i.test(ua)) return 'Galaxy Tab S9 Ultra';
  if (/Android/i.test(ua)) return 'Samsung Android';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Macintosh/i.test(ua)) return 'MacBook';
  return 'DailyPress Web';
}

export const AuthGate: React.FC<AuthGateProps> = ({ onAuthenticated }) => {
  const [mode, setMode] = useState<'pair' | 'bootstrap'>('pair');
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [secretInput, setSecretInput] = useState('');
  const [pairing, setPairing] = useState<PairingStartResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!pairing) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.pollPairing(pairing.pollToken, pairing.pollSecret);
        if (!active) return;
        if (res.status === 'approved') {
          window.clearInterval(timer);
          onAuthenticated();
        }
      } catch (err) {
        if (!active) return;
        window.clearInterval(timer);
        setPairing(null);
        setError(err instanceof Error ? err.message : '配对码已过期，请重新生成');
      }
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pairing, onAuthenticated]);

  async function handleStartPair(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.startPairing(deviceName.trim() || 'DailyPress Device', 'user_session');
      setPairing(res);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : '发起配对失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleBootstrap(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.bootstrap(secretInput.trim(), deviceName.trim() || 'Primary PC');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : '激活失败，请核对引导密钥');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dp-auth-screen">
      <div className="dp-auth-card">
        <div style={{ textAlign: 'center', borderBottom: '2px solid var(--rule-strong)', paddingBottom: 14, marginBottom: 18 }}>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, letterSpacing: '0.16em', color: 'var(--ink-muted)' }}>
            PRIVATE EDITORIAL READER
          </div>
          <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 26, margin: '6px 0 4px', letterSpacing: '0.08em' }}>
            THE DAILY PRESS
          </h1>
          <div style={{ fontSize: 12, color: 'var(--ink-secondary)', letterSpacing: '0.2em' }}>每日三报 · 私人阅报室</div>
        </div>

        <div className="dp-binary-switch" style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr', marginBottom: 16 }}>
          <button type="button" className={mode === 'pair' ? 'active' : ''} onClick={() => { setMode('pair'); setError(null); }}>
            6 位数字配对
          </button>
          <button type="button" className={mode === 'bootstrap' ? 'active' : ''} onClick={() => { setMode('bootstrap'); setError(null); setPairing(null); }}>
            首台引导激活
          </button>
        </div>

        {error && <div className="dp-alert">{error}</div>}

        {mode === 'pair' ? (
          pairing ? (
            <div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.6, marginTop: 0 }}>
                请在已登录的电脑或平板上打开「设置 → 批准配对」，输入下方 6 位数字码（5 分钟内有效）：
              </p>
              <div className="dp-pair-code-box" data-testid="pairing-code">{pairing.code}</div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', textAlign: 'center', marginBottom: 14 }}>
                正在自动等待批准… 设备名称：{deviceName}
              </div>
              <button type="button" className="dp-btn" style={{ width: '100%' }} onClick={() => setPairing(null)}>
                取消并重新生成
              </button>
            </div>
          ) : (
            <form onSubmit={handleStartPair}>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 6 }}>
                本机设备名称（如 Galaxy S26 Ultra / Tab S9 Ultra）
              </label>
              <input
                className="dp-input"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                maxLength={60}
                required
                style={{ marginBottom: 14 }}
              />
              <button type="submit" className="dp-btn dp-btn-primary" style={{ width: '100%', padding: '10px 12px' }} disabled={busy}>
                {busy ? '生成配对码中…' : '获取 6 位配对码'}
              </button>
            </form>
          )
        ) : (
          <form onSubmit={handleBootstrap}>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 6 }}>
              首台设备名称
            </label>
            <input
              className="dp-input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              maxLength={60}
              required
              style={{ marginBottom: 12 }}
            />
            <label style={{ display: 'block', fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 6 }}>
              一次性引导密钥（ADMIN_BOOTSTRAP_SECRET）
            </label>
            <input
              type="password"
              className="dp-input"
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value)}
              placeholder="粘贴部署时设置的引导密钥"
              required
              style={{ marginBottom: 14 }}
            />
            <button type="submit" className="dp-btn dp-btn-primary" style={{ width: '100%', padding: '10px 12px' }} disabled={busy}>
              {busy ? '正在激活…' : '激活首台设备'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { Badge, Button, Card, InternalSelfUseBanner } from '@/ui/harness';

const SYNTHETIC_ACTORS = loadSyntheticFixtures().actors;
const ALLOW_SYNTHETIC_QUICK_FILL = process.env.NODE_ENV !== 'production';

export default function LoginPage() {
  const router = useRouter();
  const [actorId, setActorId] = useState<string>(
    SYNTHETIC_ACTORS[0]?.actorId ?? 'approver_a',
  );
  const [passcode, setPasscode] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleQuickFill = (targetActorId: string) => {
    setActorId(targetActorId);
    setErrorMessage(null);
    if (ALLOW_SYNTHETIC_QUICK_FILL) {
      setPasscode(`synth-pass-${targetActorId}-v2`);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedActor = actorId.trim();
    if (!trimmedActor || !passcode) {
      setErrorMessage('请输入账号标识与密码，服务端不接受无凭证登录。');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);

    try {
      const response = await fetch('/api/v1/session', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          actorId: trimmedActor,
          passcode,
          deviceType: 'mac_web',
        }),
      });

      if (response.status === 201) {
        router.push('/today');
        return;
      }

      const json = (await response.json().catch(() => null)) as {
        message?: string;
      } | null;

      if (response.status === 401) {
        setErrorMessage(
          json?.message
            ? `身份校验失败（401）：${json.message}`
            : '账号或密码无效（401），已拒绝签发会话。',
        );
      } else {
        setErrorMessage(
          json?.message ?? `登录请求未完成（HTTP ${response.status}），请重试。`,
        );
      }
    } catch {
      setErrorMessage('无法连接身份认证服务，请确认网络后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--chrome)',
      }}
    >
      <InternalSelfUseBanner executionMode="byos_internal_self_use" stickyTop />
      <main
        style={{
          flex: 1,
          display: 'grid',
          placeItems: 'center',
          padding: 20,
        }}
      >
        <div style={{ width: '100%', maxWidth: 460 }}>
          <div className="h" style={{ marginBottom: 16 }}>
            <img src="/mark.svg" alt="OpcOrbit" className="logo" />
            <span className="brand">OpcOrbit Harness</span>
            <Badge tone="info">独立身份认证</Badge>
          </div>

          <Card title="独立身份登录（US-001）" subtitle="最小权限交集 · 签名 HttpOnly 会话">
            <p style={{ fontSize: 13, marginBottom: 14 }}>
              每次会话均须经服务端凭证核验并签发 HMAC HttpOnly Cookie；登录过期或设备解绑时强制先清屏再重验。
            </p>

          {errorMessage && (
            <div
              className="notice warn"
              role="alert"
              data-testid="login-error-banner"
              style={{ marginBottom: 14 }}
            >
              <span>{errorMessage}</span>
            </div>
          )}

          <form
            onSubmit={(e) => void handleSubmit(e)}
            data-testid="login-credential-form"
            style={{ display: 'grid', gap: 12 }}
          >
            <label style={{ display: 'grid', gap: 5, fontSize: 13 }}>
              <span>账号标识（actorId）</span>
              <input
                type="text"
                name="actorId"
                autoComplete="username"
                required
                data-testid="login-actor-input"
                value={actorId}
                onChange={(e) => setActorId(e.target.value)}
                placeholder="例如 approver_a"
                style={{
                  padding: '9px 11px',
                  borderRadius: 9,
                  border: '1px solid var(--stroke)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  fontSize: 13,
                  minHeight: 42,
                }}
              />
            </label>

            <label style={{ display: 'grid', gap: 5, fontSize: 13 }}>
              <span>登录口令（passcode）</span>
              <input
                type="password"
                name="passcode"
                autoComplete="current-password"
                required
                data-testid="login-passcode-input"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                placeholder="请输入服务端核验口令"
                style={{
                  padding: '9px 11px',
                  borderRadius: 9,
                  border: '1px solid var(--stroke)',
                  background: 'var(--bg)',
                  color: 'var(--fg)',
                  fontSize: 13,
                  minHeight: 42,
                }}
              />
            </label>

            <Button
              type="submit"
              variant="primary"
              disabled={submitting}
              data-testid="login-submit-btn"
              style={{ minHeight: 44 }}
            >
              {submitting ? '正在验证凭证并签发会话...' : '验证凭证并进入工作台'}
            </Button>
          </form>

          {ALLOW_SYNTHETIC_QUICK_FILL && (
            <div style={{ marginTop: 16, display: 'grid', gap: 8 }}>
              <small style={{ color: 'var(--mut)' }}>
                合成测试账号快捷填充（仅填充表单，仍须提交服务端 POST /api/v1/session 验签）：
              </small>
              {SYNTHETIC_ACTORS.map((actor) => (
                <div key={actor.actorId} className="rowbox">
                  <div className="between" style={{ gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ display: 'block', fontSize: 13 }}>
                        {actor.displayName}
                      </strong>
                      <small className="mono">
                        {actor.actorId} · {actor.role}
                      </small>
                    </div>
                    <Button
                      type="button"
                      data-testid={`login-quickfill-${actor.actorId}`}
                      onClick={() => handleQuickFill(actor.actorId)}
                    >
                      填入演示凭据
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
        </div>
      </main>
    </div>
  );
}

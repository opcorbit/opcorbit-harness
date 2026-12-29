import React, { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { ByosBanner } from '../src/components/ByosBanner';
import { ActionButton, Badge, Card } from '../src/components/UiPrimitives';
import { SYNTHETIC_ACTORS } from '../src/data/synthetic-fixtures';
import { DEFAULT_BACKEND_URL, LOCAL_BACKEND_URL } from '../src/runtime/api';
import { useMobileApp } from '../src/runtime/state';
import { MIN_TAP_TARGET, RADIUS, SPACING } from '../src/theme/quiet-v4';

export default function LoginScreen() {
  const router = useRouter();
  const {
    palette,
    themePreference,
    setThemePreference,
    backendUrl,
    setBackendUrl,
    activeActor,
    authStatus,
    authError,
    signInWithCredentials,
    signOut,
  } = useMobileApp();

  const [selectedActorId, setSelectedActorId] = useState(activeActor.actorId);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loginFeedback, setLoginFeedback] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState(backendUrl);
  const [urlMessage, setUrlMessage] = useState<string | null>(null);

  const handleSaveUrl = (candidate: string) => {
    const res = setBackendUrl(candidate);
    if (res.ok) {
      setUrlInput(candidate);
      setUrlMessage(`后端地址已更新为 ${candidate}`);
    } else {
      setUrlMessage(res.error ?? '地址格式无效');
    }
  };

  // P1-3: Real POST <serverUrl>/api/v1/session credential sign-in (zero local-only switching!)
  const handleCredentialSignIn = async () => {
    setSubmitting(true);
    setLoginFeedback(null);
    try {
      const res = await signInWithCredentials({
        actorId: selectedActorId,
        passcode: passcodeInput,
      });
      if (res.ok) {
        setPasscodeInput('');
        router.replace('/(tabs)/today');
        return;
      }
      setLoginFeedback(res.errorMessage);
    } finally {
      setSubmitting(false);
    }
  };

  const statusTone =
    authStatus === 'AUTHENTICATED'
      ? 'good'
      : authStatus === 'OFFLINE_UNAUTHENTICATED'
        ? 'bad'
        : 'warn';

  return (
    <SafeAreaView
      edges={['top', 'bottom']}
      style={[styles.safe, { backgroundColor: palette.chrome }]}
    >
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            router.canGoBack() ? router.back() : router.replace('/(tabs)/today')
          }
          style={styles.closeBtn}
        >
          <Ionicons name="close" size={22} color={palette.fg} />
        </Pressable>
        <Text style={[styles.mastTitle, { color: palette.fg }]}>
          服务端凭证登录与配置
        </Text>
        <Badge label={authStatus} tone={statusTone} />
      </View>

      {/* R0-04 Pinned non-collapsible BYOS 54-char top bar outside ScrollView & KeyboardAvoidingView */}
      <ByosBanner pinned />

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >

          {(loginFeedback || authError || authStatus === 'OFFLINE_UNAUTHENTICATED') && (
            <View
              accessibilityRole="alert"
              style={[
                styles.alertBox,
                {
                  backgroundColor: palette.badBg,
                  borderColor: palette.badLine,
                },
              ]}
            >
              <Text style={[styles.alertTitle, { color: palette.bad }]}>
                {authStatus === 'OFFLINE_UNAUTHENTICATED'
                  ? 'OFFLINE_UNAUTHENTICATED（服务端不可达，未认证）'
                  : '认证未通过（严禁本地假登录）'}
              </Text>
              <Text style={[styles.alertMsg, { color: palette.bad }]}>
                {loginFeedback ??
                  authError ??
                  '服务端不可达，当前会话保持 OFFLINE_UNAUTHENTICATED，全部受控审批已锁定。'}
              </Text>
            </View>
          )}

          <Card
            title="真实凭证登录（POST /api/v1/session）"
            subtitle="验证口令获取 HMAC 签名 Bearer 令牌（仅驻留内存，切换即清屏清缓存）"
            right={<Badge label={authStatus} tone={statusTone} />}
          >
            {SYNTHETIC_ACTORS.map((actor) => {
              const isSelected = actor.actorId === selectedActorId;
              const isAuthenticatedCurrent =
                authStatus === 'AUTHENTICATED' &&
                actor.actorId === activeActor.actorId;
              return (
                <Pressable
                  key={actor.actorId}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: isSelected }}
                  onPress={() => setSelectedActorId(actor.actorId)}
                  style={[
                    styles.actorRow,
                    {
                      backgroundColor: isSelected
                        ? palette.current
                        : palette.panel,
                      borderColor: isSelected ? palette.primary : palette.line,
                    },
                  ]}
                >
                  <View style={styles.flex}>
                    <Text style={[styles.actorName, { color: palette.fg }]}>
                      {actor.displayName}
                    </Text>
                    <Text style={[styles.actorMeta, { color: palette.mut }]}>
                      {actor.actorId} · {actor.role}
                    </Text>
                    <Text style={[styles.actorMeta, { color: palette.mut }]}>
                      授权项目：{actor.allowedProjectIds.join(', ')}
                    </Text>
                  </View>
                  <Badge
                    label={
                      isAuthenticatedCurrent
                        ? '当前已认证'
                        : isSelected
                          ? '已选中'
                          : '选择'
                    }
                    tone={
                      isAuthenticatedCurrent
                        ? 'good'
                        : isSelected
                          ? 'primary'
                          : 'neutral'
                    }
                  />
                </Pressable>
              );
            })}

            <Text style={[styles.fieldLabel, { color: palette.sub }]}>
              服务端验证口令（Passcode）
            </Text>
            <TextInput
              value={passcodeInput}
              onChangeText={setPasscodeInput}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="输入服务端凭证口令（不可留空）"
              placeholderTextColor={palette.mut}
              style={[
                styles.urlInput,
                {
                  backgroundColor: palette.panel,
                  borderColor: palette.stroke,
                  color: palette.fg,
                },
              ]}
            />

            <ActionButton
              label={
                submitting
                  ? '正在调用 POST /api/v1/session 认证…'
                  : `验证并登录 (${selectedActorId})`
              }
              variant="primary"
              disabled={submitting}
              onPress={() => {
                void handleCredentialSignIn();
              }}
            />

            {authStatus === 'AUTHENTICATED' && (
              <ActionButton
                label="退出登录并清除内存 Bearer 令牌"
                variant="danger"
                onPress={() => {
                  void signOut();
                }}
                style={{ marginTop: SPACING.sm }}
              />
            )}
          </Card>

          <Card
            title="后端服务地址配置"
            subtitle="支持局域网联调与本机模拟后端"
          >
            <TextInput
              value={urlInput}
              onChangeText={setUrlInput}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder={DEFAULT_BACKEND_URL}
              placeholderTextColor={palette.mut}
              style={[
                styles.urlInput,
                {
                  backgroundColor: palette.panel,
                  borderColor: palette.stroke,
                  color: palette.fg,
                },
              ]}
            />
            {urlMessage && (
              <Text style={[styles.urlMsg, { color: palette.info }]}>
                {urlMessage}
              </Text>
            )}
            <View style={styles.presetRow}>
              <ActionButton
                label="默认服务端"
                variant="secondary"
                onPress={() => handleSaveUrl(DEFAULT_BACKEND_URL)}
                style={{ flex: 1 }}
              />
              <ActionButton
                label="本机 127.0.0.1"
                variant="secondary"
                onPress={() => handleSaveUrl(LOCAL_BACKEND_URL)}
                style={{ flex: 1 }}
              />
            </View>
            <ActionButton
              label="保存当前地址"
              variant="primary"
              onPress={() => handleSaveUrl(urlInput)}
              style={{ marginTop: SPACING.sm }}
            />
          </Card>

          <Card title="Quiet v4 外观偏好" subtitle="默认浅色纸感 · 支持深色对齐">
            <View style={styles.presetRow}>
              {(['light', 'dark', 'system'] as const).map((pref) => (
                <ActionButton
                  key={pref}
                  label={
                    pref === 'light' ? '浅色' : pref === 'dark' ? '深色' : '跟随系统'
                  }
                  variant={themePreference === pref ? 'primary' : 'secondary'}
                  onPress={() => setThemePreference(pref)}
                  style={{ flex: 1 }}
                />
              ))}
            </View>
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  masthead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  closeBtn: {
    minWidth: MIN_TAP_TARGET,
    minHeight: MIN_TAP_TARGET,
    justifyContent: 'center',
    alignItems: 'center',
  },
  mastTitle: { flex: 1, fontSize: 16, fontWeight: '700' },
  scrollContent: { padding: SPACING.lg, paddingBottom: 28 },
  alertBox: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 4,
  },
  alertTitle: { fontSize: 13, fontWeight: '700' },
  alertMsg: { fontSize: 12, lineHeight: 18 },
  actorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.sm,
  },
  actorName: { fontSize: 14, fontWeight: '700' },
  actorMeta: { fontSize: 11, marginTop: 2 },
  fieldLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: SPACING.sm,
    marginBottom: 6,
  },
  urlInput: {
    minHeight: MIN_TAP_TARGET,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    fontSize: 13,
    marginBottom: SPACING.sm,
  },
  urlMsg: { fontSize: 12, marginBottom: SPACING.sm },
  presetRow: { flexDirection: 'row', gap: SPACING.sm },
});

import React from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { ByosModeSelector } from '../../src/components/ByosBanner';
import { OfflineGuardBanner } from '../../src/components/OfflineGuardBanner';
import {
  ActionButton,
  Badge,
  Card,
  RevokedScreenGuard,
} from '../../src/components/UiPrimitives';
import { useMobileApp } from '../../src/runtime/state';
import {
  MIN_TAP_TARGET,
  RADIUS,
  SPACING,
  TABULAR_NUMS,
} from '../../src/theme/quiet-v4';

export default function AssistantScreen() {
  const router = useRouter();
  const {
    palette,
    activeActor,
    executionMode,
    assistantMessages,
    drafts,
    updateDraft,
    sendAssistantPrompt,
    getActionGate,
    checkOptionalPermission,
    lastPermissionCheck,
    revokedNotice,
  } = useMobileApp();

  const submitGate = getActionGate('submit');

  const handleSend = async () => {
    const res = await sendAssistantPrompt(drafts.assistantComposer);
    if (res.ok) {
      updateDraft('assistantComposer', '');
    }
  };

  return (
    <View style={[styles.safe, { backgroundColor: palette.chrome }]}>
      <View
        style={[
          styles.masthead,
          { backgroundColor: palette.bg, borderBottomColor: palette.line },
        ]}
      >
        <View style={styles.flex}>
          <Text style={[styles.title, { color: palette.fg }]}>
            主助手 · 受控协作
          </Text>
          <Text style={[styles.sub, { color: palette.mut }]}>
            每次运行仅走单一路径 · 禁止静默回落
          </Text>
        </View>
        <Badge
          label={
            executionMode === 'byos_internal_self_use'
              ? 'BYOS 自用'
              : executionMode === 'byok'
                ? 'BYOK 正式'
                : 'N1X vLLM'
          }
          tone={executionMode === 'byos_internal_self_use' ? 'warn' : 'good'}
        />
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 8 : 0}
      >
        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* Mode selector (>=44pt touch targets; verbatim 54-char BYOS banner stays pinned globally above Stack) */}
          <ByosModeSelector />

          {/* F07 Offline Guard Banner */}
          <OfflineGuardBanner />

          <RevokedScreenGuard onReverify={() => router.push('/login')} />

          {!revokedNotice && (
            <>
              {assistantMessages.map((msg) => {
                const isUser = msg.role === 'user';
                return (
                  <View
                    key={msg.id}
                    style={[
                      styles.bubble,
                      {
                        backgroundColor: isUser
                          ? palette.current
                          : palette.bg,
                        borderColor: isUser ? palette.stroke : palette.line,
                        alignSelf: isUser ? 'flex-end' : 'flex-start',
                      },
                    ]}
                  >
                    <View style={styles.bubbleHeader}>
                      <Text
                        style={[
                          styles.bubbleRole,
                          { color: isUser ? palette.key : palette.ai },
                        ]}
                      >
                        {isUser ? activeActor.displayName : 'OpcOrbit 主助手'}
                      </Text>
                      <Text
                        style={[
                          styles.bubbleTime,
                          { color: palette.mut },
                          TABULAR_NUMS,
                        ]}
                      >
                        {msg.timestamp}
                      </Text>
                    </View>
                    <Text style={[styles.bubbleText, { color: palette.fg }]}>
                      {msg.content}
                    </Text>
                    {msg.citations && msg.citations.length > 0 && (
                      <View style={styles.citationRow}>
                        {msg.citations.map((cid) => (
                          <Badge key={cid} label={cid} tone="info" />
                        ))}
                      </View>
                    )}
                  </View>
                );
              })}

              {/* F07 Denied System Permission Graceful Degradation Box */}
              <Card
                title="F07 系统权限拒权降级（非阻塞）"
                subtitle="拒绝麦克风 / 本地文件保存权限仍可完成主流程"
              >
                <Text style={[styles.permText, { color: palette.sub }]}>
                  {lastPermissionCheck
                    ? lastPermissionCheck.fallbackMessage
                    : '未授权语音或文件保存时自动退回纯文本输入与受控浏览，不闪退、不伪造本地已保存回执。'}
                </Text>
                <View style={styles.permActions}>
                  <ActionButton
                    label="模拟拒绝麦克风"
                    variant="secondary"
                    onPress={() => {
                      void checkOptionalPermission('microphone', 'denied');
                    }}
                    style={{ flex: 1 }}
                  />
                  <ActionButton
                    label="模拟拒绝文件保存"
                    variant="secondary"
                    onPress={() => {
                      void checkOptionalPermission('file_save', 'denied');
                    }}
                    style={{ flex: 1 }}
                  />
                </View>
              </Card>
            </>
          )}
        </ScrollView>

        {/* Keyboard-Avoiding Composer Bar */}
        {!revokedNotice && (
          <View
            style={[
              styles.composer,
              { backgroundColor: palette.bg, borderTopColor: palette.line },
            ]}
          >
            <TextInput
              value={drafts.assistantComposer}
              onChangeText={(text) => updateDraft('assistantComposer', text)}
              placeholder={
                submitGate.disabled
                  ? '离线或未重读状态禁止提交受控指令…'
                  : '输入商机追问、缺证核对或受控限制指令…'
              }
              placeholderTextColor={palette.mut}
              editable={!submitGate.disabled}
              multiline
              style={[
                styles.composerInput,
                {
                  backgroundColor: palette.panel,
                  borderColor: palette.stroke,
                  color: palette.fg,
                },
              ]}
            />
            <ActionButton
              label={submitGate.disabled ? '已锁定' : '发送'}
              variant="primary"
              disabled={submitGate.disabled}
              onPress={() => {
                void handleSend();
              }}
              style={styles.sendBtn}
            />
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  masthead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
    borderBottomWidth: 1,
    gap: 8,
  },
  title: { fontSize: 17, fontWeight: '700' },
  sub: { fontSize: 12, marginTop: 2 },
  scrollContent: {
    padding: SPACING.lg,
    paddingBottom: 20,
  },
  bubble: {
    width: '92%',
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.md,
    marginBottom: SPACING.md,
    gap: 6,
  },
  bubbleHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  bubbleRole: { fontSize: 13, fontWeight: '700' },
  bubbleTime: { fontSize: 12 },
  bubbleText: { fontSize: 16, lineHeight: 24 },
  citationRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  permText: { fontSize: 14, lineHeight: 20, marginBottom: SPACING.sm },
  permActions: { flexDirection: 'row', gap: SPACING.sm },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: SPACING.sm,
    paddingHorizontal: SPACING.md,
    paddingVertical: 10,
    borderTopWidth: 1,
  },
  composerInput: {
    flex: 1,
    minHeight: MIN_TAP_TARGET,
    maxHeight: 110,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  sendBtn: {
    minWidth: 74,
    paddingHorizontal: 14,
  },
});

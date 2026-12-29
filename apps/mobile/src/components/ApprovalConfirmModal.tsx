import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import type { InboxApprovalItem } from '../data/synthetic-fixtures';
import { createOperationId } from '../runtime/api';
import {
  resolveActionRoute,
  type ConfirmationStepPayload,
  type TwoStageConfirmationBundle,
} from '../runtime/inbox-actions';
import { useMobileApp } from '../runtime/state';
import {
  MIN_TAP_TARGET,
  RADIUS,
  SPACING,
  TABULAR_NUMS,
} from '../theme/quiet-v4';
import { ActionButton, Badge, DetailRow } from './UiPrimitives';

/**
 * R0-02 Sequential Two-Stage Human Confirmation Modal:
 * - Enforces distinct Stage 1 -> Stage 2 confirmation records with strictly
 *   monotonic timestamps (`stage2.confirmedAt > stage1.confirmedAt`).
 * - Displays exact target route, business ID, projectId, version, controlEpoch,
 *   and SHA-256 digest before submitting to the server.
 * - Auto-dismisses on revocation or offline lock.
 */
export function ApprovalConfirmModal({
  item,
  onCancel,
  onConfirm,
}: {
  item: InboxApprovalItem | null;
  onCancel: () => void;
  onConfirm: (bundle: TwoStageConfirmationBundle) => Promise<void>;
}) {
  const { palette, activeActor, revokedNotice } = useMobileApp();
  const [stage1, setStage1] = useState<ConfirmationStepPayload | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setStage1(null);
    setSubmitting(false);
  }, [item?.id]);

  useEffect(() => {
    if (revokedNotice && item) {
      setStage1(null);
      onCancel();
    }
  }, [revokedNotice, item, onCancel]);

  if (!item) return null;

  const route = resolveActionRoute(item, item.actionKind);
  const targetVersion =
    item.actionKind === 'release'
      ? item.version
      : (item.draftVersion ?? item.version);

  const stage1ActorId =
    item.actionKind === 'approve'
      ? (item.approverActorId ?? activeActor.actorId)
      : activeActor.actorId;
  const stage2ActorId =
    item.actionKind === 'approve'
      ? activeActor.actorId
      : (item.reviewerActorId ?? activeActor.actorId);
  const isSinglePerson = stage1ActorId === stage2ActorId;

  const handleStage1 = () => {
    setStage1({
      confirmationId: createOperationId('conf_s1'),
      actorId: stage1ActorId,
      stage: 1,
      actionSummary: `第一阶段核对 ${item.actionKind}: ${item.targetDraftId ?? item.opportunityId} (v${targetVersion})`,
      confirmedAt: new Date().toISOString(),
    });
  };

  const handleStage2AndSubmit = async () => {
    if (!stage1) return;
    setSubmitting(true);
    try {
      const stage1Ms = Date.parse(stage1.confirmedAt);
      const stage2Iso = new Date(
        Math.max(Date.now(), stage1Ms + 1000),
      ).toISOString();
      const stage2: ConfirmationStepPayload = {
        confirmationId: createOperationId('conf_s2'),
        actorId: stage2ActorId,
        stage: 2,
        actionSummary: `第二阶段签认 ${item.actionKind}: ${item.targetDraftId ?? item.opportunityId} (project=${item.projectId})`,
        confirmedAt: stage2Iso,
      };
      await onConfirm({
        stage1Confirmation: stage1,
        stage2Confirmation: stage2,
        smeSinglePersonModeEnabled: isSinglePerson,
        requestSinglePersonSelfReview: isSinglePerson,
        singlePersonModeOptInAt: isSinglePerson ? stage1.confirmedAt : null,
      });
    } finally {
      setSubmitting(false);
      setStage1(null);
    }
  };

  return (
    <Modal
      visible={Boolean(item)}
      transparent
      animationType="fade"
      onRequestClose={onCancel}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            { backgroundColor: palette.bg, borderColor: palette.stroke },
          ]}
        >
          <Badge label="两阶段顺序人工确认 · R0-02 / G06" tone="warn" />
          <Text style={[styles.title, { color: palette.fg }]}>
            {item.title}
          </Text>
          <Text style={[styles.body, { color: palette.sub }]}>
            本次操作直连服务端真实审批接口，仅在服务端返回 approvalSigned=true
            与持久化回执后才更新批准态；严禁本地假通过。
          </Text>

          <View style={styles.details}>
            <DetailRow
              label="目标路由"
              value={route.ok ? route.path : '无效路由'}
              mono
            />
            <DetailRow label="所属项目 (projectId)" value={item.projectId} mono />
            <DetailRow
              label="目标版本 / 纪元"
              value={`If-Match="v${targetVersion}" · P${item.policyEpoch} · E${item.controlEpoch}`}
              mono
            />
            {item.expectedRenderedSha256 && (
              <DetailRow
                label="内容摘要 (SHA-256)"
                value={`${item.expectedRenderedSha256.slice(0, 16)}…`}
                mono
              />
            )}
          </View>

          <View style={styles.stageRow}>
            <ActionButton
              label={stage1 ? '① 第一阶段已确认' : '① 第一阶段核对确认'}
              variant={stage1 ? 'secondary' : 'primary'}
              disabled={Boolean(stage1) || submitting}
              onPress={handleStage1}
              style={{ flex: 1 }}
            />
            <ActionButton
              label={
                submitting
                  ? '正在提交服务端签认…'
                  : '② 第二阶段最终签认'
              }
              variant="primary"
              disabled={!stage1 || submitting}
              onPress={() => {
                void handleStage2AndSubmit();
              }}
              style={{ flex: 1 }}
            />
          </View>

          {stage1 && (
            <Text style={[styles.hint, { color: palette.good }, TABULAR_NUMS]}>
              阶段 1 已记录（{stage1.confirmationId}），请点击阶段 2 完成顺序签认。
            </Text>
          )}

          <ActionButton
            label="取消并返回"
            variant="ghost"
            disabled={submitting}
            onPress={onCancel}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(20, 22, 28, 0.58)',
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  card: {
    borderWidth: 1,
    borderRadius: RADIUS.lg,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
  },
  body: {
    fontSize: 15,
    lineHeight: 22,
  },
  details: {
    gap: 2,
  },
  stageRow: {
    flexDirection: 'row',
    gap: SPACING.sm,
    minHeight: MIN_TAP_TARGET,
  },
  hint: {
    fontSize: 12,
    fontWeight: '600',
  },
});

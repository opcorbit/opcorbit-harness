/**
 * F07 Graceful Degradation for Denied System Permissions
 *
 * Non-essential iOS/Android permissions (notifications, file save, microphone, camera)
 * MUST degrade cleanly with clear operational fallback text and NEVER crash or block
 * core approval/verification workflows.
 */
export type MobilePermissionKind =
  | 'notifications'
  | 'file_save'
  | 'microphone'
  | 'camera';

export type MobilePermissionStatus = 'granted' | 'denied' | 'unavailable';

export interface PermissionCheckResult {
  kind: MobilePermissionKind;
  status: MobilePermissionStatus;
  coreWorkflowBlocked: false;
  fallbackMessage: string;
}

export type PermissionAdapter = (
  kind: MobilePermissionKind,
) => Promise<MobilePermissionStatus>;

const FALLBACK_MESSAGES: Record<MobilePermissionKind, string> = {
  notifications:
    '已拒绝系统通知权限：主业务流程不受阻断，请通过「收件箱」标签页或回到前台自动重读查看最新审批状态。',
  file_save:
    '已拒绝本地文件保存权限：不生成虚假已保存回执，可通过浏览器受控下载或开启相册/文件访问权限后重试。',
  microphone:
    '已拒绝麦克风权限：主助手自动降级为纯文本输入，不影响商机查证与审批操作。',
  camera:
    '已拒绝相机权限：已停用扫码与拍照补证，可继续通过文字与已入库证据完成查证。',
};

const GRANTED_MESSAGES: Record<MobilePermissionKind, string> = {
  notifications: '系统通知权限已开启（仍以服务端实时状态为准）。',
  file_save: '本地文件保存权限可用。',
  microphone: '语音输入权限可用。',
  camera: '相机补证权限可用。',
};

export async function requestOptionalPermissionSafely(
  kind: MobilePermissionKind,
  adapter?: PermissionAdapter,
): Promise<PermissionCheckResult> {
  try {
    const status: MobilePermissionStatus = adapter
      ? await adapter(kind)
      : 'denied';
    if (status === 'granted') {
      return {
        kind,
        status: 'granted',
        coreWorkflowBlocked: false,
        fallbackMessage: GRANTED_MESSAGES[kind],
      };
    }
    return {
      kind,
      status,
      coreWorkflowBlocked: false,
      fallbackMessage: FALLBACK_MESSAGES[kind],
    };
  } catch {
    return {
      kind,
      status: 'denied',
      coreWorkflowBlocked: false,
      fallbackMessage: FALLBACK_MESSAGES[kind],
    };
  }
}

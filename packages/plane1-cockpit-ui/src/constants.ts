/**
 * Mandatory verbatim 54-character BYOS Internal Self-Use boundary notice.
 * Must stay pinned in an independent non-scrolling top container whenever
 * executionMode === 'byos_internal_self_use'.
 */
export const BYOS_INTERNAL_SELF_USE_NOTICE =
  '内部自用模式（订阅客户端内部重试暂不可逐次拦截，对外交付客户前须补逐次拦截或切换企业 BYOK / N1X）' as const;

export const FORMAL_CHANNEL_NOTICE =
  '正式受控通道已启用：原始供应商采集与逐次撤权闸口完整生效；切换通道须显式再授权并新建运行。' as const;

export const LEFT_SIDEBAR_MIN_WIDTH_PX = 205 as const;
export const LEFT_SIDEBAR_MAX_WIDTH_PX = 260 as const;
export const LEFT_SIDEBAR_DEFAULT_WIDTH_PX = 236 as const;

/** Maximum milliseconds between two Esc presses to trigger active turn abort. */
export const DOUBLE_ESC_WINDOW_MS = 600 as const;

/** Default quota warning / critical thresholds (%). */
export const QUOTA_AMBER_THRESHOLD_PCT = 75 as const;
export const QUOTA_RED_THRESHOLD_PCT = 90 as const;

/** Default quota velocity excess thresholds (+pp above expected linear window pace). */
export const QUOTA_VELOCITY_AMBER_PP = 10 as const;
export const QUOTA_VELOCITY_RED_PP = 15 as const;

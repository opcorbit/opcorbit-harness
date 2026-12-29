'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Anchor,
  CheckCircle2,
  Eye,
  FileSearch,
  GitBranch,
  Layers,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type {
  DeliverableTargetRecord,
  ManagedAnnotationRecord,
  ManagedDeliverableSuite,
  MediaKind,
  ReadOnlyMediaReviewRecord,
} from '@/artifacts/annotations-p3';
import type {
  EngineeringEvidenceStage,
  ManagedEngineeringEvidenceBoard,
} from '@/artifacts/engineering-evidence-p5';
import { defaultScopedCache } from '@/client-runtime';
import { Badge, Button, Card } from '@/ui/harness';
import { IssueReverificationRow } from './IssueReverificationRow';
import {
  buildReverificationPayload,
  clearSubmittedDraft,
  mergeEngineeringBoard,
  reverificationKey,
  type ReverificationDraft,
} from './reverification';

const P3_UI_READ_ONLY_NOTICE =
  '只读审阅与批注模式：本面板仅记录截图提问、文件审阅与锚点批注，任何文件修改均须由原工具执行。';

const P5_UI_READ_ONLY_NOTICE =
  '工程证据只读脱敏看板：仅展示已脱敏基线、报错片段与变更复核记录，严禁执行任何命令、合入或上线操作。';

const STAGE_META: Record<
  EngineeringEvidenceStage,
  { label: string; detail: string; tone: 'info' | 'warn' | 'good' }
> = {
  modified: {
    label: '已改 (modified)',
    detail: '仅本地/分支修改，尚未合入也未上线',
    tone: 'info',
  },
  merged: {
    label: '已合入 · 未上线 (merged)',
    detail: '已合入目标分支，但尚未确认上线 — 请勿与已上线混同',
    tone: 'warn',
  },
  deployed: {
    label: '已核验上线 (deployed)',
    detail: '具备明确部署引用与时间凭证，已确认上线',
    tone: 'good',
  },
};

const ANCHOR_STATUS_META: Record<
  ManagedAnnotationRecord['record']['anchorStatus'],
  { label: string; tone: 'good' | 'bad' | 'info' }
> = {
  attached: { label: '锚点有效', tone: 'good' },
  anchor_lost_reselect_required: {
    label: '锚点失效 · 须重选并按版本重签',
    tone: 'bad',
  },
  reattached: { label: '已重选重签', tone: 'info' },
};

export interface AnnotationsEngineeringPanelProps {
  initialTab?: 'p3_annotations' | 'p5_engineering';
  initialDeliverables?: DeliverableTargetRecord[];
  initialAnnotations?: ManagedAnnotationRecord[];
  initialMediaReviews?: ReadOnlyMediaReviewRecord[];
  initialSuites?: ManagedDeliverableSuite[];
  initialBoards?: ManagedEngineeringEvidenceBoard[];
  initialP3Version?: number;
  initialP5Version?: number;
}

function makeIdempotencyKey(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return `idem_${prefix}_${rand}`;
}

function emptyReverificationDraft(sourceVersion: number): ReverificationDraft {
  return { sourceVersion, commitSha: '', evidence: '' };
}

interface PendingReverification {
  key: string;
  draft: ReverificationDraft;
}

export function AnnotationsEngineeringPanel({
  initialTab = 'p3_annotations',
  initialDeliverables = [],
  initialAnnotations = [],
  initialMediaReviews = [],
  initialSuites = [],
  initialBoards = [],
  initialP3Version = 1,
  initialP5Version = 1,
}: AnnotationsEngineeringPanelProps) {
  const [activeTab, setActiveTab] = useState<'p3_annotations' | 'p5_engineering'>(
    initialTab,
  );
  const [revoked, setRevoked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    tone: 'good' | 'warn' | 'bad' | 'info';
    text: string;
  } | null>(null);

  // P3 State
  const [p3BoardVersion, setP3BoardVersion] = useState(initialP3Version);
  const [deliverables, setDeliverables] =
    useState<DeliverableTargetRecord[]>(initialDeliverables);
  const [annotations, setAnnotations] =
    useState<ManagedAnnotationRecord[]>(initialAnnotations);
  const [mediaReviews, setMediaReviews] =
    useState<ReadOnlyMediaReviewRecord[]>(initialMediaReviews);
  const [suites, setSuites] = useState<ManagedDeliverableSuite[]>(initialSuites);
  const [selectedDeliverableId, setSelectedDeliverableId] = useState<string>(
    initialDeliverables[0]?.deliverableId ?? '',
  );
  const [mediaKind, setMediaKind] = useState<MediaKind>('document_text');
  const [anchorStart, setAnchorStart] = useState('0');
  const [anchorEnd, setAnchorEnd] = useState('28');
  const [bboxText, setBboxText] = useState('24,48,360,120');
  const [commentText, setCommentText] = useState('');
  const [handbackInstruction, setHandbackInstruction] = useState('');

  // P5 State
  const [p5CollectionVersion, setP5CollectionVersion] =
    useState(initialP5Version);
  const [boards, setBoards] =
    useState<ManagedEngineeringEvidenceBoard[]>(initialBoards);
  const currentBoards = useRef(initialBoards);
  const latestCollectionVersion = useRef(initialP5Version);
  const [selectedReviewId, setSelectedReviewId] = useState<string>(
    initialBoards[0]?.review.reviewId ?? '',
  );
  const [errorExcerpt, setErrorExcerpt] = useState('');
  const [evidenceSufficient, setEvidenceSufficient] = useState(false);
  const [missingEvidenceInput, setMissingEvidenceInput] = useState(
    '需要脱敏后的 PG 慢查询计划与时间窗指标',
  );
  const [localizationSummary, setLocalizationSummary] = useState('');
  const [returnFilePath, setReturnFilePath] = useState('src/http/errors.ts');
  const [returnLineRange, setReturnLineRange] = useState('L45-L68');
  const [returnDescription, setReturnDescription] = useState('');
  const [reverificationDrafts, setReverificationDrafts] =
    useState<Record<string, ReverificationDraft>>({});
  const [reverificationNotices, setReverificationNotices] =
    useState<Record<string, string>>({});
  const inFlightReverifications = useRef(new Map<string, PendingReverification>());
  const [pendingReverifications, setPendingReverifications] =
    useState<ReadonlyMap<string, PendingReverification>>(new Map());
  const [conflictedVersions, setConflictedVersions] =
    useState<ReadonlyMap<string, number>>(new Map());

  const replaceBoards = useCallback((next: ManagedEngineeringEvidenceBoard[]) => {
    currentBoards.current = next;
    setBoards(next);
  }, []);

  const acceptBoard = (incoming: ManagedEngineeringEvidenceBoard) => {
    const previous = currentBoards.current;
    const updated = mergeEngineeringBoard(previous, incoming);
    if (updated === previous) return false;
    replaceBoards(updated);
    return true;
  };

  const acceptBoardCollection = useCallback(async (res: Response, generation: number) => {
    if (!res.ok) return;
    const { data } = (await res.json()) as {
      data: { collectionVersion: number; boards: ManagedEngineeringEvidenceBoard[] };
    };
    if (
      generation !== defaultScopedCache.generation ||
      data.collectionVersion < latestCollectionVersion.current
    ) return;

    latestCollectionVersion.current = data.collectionVersion;
    setP5CollectionVersion(data.collectionVersion);
    const byId = new Map(
      currentBoards.current.map((board) => [board.review.reviewId, board]),
    );
    replaceBoards(data.boards.map((incoming) => {
      const current = byId.get(incoming.review.reviewId);
      return current && current.recordVersion > incoming.recordVersion ? current : incoming;
    }));
    setSelectedReviewId((id) => id || data.boards[0]?.review.reviewId || '');
  }, [replaceBoards]);

  // Revocation fail-closed screen wipe
  useEffect(() => {
    return defaultScopedCache.subscribeRevocation(() => {
      setRevoked(true);
      setDeliverables([]);
      setAnnotations([]);
      setMediaReviews([]);
      setSuites([]);
      replaceBoards([]);
      setReverificationDrafts({});
      setReverificationNotices({});
      inFlightReverifications.current.clear();
      setPendingReverifications(new Map());
      setConflictedVersions(new Map());
      setNotice({
        tone: 'bad',
        text: '当前会话已被撤销或失效，已立即清空批注与工程证据看板缓存，请重新登录。',
      });
    });
  }, [replaceBoards]);

  const refreshAll = useCallback(async () => {
    const generation = defaultScopedCache.generation;
    setBusy(true);
    try {
      const [p3Res, p5Res] = await Promise.all([
        fetch('/api/v1/annotations', { cache: 'no-store' }),
        fetch('/api/v1/engineering-review', { cache: 'no-store' }),
      ]);

      if (generation !== defaultScopedCache.generation) return;
      if (p3Res.status === 401 || p5Res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }

      if (p3Res.ok) {
        const json = (await p3Res.json()) as {
          data: {
            boardVersion: number;
            deliverables: DeliverableTargetRecord[];
            annotations: ManagedAnnotationRecord[];
            mediaReviews: ReadOnlyMediaReviewRecord[];
            suites: ManagedDeliverableSuite[];
          };
        };
        if (generation !== defaultScopedCache.generation) return;
        setP3BoardVersion(json.data.boardVersion);
        setDeliverables(json.data.deliverables);
        setAnnotations(json.data.annotations);
        setMediaReviews(json.data.mediaReviews);
        setSuites(json.data.suites);
        setSelectedDeliverableId((id) => id || json.data.deliverables[0]?.deliverableId || '');
      }

      await acceptBoardCollection(p5Res, generation);
    } catch {
      if (generation === defaultScopedCache.generation) {
        setNotice({ tone: 'bad', text: '刷新失败，请重试。' });
      }
    } finally {
      setBusy(false);
    }
  }, [acceptBoardCollection]);

  useEffect(() => {
    if (
      initialDeliverables.length === 0 &&
      initialBoards.length === 0 &&
      !revoked
    ) {
      void refreshAll();
    }
  }, [initialDeliverables.length, initialBoards.length, revoked, refreshAll]);

  const activeDeliverable = useMemo(
    () =>
      deliverables.find((d) => d.deliverableId === selectedDeliverableId) ??
      deliverables[0] ??
      null,
    [deliverables, selectedDeliverableId],
  );

  const activeAnnotations = useMemo(
    () =>
      activeDeliverable
        ? annotations.filter(
            (a) => a.record.deliverableId === activeDeliverable.deliverableId,
          )
        : annotations,
    [annotations, activeDeliverable],
  );

  const lostAnchorCount = useMemo(
    () =>
      annotations.filter(
        (a) =>
          a.record.anchorStatus === 'anchor_lost_reselect_required' ||
          a.record.versionedResignRequired,
      ).length,
    [annotations],
  );

  const activeBoard = useMemo(
    () =>
      boards.find((b) => b.review.reviewId === selectedReviewId) ??
      boards[0] ??
      null,
    [boards, selectedReviewId],
  );

  const handleCreateAnnotation = async () => {
    if (!activeDeliverable || !commentText.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const start = Math.max(0, Number.parseInt(anchorStart, 10) || 0);
      const end = Math.max(start + 1, Number.parseInt(anchorEnd, 10) || start + 10);
      const bboxParts = bboxText
        .split(',')
        .map((n) => Number.parseFloat(n.trim()));
      const bodyPayload =
        mediaKind === 'screenshot_region'
          ? {
              action: 'create_annotation',
              deliverableId: activeDeliverable.deliverableId,
              mediaKind,
              anchorSelector: `bbox:${bboxText.trim()}`,
              screenshotRegion: {
                x: bboxParts[0] ?? 24,
                y: bboxParts[1] ?? 48,
                width: Math.max(1, bboxParts[2] ?? 360),
                height: Math.max(1, bboxParts[3] ?? 120),
              },
              commentText: commentText.trim(),
            }
          : {
              action: 'create_annotation',
              deliverableId: activeDeliverable.deliverableId,
              mediaKind,
              anchorSelector: `offset:${start}..${end}`,
              contentOffset: { startOffset: start, endOffset: end },
              commentText: commentText.trim(),
            };

      const res = await fetch('/api/v1/annotations', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'if-match': `"v${p3BoardVersion}"`,
          'idempotency-key': makeIdempotencyKey('ann_create'),
        },
        body: JSON.stringify(bodyPayload),
      });

      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }

      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { annotation: ManagedAnnotationRecord; boardVersion: number };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({
          tone: 'bad',
          text: json.message ?? '添加锚点批注失败',
        });
        return;
      }

      setAnnotations((prev) => [...prev, json.data!.annotation]);
      setP3BoardVersion(json.data.boardVersion);
      setCommentText('');
      setNotice({
        tone: 'good',
        text: `已绑定不可变锚点批注 ${json.data.annotation.record.annotationId}（v${json.data.annotation.record.artifactVersion}）。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleLogMediaReview = async () => {
    if (
      !activeDeliverable ||
      !commentText.trim() ||
      !handbackInstruction.trim()
    ) {
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const usId = mediaKind === 'screenshot_region' ? 'US-074' : 'US-082';
      const res = await fetch('/api/v1/annotations', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'if-match': `"v${p3BoardVersion}"`,
          'idempotency-key': makeIdempotencyKey('media_review'),
        },
        body: JSON.stringify({
          action: 'create_media_review',
          deliverableId: activeDeliverable.deliverableId,
          usId,
          mediaKind,
          anchorSelector:
            mediaKind === 'screenshot_region'
              ? `bbox:${bboxText.trim()}`
              : `offset:${anchorStart}..${anchorEnd}`,
          questionOrFinding: commentText.trim(),
          handbackInstructionForOriginalTool: handbackInstruction.trim(),
        }),
      });
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { mediaReview: ReadOnlyMediaReviewRecord; boardVersion: number };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({ tone: 'bad', text: json.message ?? '记录只读审阅失败' });
        return;
      }
      setMediaReviews((prev) => [...prev, json.data!.mediaReview]);
      setP3BoardVersion(json.data.boardVersion);
      setNotice({
        tone: 'good',
        text: `已记录只读审阅 (${usId})，已附原工具修改指引，本系统未修改源文件。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleReselectAndResign = async (ann: ManagedAnnotationRecord) => {
    if (!activeDeliverable) return;
    setBusy(true);
    setNotice(null);
    try {
      const endOffset = Math.min(28, activeDeliverable.contentUtf8.length);
      const bodyPayload =
        ann.record.mediaKind === 'screenshot_region'
          ? {
              action: 'reselect_resign',
              newAnchorSelector: `bbox:${bboxText.trim()}`,
              screenshotRegion: { x: 24, y: 48, width: 360, height: 120 },
              expectedDeliverableVersion: activeDeliverable.artifactVersion,
              resignConfirmed: true,
            }
          : {
              action: 'reselect_resign',
              newAnchorSelector: `offset:0..${endOffset}`,
              contentOffset: { startOffset: 0, endOffset },
              expectedDeliverableVersion: activeDeliverable.artifactVersion,
              resignConfirmed: true,
            };

      const res = await fetch(
        `/api/v1/annotations/${encodeURIComponent(ann.record.annotationId)}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${ann.recordVersion}"`,
            'idempotency-key': makeIdempotencyKey('resign'),
          },
          body: JSON.stringify(bodyPayload),
        },
      );
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { annotation: ManagedAnnotationRecord };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({ tone: 'bad', text: json.message ?? '重新框选重签失败' });
        return;
      }
      setAnnotations((prev) =>
        prev.map((item) =>
          item.record.annotationId === json.data!.annotation.record.annotationId
            ? json.data!.annotation
            : item,
        ),
      );
      setNotice({
        tone: 'good',
        text: `批注 ${ann.record.annotationId} 已重新框选并完成 v${activeDeliverable.artifactVersion} 版本化重签。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmBaseline = async () => {
    if (!activeBoard) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/engineering-review/${encodeURIComponent(activeBoard.review.reviewId)}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${activeBoard.recordVersion}"`,
            'idempotency-key': makeIdempotencyKey('confirm_base'),
          },
          body: JSON.stringify({
            action: 'confirm_baseline',
            expectedWorkspaceId: activeBoard.baseline.workspaceId,
            expectedCommitSha: activeBoard.baseline.commitSha,
            branchName: activeBoard.baseline.branchName,
          }),
        },
      );
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { board: ManagedEngineeringEvidenceBoard };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({ tone: 'bad', text: json.message ?? '基线确认失败' });
        return;
      }
      acceptBoard(json.data.board);
      setNotice({
        tone: 'good',
        text: `已确认工作区 ${json.data.board.baseline.workspaceId} 基线 ${json.data.board.baseline.commitSha}。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleLocalizeError = async () => {
    if (!activeBoard || !errorExcerpt.trim() || !localizationSummary.trim()) {
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/engineering-review/${encodeURIComponent(activeBoard.review.reviewId)}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${activeBoard.recordVersion}"`,
            'idempotency-key': makeIdempotencyKey('localize'),
          },
          body: JSON.stringify({
            action: 'localize_error',
            pinnedCommitSha: activeBoard.baseline.commitSha,
            sanitizedErrorExcerpt: errorExcerpt.trim(),
            evidenceSufficient,
            suspectedLocations: evidenceSufficient
              ? [
                  {
                    filePath: returnFilePath.trim() || 'src/http/errors.ts',
                    lineNumber: 112,
                    symbolName: 'handleTimeout',
                    confidence: 'medium',
                  },
                ]
              : [],
            missingEvidenceItems: evidenceSufficient
              ? []
              : missingEvidenceInput
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
            summary: localizationSummary.trim(),
          }),
        },
      );
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { board: ManagedEngineeringEvidenceBoard };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({ tone: 'bad', text: json.message ?? '提交报错定位失败' });
        return;
      }
      acceptBoard(json.data.board);
      setErrorExcerpt('');
      setLocalizationSummary('');
      setNotice({
        tone: 'info',
        text: evidenceSufficient
          ? '已记录脱敏报错根因定位。'
          : '已记录「证据不足 (insufficient_evidence)」，不捏造根因。',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleReturnMobileIssue = async () => {
    if (!activeBoard || !returnDescription.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/v1/engineering-review/${encodeURIComponent(activeBoard.review.reviewId)}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${activeBoard.recordVersion}"`,
            'idempotency-key': makeIdempotencyKey('return_issue'),
          },
          body: JSON.stringify({
            action: 'return_issues',
            pinnedCommitSha: activeBoard.baseline.commitSha,
            clientSurface: 'mobile_web',
            issues: [
              {
                filePath: returnFilePath.trim(),
                lineRange: returnLineRange.trim(),
                severity: 'major',
                description: returnDescription.trim(),
              },
            ],
          }),
        },
      );
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      const json = (await res.json()) as {
        ok: boolean;
        message?: string;
        data?: { board: ManagedEngineeringEvidenceBoard };
      };
      if (!res.ok || !json.ok || !json.data) {
        setNotice({ tone: 'bad', text: json.message ?? '退回具体问题失败' });
        return;
      }
      acceptBoard(json.data.board);
      setReturnDescription('');
      setNotice({
        tone: 'warn',
        text: '已从移动端复核退回具体问题，等待修订后逐条复验。',
      });
    } finally {
      setBusy(false);
    }
  };

  const pendingReverification = activeBoard
    ? pendingReverifications.get(activeBoard.review.reviewId)
    : undefined;
  const activeReverificationPending = !!pendingReverification;
  const activeReverificationBlocked = activeBoard
    ? (conflictedVersions.get(activeBoard.review.reviewId) ?? -1) >= activeBoard.recordVersion
    : false;

  const handleReverifyIssue = async (issueId: string, verifiedPass: boolean) => {
    if (!activeBoard || revoked || busy || activeReverificationBlocked) return;
    const { review, recordVersion } = activeBoard;
    const { reviewId } = review;
    const key = reverificationKey(reviewId, issueId);
    const draft = reverificationDrafts[key];
    const current = currentBoards.current.find((board) => board.review.reviewId === reviewId);
    if (
      !draft ||
      current?.recordVersion !== recordVersion ||
      inFlightReverifications.current.has(reviewId)
    ) return;
    const payload = buildReverificationPayload(current, issueId, draft, verifiedPass);
    if (!payload) return;

    const generation = defaultScopedCache.generation;
    const report = (text: string) =>
      setReverificationNotices((previous) => ({ ...previous, [key]: text }));

    inFlightReverifications.current.set(reviewId, { key, draft });
    setPendingReverifications(new Map(inFlightReverifications.current));
    report('正在提交复验结果…');
    try {
      const res = await fetch(
        `/api/v1/engineering-review/${encodeURIComponent(reviewId)}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'if-match': `"v${recordVersion}"`,
            'idempotency-key': makeIdempotencyKey('reverify'),
          },
          body: JSON.stringify(payload),
        },
      );
      if (generation !== defaultScopedCache.generation) return;
      if (res.status === 401) {
        defaultScopedCache.clearAllOnRevocation();
        return;
      }
      if (res.status === 412) {
        setConflictedVersions((previous) => new Map(previous).set(reviewId, recordVersion));
        report('看板版本已更新。草稿已保留，请刷新并确认后重试。');
        try {
          const latest = await fetch('/api/v1/engineering-review', { cache: 'no-store' });
          if (generation !== defaultScopedCache.generation) return;
          if (latest.status === 401) {
            defaultScopedCache.clearAllOnRevocation();
            return;
          }
          await acceptBoardCollection(latest, generation);
        } catch {
          // Keep this version blocked until a newer snapshot arrives.
        }
        return;
      }

      const json = (await res.json().catch(() => null)) as {
        ok: boolean;
        message?: string;
        data?: { board: ManagedEngineeringEvidenceBoard };
      } | null;
      if (generation !== defaultScopedCache.generation) return;
      const incoming = json?.data?.board;
      if (
        !res.ok ||
        !json?.ok ||
        !incoming ||
        incoming.review.reviewId !== reviewId ||
        incoming.recordVersion <= recordVersion
      ) {
        report(json?.message ?? '提交复验失败，草稿已保留，可重试。');
        return;
      }
      const accepted = acceptBoard(incoming);
      // A successful receipt confirms this draft even when the board has already advanced.
      setReverificationDrafts((previous) => clearSubmittedDraft(previous, key, draft));
      report(accepted && !verifiedPass ? '已记录未通过，问题仍待复验。' : '');
    } catch {
      if (generation === defaultScopedCache.generation) {
        report('提交复验失败，草稿已保留，可重试。');
      }
    } finally {
      inFlightReverifications.current.delete(reviewId);
      setPendingReverifications(new Map(inFlightReverifications.current));
    }
  };

  if (revoked) {
    return (
      <section
        data-testid="p3-p5-revoked-guard"
        style={{
          padding: 20,
          borderRadius: 12,
          border: '1px solid var(--badLine)',
          background: 'var(--badBg)',
          color: 'var(--bad)',
          display: 'grid',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ShieldAlert size={18} />
          <strong>权限已撤销，已清空审阅批注与工程证据看板</strong>
        </div>
        <p style={{ margin: 0, fontSize: 13 }}>
          请重新完成身份验证后再访问当前工作区的只读批注与工程证据。
        </p>
      </section>
    );
  }

  return (
    <section
      aria-label="文件锚点批注与工程证据只读看板"
      data-testid="annotations-engineering-panel"
      style={{
        display: 'grid',
        gap: 16,
        background: 'var(--bg)',
        color: 'var(--fg)',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      {/* Tab Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          padding: '12px 16px',
          borderRadius: 12,
          border: '1px solid var(--line)',
          background: 'var(--chrome)',
        }}
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button
            variant={activeTab === 'p3_annotations' ? 'primary' : 'default'}
            onClick={() => setActiveTab('p3_annotations')}
            style={{ minHeight: 44 }}
          >
            <Anchor size={15} />
            <span>交付物批注与套包 (P3)</span>
          </Button>
          <Button
            variant={activeTab === 'p5_engineering' ? 'primary' : 'default'}
            onClick={() => setActiveTab('p5_engineering')}
            style={{ minHeight: 44 }}
          >
            <FileSearch size={15} />
            <span>工程证据只读看板 (P5)</span>
          </Button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Badge tone="info">
            <Eye size={12} /> 严格只读
          </Badge>
          {lostAnchorCount > 0 && (
            <Badge tone="bad">失效锚点 {lostAnchorCount}</Badge>
          )}
          <Button
            variant="ghost"
            onClick={() => void refreshAll()}
            disabled={busy}
            style={{ minHeight: 44 }}
          >
            <RefreshCw size={14} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          style={{
            padding: '12px 14px',
            borderRadius: 10,
            fontSize: 13,
            border: `1px solid ${
              notice.tone === 'good'
                ? 'var(--goodLine)'
                : notice.tone === 'warn'
                  ? 'var(--warnLine)'
                  : notice.tone === 'bad'
                    ? 'var(--badLine)'
                    : 'var(--line)'
            }`,
            background:
              notice.tone === 'good'
                ? 'var(--goodBg)'
                : notice.tone === 'warn'
                  ? 'var(--warnBg)'
                  : notice.tone === 'bad'
                    ? 'var(--badBg)'
                    : 'var(--infoBg)',
            color:
              notice.tone === 'good'
                ? 'var(--good)'
                : notice.tone === 'warn'
                  ? 'var(--warn)'
                  : notice.tone === 'bad'
                    ? 'var(--bad)'
                    : 'var(--info)',
          }}
        >
          {notice.text}
        </div>
      )}

      {activeTab === 'p3_annotations' ? (
        <div style={{ display: 'grid', gap: 16 }}>
          {/* Read-only guardrail banner (US-074, US-082) */}
          <div
            data-testid="p3-readonly-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '12px 16px',
              borderRadius: 11,
              border: '1px solid var(--line)',
              background: 'var(--panel)',
              fontSize: 13,
              color: 'var(--sub)',
            }}
          >
            <Lock size={16} />
            <span>{P3_UI_READ_ONLY_NOTICE}</span>
          </div>

          {/* Deliverable Selector & Anchor List (US-125) */}
          <Card
            title="交付物锚点批注与失效重签 (US-074 / US-082 / US-125)"
            subtitle={`面板版本 v${p3BoardVersion}`}
          >
            <div style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {deliverables.map((d) => (
                  <Button
                    key={d.deliverableId}
                    variant={
                      activeDeliverable?.deliverableId === d.deliverableId
                        ? 'primary'
                        : 'default'
                    }
                    onClick={() => setSelectedDeliverableId(d.deliverableId)}
                    style={{ minHeight: 44 }}
                  >
                    {d.title} (v{d.artifactVersion})
                  </Button>
                ))}
              </div>

              {activeDeliverable && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    border: '1px solid var(--line)',
                    background: 'var(--panel)',
                    display: 'grid',
                    gap: 6,
                    fontSize: 12.5,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 6,
                    }}
                  >
                    <strong>{activeDeliverable.title}</strong>
                    <span style={{ color: 'var(--sub)' }}>
                      原工具：{activeDeliverable.originalToolId} · SHA-256：
                      {activeDeliverable.artifactSha256.slice(0, 12)}
                    </span>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      color: 'var(--sub)',
                      fontFamily: 'inherit',
                      fontSize: 12.5,
                    }}
                  >
                    {activeDeliverable.contentUtf8}
                  </pre>
                </div>
              )}

              {/* Existing Annotations */}
              <div style={{ display: 'grid', gap: 10 }}>
                {activeAnnotations.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 13, color: 'var(--sub)' }}>
                    当前交付物暂无批注。
                  </p>
                ) : (
                  activeAnnotations.map((ann) => {
                    const statusInfo = ANCHOR_STATUS_META[ann.record.anchorStatus];
                    return (
                      <div
                        key={ann.record.annotationId}
                        style={{
                          padding: 12,
                          borderRadius: 10,
                          border: '1px solid var(--line)',
                          background: 'var(--bg)',
                          display: 'grid',
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 8,
                          }}
                        >
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <Badge tone={statusInfo.tone}>
                              {statusInfo.label}
                            </Badge>
                            <code style={{ fontSize: 12, color: 'var(--sub)' }}>
                              {ann.record.anchorSelector}
                            </code>
                          </div>
                          <span style={{ fontSize: 12, color: 'var(--sub)' }}>
                            v{ann.record.artifactVersion} · 仅原工具执行修改
                          </span>
                        </div>

                        <p style={{ margin: 0, fontSize: 13 }}>
                          {ann.record.commentText}
                        </p>

                        {ann.record.anchorStatus ===
                          'anchor_lost_reselect_required' && (
                          <div
                            style={{
                              padding: 10,
                              borderRadius: 8,
                              border: '1px solid var(--badLine)',
                              background: 'var(--badBg)',
                              color: 'var(--bad)',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: 8,
                              fontSize: 12.5,
                            }}
                          >
                            <span>
                              <AlertTriangle size={14} />{' '}
                              {ann.lostAnchorReason ??
                                'ANCHOR_LOST_RESELECT_REQUIRED：请重新框选并按当前版本重签'}
                            </span>
                            <Button
                              variant="primary"
                              disabled={busy}
                              onClick={() => void handleReselectAndResign(ann)}
                              style={{ minHeight: 44 }}
                            >
                              <RotateCcw size={14} />
                              <span>重新框选并按版本重签</span>
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Composer for US-074 / US-082 / US-125 */}
              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  display: 'grid',
                  gap: 10,
                }}
              >
                <strong style={{ fontSize: 13 }}>
                  新增不可变锚点批注或只读审阅提问
                </strong>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                    gap: 10,
                  }}
                >
                  <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                    <span>媒介类型</span>
                    <select
                      value={mediaKind}
                      onChange={(e) => setMediaKind(e.target.value as MediaKind)}
                      style={{
                        minHeight: 44,
                        padding: '8px 10px',
                        borderRadius: 8,
                        border: '1px solid var(--stroke)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                      }}
                    >
                      <option value="document_text">文档正文偏移</option>
                      <option value="screenshot_region">截图区域框选</option>
                      <option value="pdf_page">PDF 页码偏移</option>
                    </select>
                  </label>

                  {mediaKind === 'screenshot_region' ? (
                    <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                      <span>截图区域 (x,y,w,h)</span>
                      <input
                        value={bboxText}
                        onChange={(e) => setBboxText(e.target.value)}
                        style={{
                          minHeight: 44,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--stroke)',
                          background: 'var(--bg)',
                          color: 'var(--fg)',
                        }}
                      />
                    </label>
                  ) : (
                    <>
                      <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                        <span>起始偏移</span>
                        <input
                          value={anchorStart}
                          onChange={(e) => setAnchorStart(e.target.value)}
                          style={{
                            minHeight: 44,
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--stroke)',
                            background: 'var(--bg)',
                            color: 'var(--fg)',
                          }}
                        />
                      </label>
                      <label style={{ display: 'grid', gap: 4, fontSize: 12 }}>
                        <span>结束偏移</span>
                        <input
                          value={anchorEnd}
                          onChange={(e) => setAnchorEnd(e.target.value)}
                          style={{
                            minHeight: 44,
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--stroke)',
                            background: 'var(--bg)',
                            color: 'var(--fg)',
                          }}
                        />
                      </label>
                    </>
                  )}
                </div>

                <textarea
                  placeholder="填写具体批注或截图提问内容..."
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  rows={2}
                  style={{
                    padding: '9px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--stroke)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontFamily: 'inherit',
                    fontSize: 13,
                  }}
                />
                <input
                  placeholder="交回原工具执行的修改说明（用于只读文件/截图审阅）"
                  value={handbackInstruction}
                  onChange={(e) => setHandbackInstruction(e.target.value)}
                  style={{
                    minHeight: 44,
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--stroke)',
                    background: 'var(--bg)',
                    color: 'var(--fg)',
                    fontSize: 13,
                  }}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    variant="primary"
                    disabled={busy || !activeDeliverable || !commentText.trim()}
                    onClick={() => void handleCreateAnnotation()}
                    style={{ minHeight: 44 }}
                  >
                    绑定锚点批注
                  </Button>
                  <Button
                    variant="default"
                    disabled={
                      busy ||
                      !activeDeliverable ||
                      !commentText.trim() ||
                      !handbackInstruction.trim()
                    }
                    onClick={() => void handleLogMediaReview()}
                    style={{ minHeight: 44 }}
                  >
                    记录只读审阅并回传原工具
                  </Button>
                </div>
              </div>

              {mediaReviews.length > 0 && (
                <div style={{ display: 'grid', gap: 8 }}>
                  <strong style={{ fontSize: 12.5, color: 'var(--sub)' }}>
                    最近只读文件/截图审阅记录 ({mediaReviews.length})
                  </strong>
                  {mediaReviews.map((mr) => (
                    <div
                      key={mr.reviewId}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        border: '1px solid var(--line)',
                        background: 'var(--chrome)',
                        fontSize: 12.5,
                        display: 'grid',
                        gap: 4,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Badge tone="info">{mr.usId}</Badge>
                        <span>{mr.questionOrFinding}</span>
                      </div>
                      <span style={{ color: 'var(--sub)' }}>
                        原工具修改指引：{mr.handbackInstructionForOriginalTool}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>

          {/* Bundled Deliverable Suite Card (US-127) */}
          <Card
            title="成套交付物统一版本取回 (US-127)"
            subtitle={`共 ${suites.length} 套已校验一致`}
          >
            <div style={{ display: 'grid', gap: 10 }}>
              {suites.length === 0 ? (
                <p style={{ margin: 0, fontSize: 13, color: 'var(--sub)' }}>
                  暂无已校验成套交付物。
                </p>
              ) : (
                suites.map((item) => (
                  <div
                    key={item.suite.suiteId}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      border: '1px solid var(--goodLine)',
                      background: 'var(--goodBg)',
                      display: 'grid',
                      gap: 6,
                      fontSize: 12.5,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                      }}
                    >
                      <strong>
                        <Layers size={14} /> {item.suite.suiteId} · 核准版本 v
                        {item.approvedVersion}
                      </strong>
                      <Badge tone="good">
                        bundleVersionConsistent: true
                      </Badge>
                    </div>
                    <div style={{ color: 'var(--sub)' }}>
                      放行许可：{item.suite.releaseId} · 产物数：
                      {item.artifacts.length} · 套件摘要：
                      <code>{item.suite.suiteDigestSha256.slice(0, 16)}</code>
                    </div>
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 16 }}>
          {/* P5 Strictly Read-Only Banner */}
          <div
            data-testid="p5-readonly-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '12px 16px',
              borderRadius: 11,
              border: '1px solid var(--warnLine)',
              background: 'var(--warnBg)',
              color: 'var(--warn)',
              fontSize: 13,
            }}
          >
            <ShieldCheck size={16} />
            <span>{P5_UI_READ_ONLY_NOTICE}</span>
          </div>

          <Card
            title="工程证据只读看板 (US-128 / 129 / 131 / 132 / 133)"
            subtitle={`集合版本 v${p5CollectionVersion}`}
          >
            <div style={{ display: 'grid', gap: 14 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {boards.map((b) => (
                  <Button
                    key={b.review.reviewId}
                    variant={
                      activeBoard?.review.reviewId === b.review.reviewId
                        ? 'primary'
                        : 'default'
                    }
                    aria-pressed={activeBoard?.review.reviewId === b.review.reviewId}
                    onClick={() => setSelectedReviewId(b.review.reviewId)}
                    style={{ minHeight: 44 }}
                  >
                    {b.title} · {b.review.reviewId} ({b.baseline.commitSha})
                  </Button>
                ))}
              </div>

              {activeBoard && (
                <>
                  {/* US-128 Baseline + US-133 Strict 3-State Separation */}
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      border: '1px solid var(--line)',
                      background: 'var(--panel)',
                      display: 'grid',
                      gap: 10,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <GitBranch size={15} />
                        <strong>
                          {activeBoard.baseline.workspaceId} ·{' '}
                          {activeBoard.baseline.branchName} @{' '}
                          <code>{activeBoard.baseline.commitSha}</code>
                        </strong>
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Badge
                          tone={
                            activeBoard.baseline.baselineConfirmed
                              ? 'good'
                              : 'warn'
                          }
                        >
                          {activeBoard.baseline.baselineConfirmed
                            ? '基线已确认'
                            : '待确认基线'}
                        </Badge>
                        <Badge tone={STAGE_META[activeBoard.review.stage].tone}>
                          {STAGE_META[activeBoard.review.stage].label}
                        </Badge>
                      </div>
                    </div>

                    {/* Explicit 3-State Separation Strip (US-133) */}
                    <div
                      data-testid="p5-stage-separation"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                        gap: 8,
                        fontSize: 12.5,
                      }}
                    >
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--line)',
                          background: 'var(--bg)',
                        }}
                      >
                        <div>1. 已改 (modified)</div>
                        <strong>
                          {activeBoard.stageState.isModified ? '是' : '否'}
                        </strong>
                      </div>
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--line)',
                          background: 'var(--bg)',
                        }}
                      >
                        <div>2. 已合入 (merged)</div>
                        <strong>
                          {activeBoard.stageState.isMerged
                            ? `是 (PR #${activeBoard.stageState.prNumber ?? '-'})`
                            : '否'}
                        </strong>
                      </div>
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--line)',
                          background: 'var(--bg)',
                        }}
                      >
                        <div>3. 真的已上线 (deployed)</div>
                        <strong>
                          {activeBoard.stageState.isDeployed
                            ? `是 (${activeBoard.stageState.deploymentRef})`
                            : '否（尚未上线）'}
                        </strong>
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 8,
                        fontSize: 12.5,
                        color: 'var(--sub)',
                      }}
                    >
                      <span>{activeBoard.stageState.mergedVsDeployedWarning}</span>
                      {!activeBoard.baseline.baselineConfirmed && (
                        <Button
                          variant="primary"
                          disabled={busy || activeReverificationPending}
                          onClick={() => void handleConfirmBaseline()}
                          style={{ minHeight: 44 }}
                        >
                          <CheckCircle2 size={14} />
                          <span>确认工作区与提交基线</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* US-129 Error Localization (Allows Insufficient Evidence) */}
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      display: 'grid',
                      gap: 10,
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>
                      报错堆栈定位（允许证据不足 · US-129）
                    </strong>
                    {activeBoard.localizations.map((loc) => (
                      <div
                        key={loc.localizationId}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          fontSize: 12.5,
                          display: 'grid',
                          gap: 4,
                        }}
                      >
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <Badge
                            tone={
                              loc.verdict === 'insufficient_evidence'
                                ? 'warn'
                                : 'good'
                            }
                          >
                            {loc.verdict === 'insufficient_evidence'
                              ? '证据不足 (insufficient_evidence)'
                              : '已定位根因'}
                          </Badge>
                          <span>{loc.summary}</span>
                        </div>
                        {loc.missingEvidenceItems.length > 0 && (
                          <div style={{ color: 'var(--sub)' }}>
                            待补脱敏证据：{loc.missingEvidenceItems.join('；')}
                          </div>
                        )}
                      </div>
                    ))}

                    <textarea
                      placeholder="粘贴已脱敏报错堆栈片段（系统自动拦截任何未脱敏密钥或原始日志）"
                      value={errorExcerpt}
                      onChange={(e) => setErrorExcerpt(e.target.value)}
                      rows={2}
                      style={{
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--stroke)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: 13,
                      }}
                    />
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12.5,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={evidenceSufficient}
                        onChange={(e) => setEvidenceSufficient(e.target.checked)}
                      />
                      <span>证据充分（未勾选时明确记录为「证据不足」，绝不臆测根因）</span>
                    </label>
                    {!evidenceSufficient && (
                      <textarea
                        placeholder="列出缺失的脱敏证据项（每行一项）"
                        value={missingEvidenceInput}
                        onChange={(e) => setMissingEvidenceInput(e.target.value)}
                        rows={2}
                        style={{
                          padding: '8px 12px',
                          borderRadius: 8,
                          border: '1px solid var(--stroke)',
                          background: 'var(--bg)',
                          color: 'var(--fg)',
                          fontSize: 12.5,
                        }}
                      />
                    )}
                    <input
                      placeholder="定位结论或证据不足说明"
                      value={localizationSummary}
                      onChange={(e) => setLocalizationSummary(e.target.value)}
                      style={{
                        minHeight: 44,
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--stroke)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: 13,
                      }}
                    />
                    <div>
                      <Button
                        variant="default"
                        disabled={
                          busy ||
                          activeReverificationPending ||
                          !errorExcerpt.trim() ||
                          !localizationSummary.trim()
                        }
                        onClick={() => void handleLocalizeError()}
                        style={{ minHeight: 44 }}
                      >
                        提交脱敏报错分析
                      </Button>
                    </div>
                  </div>

                  {/* US-131 Mobile Change Return & US-132 Re-verify & Close */}
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      border: '1px solid var(--line)',
                      background: 'var(--bg)',
                      display: 'grid',
                      gap: 10,
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>
                      移动端变更退回与逐条复验关单 (US-131 / US-132)
                    </strong>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns:
                          'repeat(auto-fit, minmax(160px, 1fr))',
                        gap: 8,
                      }}
                    >
                      <input
                        placeholder="文件路径"
                        value={returnFilePath}
                        onChange={(e) => setReturnFilePath(e.target.value)}
                        style={{
                          minHeight: 44,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--stroke)',
                          background: 'var(--bg)',
                          color: 'var(--fg)',
                          fontSize: 13,
                        }}
                      />
                      <input
                        placeholder="行号区间 (如 L45-L68)"
                        value={returnLineRange}
                        onChange={(e) => setReturnLineRange(e.target.value)}
                        style={{
                          minHeight: 44,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--stroke)',
                          background: 'var(--bg)',
                          color: 'var(--fg)',
                          fontSize: 13,
                        }}
                      />
                    </div>
                    <input
                      placeholder="具体问题描述（禁止笼统退回）"
                      value={returnDescription}
                      onChange={(e) => setReturnDescription(e.target.value)}
                      style={{
                        minHeight: 44,
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--stroke)',
                        background: 'var(--bg)',
                        color: 'var(--fg)',
                        fontSize: 13,
                      }}
                    />
                    <div>
                      <Button
                        variant="default"
                        disabled={
                          busy || activeReverificationPending || !returnDescription.trim()
                        }
                        onClick={() => void handleReturnMobileIssue()}
                        style={{ minHeight: 44 }}
                      >
                        退回具体问题
                      </Button>
                    </div>

                    {activeReverificationBlocked && (
                      <div role="status">看板版本已过期，请刷新后继续复验。</div>
                    )}
                    {activeBoard.issues.map((issue) => {
                      const key = reverificationKey(activeBoard.review.reviewId, issue.issueId);
                      const version = activeBoard.recordVersion;
                      const draft = reverificationDrafts[key] ?? emptyReverificationDraft(version);
                      return (
                        <IssueReverificationRow
                          key={key}
                          issue={issue}
                          recordVersion={version}
                          draft={draft}
                          draftPending={pendingReverification?.key === key &&
                            pendingReverification.draft === draft}
                          blocked={activeReverificationBlocked}
                          busy={busy || activeReverificationPending}
                          notice={reverificationNotices[key]}
                          onEdit={(field, value) => {
                            setReverificationDrafts((previous) => ({
                              ...previous,
                              [key]: {
                                ...(previous[key] ?? emptyReverificationDraft(version)),
                                [field]: value,
                              },
                            }));
                            setReverificationNotices((previous) => ({ ...previous, [key]: '' }));
                          }}
                          onConfirm={() => {
                            setReverificationDrafts((previous) => {
                              const saved = previous[key];
                              if (!saved) return previous;
                              return { ...previous, [key]: { ...saved, sourceVersion: version } };
                            });
                            setReverificationNotices((previous) => ({ ...previous, [key]: '' }));
                          }}
                          onSubmit={(passed) => void handleReverifyIssue(issue.issueId, passed)}
                        />
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </Card>
        </div>
      )}
    </section>
  );
}

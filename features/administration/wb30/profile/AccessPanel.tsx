import { Columns2, FilePenLine, FileSearch, Folder, FolderOpen, Globe, History, Mail, ShieldCheck, UserRound } from 'lucide-react';
import { useState } from 'react';
import type { SettingsEditor } from './state';
import type {
  BotProfileProps,
  ProfileAccess,
  ProfileAccessDraft,
  ProfileLeaveGuard,
  ProfileLocation,
  ProfilePermission,
  ProfileRead,
  ProfileRevision,
  ProfileScope,
} from './types';
import { Badge, Choices, Info, List, Modal, Read, Row, SaveBar, Section, SubmitForm } from './ui';
import styles from './profile.module.css';

const permissionLabels: Readonly<Record<ProfilePermission, string>> = {
  allow: '允许',
  confirm: '每次确认',
  deny: '禁止',
};

const permissionTones: Readonly<Record<ProfilePermission, 'green' | 'amber' | 'muted'>> = {
  allow: 'green',
  confirm: 'amber',
  deny: 'muted',
};

const permissionDescriptions: Readonly<Record<ProfilePermission, string>> = {
  allow: '在主体授权与项目策略范围内直接放行。',
  confirm: '仅授权当前单次动作，执行前须单独审批。',
  deny: '强制阻断执行（拒绝永远优先，不可被覆盖）。',
};

const toolIcons = { attachment: FolderOpen, web: Globe, write: FilePenLine, send: Mail };

type Choice =
  | { readonly kind: 'tool'; readonly selected: ProfilePermission; readonly id: string }
  | { readonly kind: 'skill'; readonly selected: 'true' | 'false'; readonly id: string };

function normalizePermission(value: unknown): ProfilePermission {
  return value === 'allow' || value === 'confirm' || value === 'deny' ? value : 'deny';
}

function scopeKey(scope: ProfileScope): string {
  return scope.kind === 'personal' ? 'personal' : `project:${scope.projectId}`;
}

function deduplicateLocations(locations: readonly ProfileLocation[]): readonly ProfileLocation[] {
  const seen = new Set<string>();
  const unique: ProfileLocation[] = [];
  for (const location of locations) {
    const key = scopeKey(location.scope);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(location);
    }
  }
  return unique;
}

function normalizeAllowedChoices(choices: readonly ProfilePermission[]): readonly ProfilePermission[] {
  const seen = new Set<ProfilePermission>();
  const valid: ProfilePermission[] = [];
  for (const item of choices) {
    if ((item === 'allow' || item === 'confirm' || item === 'deny') && !seen.has(item)) {
      seen.add(item);
      valid.push(item);
    }
  }
  return valid;
}

/**
 * Pure structural mirror of WB30 BE B2 `GET /bots/:id/access` DTO
 * (strictly decoupled from `packages/plane1-*` for commercial build isolation).
 */
export interface Wb30BotAccessDto {
  readonly botId: string;
  readonly permissionRevision: string;
  readonly skills: readonly {
    readonly skillId: string;
    readonly label?: string;
    readonly description?: string;
    readonly enabled: boolean;
    readonly editable: boolean;
  }[];
  readonly tools: readonly {
    readonly toolId: string;
    readonly label?: string;
    readonly description?: string;
    readonly mode: ProfilePermission | string;
    readonly allowedModes: readonly (ProfilePermission | string)[];
  }[];
  readonly locations: readonly ProfileScope[];
  readonly effectiveGrantIds: readonly string[];
}

/**
 * Pure structural mirror of WB30 BE B2 `GET /bots/:id/access/audit` DTO.
 */
export interface Wb30BotAccessAuditDto {
  readonly botId: string;
  readonly permissionRevision: string;
  readonly entries: readonly {
    readonly auditId: string;
    readonly actorId: string;
    readonly at: string;
    readonly permissionRevision: string;
    readonly summary?: string;
    readonly eventKind?: 'access_patch' | 'tool_access_denied';
    readonly toolId?: string | null;
    readonly outcome?: 'committed' | 'denied';
  }[];
}

/**
 * Maps WB30 BE B2 access & audit DTOs into `ProfileAccess` with fail-closed normalization.
 */
export function mapWb30AccessToProfileAccess(
  dto: Wb30BotAccessDto,
  auditRead: ProfileRead<Wb30BotAccessAuditDto>,
  options?: {
    readonly resolveLocationLabel?: (scope: ProfileScope) => string;
    readonly formatAuditDate?: (iso: string) => string;
  },
): ProfileAccess {
  const resolveLocationLabel =
    options?.resolveLocationLabel ??
    ((scope: ProfileScope) => (scope.kind === 'personal' ? '个人空间' : scope.projectId));
  const formatAuditDate = options?.formatAuditDate ?? ((iso: string) => iso);

  const locations = deduplicateLocations(
    dto.locations.map((scope) => ({
      scope,
      label: resolveLocationLabel(scope),
      description: scope.kind === 'personal' ? '仅本人可使用。' : '遵循项目授权范围。',
    })),
  );

  const history: ProfileRead<readonly ProfileRevision[]> =
    auditRead.status === 'ready'
      ? {
          status: 'ready',
          value: auditRead.value.entries.map((entry) => ({
            revision: entry.permissionRevision,
            date: formatAuditDate(entry.at),
            label:
              entry.summary && entry.summary.trim().length > 0
                ? entry.summary
                : entry.eventKind === 'tool_access_denied'
                  ? `权限拒绝（${entry.toolId ?? '未知工具'}）`
                  : '更新权限配置',
          })),
        }
      : auditRead;

  return {
    revision: dto.permissionRevision,
    skills: dto.skills.map((skill) => ({
      id: skill.skillId,
      label: skill.label ?? skill.skillId,
      description: skill.description,
      enabled: Boolean(skill.enabled),
      editable: Boolean(skill.editable),
    })),
    tools: dto.tools.map((tool) => {
      const allowedChoices = normalizeAllowedChoices(
        tool.allowedModes.map((m) => normalizePermission(m)),
      );
      return {
        id: tool.toolId,
        label: tool.label ?? tool.toolId,
        description: tool.description,
        permission: normalizePermission(tool.mode),
        allowedChoices: allowedChoices.length > 0 ? allowedChoices : ['deny'],
      };
    }),
    locations,
    history,
  };
}

/**
 * Converts `ProfileAccessDraft` into WB30 BE B2 `PATCH /bots/:id/access` delta arrays.
 */
export function buildWb30PatchAccessChanges(draft: ProfileAccessDraft): {
  readonly skillChanges: readonly { readonly skillId: string; readonly enabled: boolean }[];
  readonly toolChanges: readonly { readonly toolId: string; readonly mode: ProfilePermission }[];
} {
  return {
    skillChanges: draft.skills.map((item) => ({
      skillId: item.skillId,
      enabled: item.enabled,
    })),
    toolChanges: draft.tools.map((item) => ({
      toolId: item.toolId,
      mode: normalizePermission(item.permission),
    })),
  };
}

export function AccessPanel({ botId, data, host, leave, editor, editable }: {
  botId: string;
  data: ProfileAccess;
  host: BotProfileProps;
  leave: ProfileLeaveGuard;
  editor: SettingsEditor<ProfileAccessDraft>;
  editable: boolean;
}) {
  const [history, setHistory] = useState(false);
  const [choice, setChoice] = useState<Choice>();
  // Defense-in-depth: never permit writes in read-only mode or without an explicit host save callback.
  const canEdit = editable && !host.readOnly && !!host.onSaveAccess;
  const staged = editor.value ?? { tools: [], skills: [] };
  const locations = deduplicateLocations(data.locations);
  const selectedTool = choice?.kind === 'tool' ? data.tools.find((tool) => tool.id === choice.id) : undefined;
  const selectedSkill = choice?.kind === 'skill' ? data.skills.find((skill) => skill.id === choice.id) : undefined;
  const selectedToolChoices = selectedTool ? normalizeAllowedChoices(selectedTool.allowedChoices) : [];

  const hasRevisionConflict = Boolean(
    editor.value && editor.expectedRevision && editor.expectedRevision !== data.revision,
  );

  function apply() {
    if (!canEdit || editor.busy || !choice) return;
    let next: ProfileAccessDraft;
    if (choice.kind === 'tool') {
      if (!selectedTool || !selectedToolChoices.includes(choice.selected)) return;
      const baseline = normalizePermission(selectedTool.permission);
      const remaining = staged.tools.filter((item) => item.toolId !== choice.id);
      if (choice.selected !== baseline) {
        next = { ...staged, tools: [...remaining, { toolId: choice.id, permission: choice.selected }] };
      } else {
        next = { ...staged, tools: remaining };
      }
    } else {
      if (!selectedSkill?.editable) return;
      const enabled = choice.selected === 'true';
      const remaining = staged.skills.filter((item) => item.skillId !== choice.id);
      next = {
        ...staged,
        skills: enabled === selectedSkill.enabled ? remaining : [...remaining, { skillId: choice.id, enabled }],
      };
    }

    const matchesBaseline =
      next.skills.length === 0 &&
      next.tools.length === 0 &&
      (!editor.expectedRevision || editor.expectedRevision === data.revision);

    if (matchesBaseline) editor.cancel();
    else editor.stage(next, data.revision);
    setChoice(undefined);
  }

  const valid =
    staged.tools.every((item) =>
      data.tools.some(
        (tool) =>
          item.toolId === tool.id &&
          normalizeAllowedChoices(tool.allowedChoices).includes(item.permission),
      ),
    ) &&
    staged.skills.every((item) =>
      data.skills.some((skill) => skill.id === item.skillId && skill.editable),
    );

  const readOnlyNotice = host.readOnly
    ? '当前为只读，无法保存技能或权限变更。'
    : host.mode === 'prototype'
      ? '当前为原型预览，未接入真实权限持久化，无法保存技能或权限变更。'
      : '当前为只读，无法保存技能或权限变更。';

  return (
    <div className={styles.columns}>
      <div>
        <Section title="可用技能">
          <List empty="暂无可用技能">
            {data.skills.length > 0 && data.skills.map((skill, index) => {
              const stagedSkill = staged.skills.find((item) => item.skillId === skill.id);
              const enabled = stagedSkill?.enabled ?? skill.enabled;
              const Icon = index === 1 ? Columns2 : FileSearch;
              return (
                <Row
                  key={skill.id}
                  icon={<Icon size={17} />}
                  title={skill.label}
                  detail={skill.description}
                  end={<Badge tone={enabled ? 'green' : 'muted'}>{enabled ? '已启用' : '已停用'}</Badge>}
                  onClick={canEdit && skill.editable && !editor.busy ? () =>
                    setChoice({ kind: 'skill', id: skill.id, selected: enabled ? 'true' : 'false' }) : undefined}
                />
              );
            })}
          </List>
        </Section>
        <Section title="工具与操作">
          <List empty="暂无工具授权记录">
            {data.tools.length > 0 && data.tools.map((tool) => {
              const allowedChoices = normalizeAllowedChoices(tool.allowedChoices);
              const permission = normalizePermission(
                staged.tools.find((item) => item.toolId === tool.id)?.permission ?? tool.permission,
              );
              const Icon = toolIcons[tool.id as keyof typeof toolIcons] ?? ShieldCheck;
              return (
                <Row
                  key={tool.id}
                  icon={<Icon size={17} />}
                  title={tool.label}
                  detail={tool.description}
                  end={<Badge tone={permissionTones[permission]}>{permissionLabels[permission]}</Badge>}
                  onClick={canEdit && allowedChoices.length > 0 && !editor.busy ? () =>
                    setChoice({ kind: 'tool', id: tool.id, selected: permission }) : undefined}
                />
              );
            })}
          </List>
          {!canEdit && <p className={styles.helper}>{readOnlyNotice}</p>}
          {canEdit && editor.value && <>
            {hasRevisionConflict && (
              <p className={styles.note} role="status">
                服务端权限版本已更新至 {data.revision}（当前草稿基于 {editor.expectedRevision}）。已保留当前草稿，请先查看变更记录或取消草稿后重新应用。
              </p>
            )}
            {!valid && <p className={styles.note}>授权选项已变化，请取消草稿后重读。</p>}
            <SaveBar
              dirty
              valid={valid}
              busy={editor.busy}
              cancel={editor.cancel}
              save={editor.save}
              extra={<span className={styles.version}>权限版本 {data.revision}</span>}
            />
          </>}
        </Section>
      </div>
      <div>
        <Section title="可用位置">
          <List empty="暂无已授权位置">
            {locations.length > 0 && locations.map((location) => {
              const Icon = location.scope.kind === 'project' ? Folder : UserRound;
              return (
                <Row
                  key={scopeKey(location.scope)}
                  icon={<Icon size={17} />}
                  title={location.label}
                  detail={location.description}
                  end={<Badge tone="muted">{location.scope.kind === 'project' ? '项目' : '个人'}</Badge>}
                  onClick={location.scope.kind === 'project' && host.onOpenLocation
                    ? () => leave(() => host.onOpenLocation?.({ botId, scope: location.scope })) : undefined}
                />
              );
            })}
          </List>
        </Section>
        <Info icon={<ShieldCheck size={17} />} title="权限如何生效">
          加入项目后，按主体授权、项目策略、Bot 允许范围与本次确认取交集，禁止永远优先；每次确认仅授权当前单次动作。开关技能与复制 Bot 绝不自动新增授权。
        </Info>
        <button className={`${styles.button} ${styles.blockButton}`} type="button" onClick={() => setHistory(true)}>
          <History size={16} />查看权限变更记录
        </button>
      </div>
      {canEdit && choice && (selectedTool || selectedSkill) && (
        <Modal
          title={selectedTool?.label ?? selectedSkill?.label ?? ''}
          onClose={() => setChoice(undefined)}
          busy={editor.busy}
        >
          <SubmitForm submit={apply}>
            {choice.kind === 'tool' && selectedTool && (
              <Choices
                selected={choice.selected}
                options={selectedToolChoices.map((value) => ({
                  id: value,
                  label: permissionLabels[value],
                  description: permissionDescriptions[value],
                }))}
                onChange={(selected) => setChoice({ ...choice, selected: normalizePermission(selected) })}
              />
            )}
            {choice.kind === 'skill' && (
              <Choices
                selected={choice.selected}
                options={[
                  { id: 'true', label: '已启用', description: '仅启用该技能说明，不新增任何工具或位置授权。' },
                  { id: 'false', label: '已停用', description: '停用该技能，不影响已有权限边界。' },
                ]}
                onChange={(selected) => setChoice({ ...choice, selected: selected === 'true' ? 'true' : 'false' })}
              />
            )}
            <p className={styles.helper}>
              {choice.kind === 'skill'
                ? '开关技能仅调整工作流能力，不会自动新增或扩大权限。'
                : '最终生效结果以服务端权限求交为准（拒绝优先）。'}
            </p>
            <div className={styles.actions}>
              <button className={styles.button} type="button" disabled={editor.busy} onClick={() => setChoice(undefined)}>取消</button>
              <button
                className={styles.primary}
                type="submit"
                disabled={
                  editor.busy ||
                  (choice.kind === 'tool' && !selectedToolChoices.includes(choice.selected))
                }
              >
                应用到草稿
              </button>
            </div>
          </SubmitForm>
        </Modal>
      )}
      {history && (
        <Modal title="权限变更记录" onClose={() => setHistory(false)}>
          <p className={styles.helper}>当前版本 {data.revision}</p>
          <Read
            data={data.history}
            retry={host.onRetry ? () => host.onRetry?.({ botId, tab: 'access' }) : undefined}
            render={(records) => (
              <List empty="暂无变更记录">
                {records.length > 0 && records.map((record, index) => (
                  <Row
                    key={`${record.revision}-${record.date}-${index}`}
                    icon={<History size={17} />}
                    title={record.label}
                    detail={record.date}
                    end={record.revision}
                  />
                ))}
              </List>
            )}
          />
        </Modal>
      )}
    </div>
  );
}

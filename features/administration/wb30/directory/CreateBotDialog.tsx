import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Sparkles } from 'lucide-react';
import { CollectionState, Dialog, Tabs } from './controls';
import { failureText, matchesReadback, nameExists, newOperationId } from './directory-utils';
import { useDirectoryMutation } from './useDirectoryMutation';
import type {
  BotDirectoryBot, BotDirectoryConfig, BotDirectoryCreateMode, BotDirectoryCreateRequest,
  BotDirectoryDraft, BotDirectoryProps, BotDirectorySaveInput,
} from './types';
import styles from './directory.module.css';

const modes = [
  { id: 'description', label: '描述需求' },
  { id: 'template', label: '从模板创建' },
  { id: 'blank', label: '空白创建' },
] as const;

const emptyConfig = { name: '', responsibility: '', systemPrompt: '', outputFormat: '' };

type CreationSource =
  | { source: 'description'; draft: BotDirectoryDraft }
  | { source: 'template'; templateId: string; templateRevision: number | string }
  | { source: 'blank' };

interface CreateBotDialogProps {
  readonly request: BotDirectoryCreateRequest;
  readonly templates: BotDirectoryProps['templates'];
  readonly bots: readonly BotDirectoryBot[];
  readonly drafting: BotDirectoryProps['drafting'];
  readonly onSave: NonNullable<BotDirectoryProps['onSave']>;
  readonly retryTemplates?: () => void;
  readonly close: () => void;
  readonly saved: (bot: BotDirectoryBot) => void;
}

export function CreateBotDialog({ request, templates, bots, drafting, onSave, retryTemplates, close, saved }: CreateBotDialogProps) {
  const id = useId();
  const [mode, setMode] = useState(request.mode);
  const [description, setDescription] = useState('');
  const [usageConfirmed, setUsageConfirmed] = useState(false);
  const [templateId, setTemplateId] = useState(request.mode === 'template' ? request.templateId : undefined);
  const [blank, setBlank] = useState(emptyConfig);
  const [preview, setPreview] = useState<{ source: CreationSource; config: BotDirectoryConfig }>();
  const [generationError, setGenerationError] = useState<string>();
  const [generating, setGenerating] = useState(false);
  const generation = useRef<AbortController | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const mutation = useDirectoryMutation<BotDirectoryBot>();
  const projectId = request.scope.projectId;
  const template = templates.state === 'ready' ? templates.items.find((item) => item.id === templateId) : undefined;
  const showPreview = Boolean(preview);

  useEffect(() => () => generation.current?.abort(), []);
  useEffect(() => { if (showPreview) nameInput.current?.focus(); }, [showPreview]);

  function cancelGeneration() {
    generation.current?.abort();
    generation.current = null;
    setGenerating(false);
  }

  function changeMode(value: BotDirectoryCreateMode) {
    if (value === mode) return;
    cancelGeneration();
    setUsageConfirmed(false);
    setGenerationError(undefined);
    setMode(value);
  }

  function dismiss() {
    if (mutation.isPending()) return;
    cancelGeneration();
    close();
  }

  async function preparePreview(event: FormEvent) {
    event.preventDefault();
    if (mode === 'blank') {
      setPreview({ source: { source: 'blank' }, config: blank });
      return;
    }
    if (mode === 'template') {
      if (!template) return;
      const { id: selectedId, revision, name, summary, systemPrompt, outputFormat } = template;
      setPreview({
        source: { source: 'template', templateId: selectedId, templateRevision: revision },
        config: { name, responsibility: summary, systemPrompt, outputFormat },
      });
      return;
    }
    if (!drafting || generation.current || description.trim().length < 4 ||
        (drafting.billing.kind === 'metered' && !usageConfirmed)) return;
    const controller = new AbortController();
    generation.current = controller;
    setGenerating(true);
    setGenerationError(undefined);
    setUsageConfirmed(false);
    try {
      const result = await drafting.onGenerate({
        projectId, description: description.trim(), operationId: newOperationId(), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.ok) setPreview({ source: { source: 'description', draft: result.value }, config: result.value.config });
      else setGenerationError(failureText(result.code, '生成配置草稿'));
    } catch {
      if (!controller.signal.aborted) setGenerationError(failureText('failed', '生成配置草稿'));
    } finally {
      if (generation.current === controller) {
        generation.current = null;
        setGenerating(false);
      }
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!preview) return;
    const config = {
      name: preview.config.name.trim(),
      responsibility: preview.config.responsibility.trim(),
      systemPrompt: preview.config.systemPrompt.trim(),
      outputFormat: preview.config.outputFormat.trim(),
    };
    const { source } = preview;
    if (!config.name || !config.outputFormat ||
      (source.source === 'blank' ? !config.responsibility : !config.systemPrompt) ||
      nameExists(bots, config.name)) return;
    const { name, systemPrompt, outputFormat } = config;
    const editable = { name, systemPrompt, outputFormat };
    const payload = { projectId, ...(
      source.source === 'description' ? { source: source.source, draftId: source.draft.id, config: editable } :
      source.source === 'template' ? { ...source, config: editable } :
      { ...source, config }
    ) } satisfies Omit<BotDirectorySaveInput, 'operationId'>;
    void mutation.submit(payload, '保存草稿', (operationId) => onSave({ ...payload, operationId }),
      (bot) => !bots.some((existing) => existing.botId === bot.botId) && matchesReadback(bot, projectId, name), saved);
  }

  function fields(config: BotDirectoryConfig, edit: (value: BotDirectoryConfig) => void, includeResponsibility: boolean) {
    return (
      <fieldset className={styles.fields} disabled={mutation.pending || mutation.uncertain}>
        <label>Bot 名称
          <input ref={preview ? nameInput : undefined} required maxLength={120} value={config.name}
            onChange={(event) => edit({ ...config, name: event.currentTarget.value })} />
        </label>
        {includeResponsibility && <label>职责
          <input required maxLength={1000} value={config.responsibility}
            onChange={(event) => edit({ ...config, responsibility: event.currentTarget.value })} />
        </label>}
        <label>指令
          <textarea required={mode !== 'blank'} rows={3} maxLength={8000} value={config.systemPrompt}
            onChange={(event) => edit({ ...config, systemPrompt: event.currentTarget.value })} />
        </label>
        <label>输出格式
          <input required maxLength={400} value={config.outputFormat}
            onChange={(event) => edit({ ...config, outputFormat: event.currentTarget.value })} />
        </label>
      </fieldset>
    );
  }

  const duplicate = preview && nameExists(bots, preview.config.name);
  const draft = preview?.source.source === 'description' ? preview.source.draft : undefined;

  return (
    <Dialog title={preview ? '预览配置草稿' : '新建 Bot'} close={dismiss} busy={mutation.pending}>
      {preview ? (
        <form onSubmit={save}>
          {preview.source.source === 'blank' && <span className={styles.badge}>本机预览 · 原型</span>}
          <p className={styles.note}>保存为配置草稿。需要显式授权后才能启用。</p>
          {preview.config.responsibility && preview.source.source !== 'blank' &&
            <p className={styles.note}>{preview.config.responsibility}</p>}
          {fields(preview.config, (config) => {
            mutation.clearError();
            setPreview({ source: preview.source, config });
          }, preview.source.source === 'blank')}
          {draft?.outputExample && <p className={styles.note}>输出示例 · {draft.outputExample}</p>}
          {draft?.notice && <p className={styles.note}>{draft.notice}</p>}
          {draft?.estimatedCostLabel && <p className={styles.note}>{draft.estimatedCostLabel}</p>}
          {duplicate && <p role="alert" className={styles.error}>{failureText('duplicate_name', '保存')}</p>}
          {mutation.error && <p role="alert" className={styles.error}>{mutation.error}</p>}
          <div className={styles.dialogFooter}>
            <button className={styles.textButton} type="button" disabled={mutation.pending || mutation.uncertain} onClick={() => {
              if (preview.source.source === 'blank') setBlank(preview.config);
              setPreview(undefined);
              mutation.clearError();
            }}>{preview.source.source === 'template' ? '返回模板选择' : preview.source.source === 'description' ?
              '返回修改需求' : '返回修改'}</button>
            <div className={styles.footerButtons}>
              <button className={styles.secondary} type="button" disabled={mutation.pending} onClick={dismiss}>取消</button>
              <button className={styles.primary} type="submit" disabled={mutation.pending || mutation.uncertain || duplicate}>
                {mutation.pending ? '正在核对保存结果…' : '保存草稿'}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <>
          <Tabs id={id} label="创建方式" value={mode} tabs={modes} change={changeMode} />
          <form role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${mode}`} onSubmit={preparePreview}>
            {mode === 'description' && (
              <div className={styles.fields}>
                <label>想让这个 Bot 帮你做什么？
                  <textarea className={styles.description} maxLength={4000} value={description}
                    onChange={(event) => {
                      setDescription(event.currentTarget.value);
                      setUsageConfirmed(false);
                      setGenerationError(undefined);
                    }} disabled={generating} required />
                </label>
                <p className={styles.note}>先生成可编辑的配置草稿。项目资料和工具权限需要你另外选择。</p>
                {!drafting && <p className={styles.note}>部分接入 · 配置生成暂不可用，可从模板或空白创建。</p>}
                {drafting?.billing.kind === 'metered' &&
                  <label className={styles.confirm}><input type="checkbox" checked={usageConfirmed}
                    onChange={(event) => setUsageConfirmed(event.currentTarget.checked)} disabled={generating} />
                    {drafting.billing.notice} 配置生成与工作执行分别计量。</label>}
                {generationError && <p role="alert" className={styles.error}>{generationError}</p>}
              </div>
            )}
            {mode === 'template' && (
              <div className={styles.fields}>
                {templates.state !== 'ready' ? <CollectionState collection={templates} retry={retryTemplates} /> :
                  templates.items.length === 0 ? <p className={styles.note}>暂无可用模板。</p> : (
                    <>
                      <label>选择模板
                        <select value={templateId ?? ''} onChange={(event) => setTemplateId(event.currentTarget.value)}>
                          <option value="">请选择</option>
                          {templates.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                        </select>
                      </label>
                      {template && <p className={styles.note}>{template.summary}</p>}
                    </>
                  )}
                <p className={styles.note}>每次创建独立配置，访问许可和工具权限需要另行授权。</p>
              </div>
            )}
            {mode === 'blank' && (
              <>
                {fields(blank, setBlank, true)}
                <p className={styles.note}>先填写名称、职责和输出格式，再预览草稿。</p>
              </>
            )}
            <div className={styles.dialogFooter}>
              {mode === 'description' && drafting && <span className={styles.drafting}>
                <Sparkles size={16} aria-hidden /> {drafting.label}
              </span>}
              <div className={styles.footerButtons}>
                <button className={styles.secondary} type="button" onClick={dismiss}>取消</button>
                <button className={styles.primary} type="submit" disabled={mode === 'template' ? !template :
                  mode === 'description' ? !drafting || generating || description.trim().length < 4 ||
                    (drafting.billing.kind === 'metered' && !usageConfirmed) :
                    !blank.name.trim() || !blank.responsibility.trim() || !blank.outputFormat.trim()}>
                  {mode === 'description' ? (generating ? '正在生成…' : '生成配置草稿') : '预览配置'}
                </button>
              </div>
            </div>
          </form>
        </>
      )}
    </Dialog>
  );
}

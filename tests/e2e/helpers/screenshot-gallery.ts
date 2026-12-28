import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCREENSHOT_PLATFORMS = [
  'mac-web',
  'ios-web',
  'mac-tauri',
  'ios-sim',
] as const;

export type ScreenshotPlatform = (typeof SCREENSHOT_PLATFORMS)[number];

export interface ScreenshotViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

export interface ScreenshotAssertion {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface ScreenshotRecord {
  id: string;
  platform: ScreenshotPlatform;
  usIds: string[];
  title: string;
  pageState: string;
  viewport: ScreenshotViewport;
  relativeImagePath: string;
  passed: boolean;
  assertions?: ScreenshotAssertion[];
  capturedAt: string;
  route?: string;
  notes?: string;
}

export interface PlatformSummary {
  total: number;
  passed: number;
  failed: number;
}

export interface ScreenshotManifest {
  schemaVersion: '1.0.0';
  updatedAt: string;
  totalRecords: number;
  summaryByPlatform: Record<ScreenshotPlatform, PlatformSummary>;
  coveredUsIds: string[];
  records: ScreenshotRecord[];
}

const HELPERS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SCREENSHOTS_DIR = path.resolve(
  HELPERS_DIR,
  '../screenshots',
);

const PLATFORM_LABELS: Record<ScreenshotPlatform, string> = {
  'mac-web': 'Mac Desktop Web (Playwright)',
  'ios-web': 'iOS Mobile Web (Playwright WebKit)',
  'mac-tauri': 'Mac Native App (Tauri 2)',
  'ios-sim': 'iOS Native App (Simulator / Expo)',
};

const PLATFORM_ORDER: Record<ScreenshotPlatform, number> = {
  'mac-web': 0,
  'ios-web': 1,
  'mac-tauri': 2,
  'ios-sim': 3,
};

function isScreenshotPlatform(value: string): value is ScreenshotPlatform {
  return (SCREENSHOT_PLATFORMS as readonly string[]).includes(value);
}

export function normalizeRelativeImagePath(
  imagePath: string,
  screenshotsDir: string = DEFAULT_SCREENSHOTS_DIR,
): string {
  const trimmed = imagePath.trim();
  if (trimmed.length === 0) {
    throw new Error('relativeImagePath must not be empty');
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.relative(screenshotsDir, trimmed)
    : trimmed;

  const posixNormalized = path.posix
    .normalize(candidate.replace(/\\/g, '/'))
    .replace(/^\.\//, '');

  if (
    posixNormalized.length === 0 ||
    posixNormalized === '.' ||
    posixNormalized.startsWith('../') ||
    posixNormalized === '..' ||
    path.posix.isAbsolute(posixNormalized)
  ) {
    throw new Error(
      `Screenshot path must stay inside screenshotsDir: ${imagePath}`,
    );
  }

  return posixNormalized;
}

function normalizeRecord(
  record: ScreenshotRecord,
  screenshotsDir: string,
): ScreenshotRecord {
  if (!isScreenshotPlatform(record.platform)) {
    throw new Error(`Unsupported screenshot platform: ${String(record.platform)}`);
  }

  const relativeImagePath = normalizeRelativeImagePath(
    record.relativeImagePath,
    screenshotsDir,
  );
  const usIds = Array.from(
    new Set(
      record.usIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ).sort();

  const normalizedId =
    record.id.trim().length > 0
      ? record.id.trim()
      : `${record.platform}:${relativeImagePath}`;

  const viewport: ScreenshotViewport = {
    width: Math.max(1, Math.round(record.viewport.width)),
    height: Math.max(1, Math.round(record.viewport.height)),
    ...(record.viewport.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: record.viewport.deviceScaleFactor }
      : {}),
  };

  return {
    id: normalizedId,
    platform: record.platform,
    usIds,
    title: record.title.trim() || normalizedId,
    pageState: record.pageState.trim() || 'default',
    viewport,
    relativeImagePath,
    passed: Boolean(record.passed),
    ...(record.assertions ? { assertions: record.assertions } : {}),
    capturedAt: record.capturedAt || new Date().toISOString(),
    ...(record.route ? { route: record.route } : {}),
    ...(record.notes ? { notes: record.notes } : {}),
  };
}

function createEmptySummary(): Record<ScreenshotPlatform, PlatformSummary> {
  return {
    'mac-web': { total: 0, passed: 0, failed: 0 },
    'ios-web': { total: 0, passed: 0, failed: 0 },
    'mac-tauri': { total: 0, passed: 0, failed: 0 },
    'ios-sim': { total: 0, passed: 0, failed: 0 },
  };
}

export function buildScreenshotManifest(
  records: readonly ScreenshotRecord[],
  updatedAt: string = new Date().toISOString(),
): ScreenshotManifest {
  const sorted = [...records].sort((a, b) => {
    const platDiff = PLATFORM_ORDER[a.platform] - PLATFORM_ORDER[b.platform];
    if (platDiff !== 0) return platDiff;
    const usA = a.usIds[0] ?? 'ZZZ';
    const usB = b.usIds[0] ?? 'ZZZ';
    const usDiff = usA.localeCompare(usB);
    if (usDiff !== 0) return usDiff;
    return a.relativeImagePath.localeCompare(b.relativeImagePath);
  });

  const summaryByPlatform = createEmptySummary();
  const coveredSet = new Set<string>();

  for (const rec of sorted) {
    const bucket = summaryByPlatform[rec.platform];
    bucket.total += 1;
    if (rec.passed) {
      bucket.passed += 1;
    } else {
      bucket.failed += 1;
    }
    for (const usId of rec.usIds) {
      coveredSet.add(usId);
    }
  }

  return {
    schemaVersion: '1.0.0',
    updatedAt,
    totalRecords: sorted.length,
    summaryByPlatform,
    coveredUsIds: Array.from(coveredSet).sort(),
    records: sorted,
  };
}

export function loadScreenshotManifest(
  screenshotsDir: string = DEFAULT_SCREENSHOTS_DIR,
): ScreenshotManifest {
  const manifestPath = path.join(screenshotsDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return buildScreenshotManifest([], new Date(0).toISOString());
  }

  const raw = JSON.parse(
    fs.readFileSync(manifestPath, 'utf8'),
  ) as Partial<ScreenshotManifest>;
  const existing = Array.isArray(raw.records) ? raw.records : [];
  const normalized = existing.map((rec) =>
    normalizeRecord(rec, screenshotsDir),
  );
  return buildScreenshotManifest(
    normalized,
    typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeHrefPath(relativePath: string): string {
  return relativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function renderRecordCard(record: ScreenshotRecord): string {
  const statusClass = record.passed ? 'pass' : 'fail';
  const statusText = record.passed ? 'PASS' : 'FAIL';
  const href = encodeHrefPath(record.relativeImagePath);
  const dprSuffix =
    record.viewport.deviceScaleFactor !== undefined
      ? ` @${record.viewport.deviceScaleFactor}x`
      : '';
  const viewportText = `${record.viewport.width}x${record.viewport.height}${dprSuffix}`;

  const usBadges =
    record.usIds.length > 0
      ? record.usIds
          .map(
            (usId) =>
              `<a class="badge us" href="#us-${escapeHtml(usId)}">${escapeHtml(usId)}</a>`,
          )
          .join(' ')
      : '<span class="badge muted">UNSCOPED</span>';

  const assertionsHtml =
    record.assertions && record.assertions.length > 0
      ? `<ul class="assertions">${record.assertions
          .map(
            (a) =>
              `<li class="${a.passed ? 'pass' : 'fail'}"><strong>${a.passed ? 'PASS' : 'FAIL'}</strong> ${escapeHtml(a.name)}${a.detail ? ` — <span>${escapeHtml(a.detail)}</span>` : ''}</li>`,
          )
          .join('')}</ul>`
      : '';

  const routeHtml = record.route
    ? `<div><span class="label">Route:</span> <code>${escapeHtml(record.route)}</code></div>`
    : '';

  const notesHtml = record.notes
    ? `<p class="notes">${escapeHtml(record.notes)}</p>`
    : '';

  return `<article class="card ${statusClass}" data-platform="${escapeHtml(record.platform)}" data-record-id="${escapeHtml(record.id)}">
  <div class="card-head">
    <span class="badge status ${statusClass}">${statusText}</span>
    <span class="badge platform">${escapeHtml(record.platform)}</span>
    <span class="viewport">${escapeHtml(viewportText)}</span>
  </div>
  <h4>${escapeHtml(record.title)}</h4>
  <div class="us-list">${usBadges}</div>
  <a class="thumb-link" href="${escapeHtml(href)}" target="_blank" rel="noopener">
    <img src="${escapeHtml(href)}" alt="${escapeHtml(record.title)} (${escapeHtml(record.platform)})" loading="lazy" />
  </a>
  <div class="meta">
    <div><span class="label">State:</span> <code>${escapeHtml(record.pageState)}</code></div>
    ${routeHtml}
    <div><span class="label">Captured:</span> <time datetime="${escapeHtml(record.capturedAt)}">${escapeHtml(record.capturedAt)}</time></div>
    <div><span class="label">File:</span> <a href="${escapeHtml(href)}">${escapeHtml(record.relativeImagePath)}</a></div>
  </div>
  ${notesHtml}
  ${assertionsHtml}
</article>`;
}

export function renderScreenshotGalleryHtml(
  manifest: ScreenshotManifest,
): string {
  const totalPassed = manifest.records.filter((r) => r.passed).length;
  const totalFailed = manifest.totalRecords - totalPassed;

  const platformSummaryCards = SCREENSHOT_PLATFORMS.map((platform) => {
    const s = manifest.summaryByPlatform[platform];
    return `<a class="summary-tile" href="#platform-${escapeHtml(platform)}">
  <div class="tile-title">${escapeHtml(platform)}</div>
  <div class="tile-sub">${escapeHtml(PLATFORM_LABELS[platform])}</div>
  <div class="tile-nums"><strong>${s.total}</strong> total · <span class="pass-text">${s.passed} pass</span> · <span class="fail-text">${s.failed} fail</span></div>
</a>`;
  }).join('\n');

  const platformSections = SCREENSHOT_PLATFORMS.map((platform) => {
    const items = manifest.records.filter((r) => r.platform === platform);
    const body =
      items.length > 0
        ? `<div class="grid">${items.map(renderRecordCard).join('\n')}</div>`
        : '<p class="empty">No screenshots captured for this platform yet.</p>';
    return `<section id="platform-${escapeHtml(platform)}" class="group-section">
  <h2>${escapeHtml(PLATFORM_LABELS[platform])} <span class="count">(${items.length})</span></h2>
  ${body}
</section>`;
  }).join('\n');

  const recordsByUs = new Map<string, ScreenshotRecord[]>();
  for (const rec of manifest.records) {
    const targets = rec.usIds.length > 0 ? rec.usIds : ['UNSCOPED'];
    for (const usId of targets) {
      const list = recordsByUs.get(usId) ?? [];
      list.push(rec);
      recordsByUs.set(usId, list);
    }
  }

  const sortedUsKeys = Array.from(recordsByUs.keys()).sort();
  const usQuickLinks = sortedUsKeys
    .map(
      (usId) =>
        `<a class="badge us" href="#us-${escapeHtml(usId)}">${escapeHtml(usId)} (${recordsByUs.get(usId)?.length ?? 0})</a>`,
    )
    .join(' ');

  const usSections = sortedUsKeys
    .map((usId) => {
      const items = recordsByUs.get(usId) ?? [];
      return `<section id="us-${escapeHtml(usId)}" class="group-section us-group">
  <h3>${escapeHtml(usId)} <span class="count">(${items.length})</span></h3>
  <div class="grid">${items.map(renderRecordCard).join('\n')}</div>
</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpcOrbit Harness — UI &amp; UX Verification Screenshot Gallery</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f8;
      --surface: #ffffff;
      --border: #dfe3e8;
      --ink: #161b22;
      --muted: #5c6672;
      --pass: #166534;
      --pass-bg: #dcfce7;
      --fail: #991b1b;
      --fail-bg: #fee2e2;
      --accent: #1d4ed8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      background: var(--bg);
      color: var(--ink);
      line-height: 1.45;
    }
    header {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 24px;
    }
    h1 { margin: 0 0 8px; font-size: 22px; }
    .subtitle { margin: 0 0 16px; color: var(--muted); font-size: 13px; }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .summary-tile {
      display: block;
      text-decoration: none;
      color: inherit;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
    }
    .tile-title { font-weight: 600; font-size: 14px; }
    .tile-sub { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .tile-nums { font-size: 12px; }
    .pass-text { color: var(--pass); }
    .fail-text { color: var(--fail); }
    .us-index { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
    .group-section { margin: 28px 0; }
    .group-section h2 { font-size: 18px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
    .group-section h3 { font-size: 16px; margin: 16px 0 10px; }
    .count { color: var(--muted); font-weight: 400; font-size: 14px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 16px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card.fail { border-color: #fca5a5; }
    .card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .card h4 { margin: 0; font-size: 15px; }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      text-decoration: none;
    }
    .badge.status.pass { background: var(--pass-bg); color: var(--pass); }
    .badge.status.fail { background: var(--fail-bg); color: var(--fail); }
    .badge.platform { background: #e5e7eb; color: #1f2937; }
    .badge.us { background: #dbeafe; color: var(--accent); }
    .badge.muted { background: #f3f4f6; color: var(--muted); }
    .viewport { margin-left: auto; font-size: 12px; color: var(--muted); font-family: ui-monospace, monospace; }
    .us-list { display: flex; flex-wrap: wrap; gap: 4px; }
    .thumb-link { display: block; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: #111827; }
    .thumb-link img { display: block; width: 100%; height: auto; max-height: 260px; object-fit: contain; }
    .meta { font-size: 12px; color: var(--muted); display: flex; flex-direction: column; gap: 3px; }
    .meta .label { font-weight: 600; color: var(--ink); }
    .meta code { font-family: ui-monospace, monospace; background: var(--bg); padding: 1px 4px; border-radius: 4px; }
    .notes { margin: 0; font-size: 12px; color: var(--ink); }
    .assertions { margin: 0; padding-left: 18px; font-size: 12px; }
    .assertions li.pass strong { color: var(--pass); }
    .assertions li.fail strong { color: var(--fail); }
    .empty { color: var(--muted); font-size: 13px; }
  </style>
</head>
<body>
  <header>
    <h1>OpcOrbit Harness — UI &amp; UX Screenshot Gallery</h1>
    <p class="subtitle">
      Total: <strong>${manifest.totalRecords}</strong> screenshots
      (<span class="pass-text">${totalPassed} pass</span> · <span class="fail-text">${totalFailed} fail</span>)
      · Covered US: <strong>${manifest.coveredUsIds.length}</strong>
      · Updated: <time datetime="${escapeHtml(manifest.updatedAt)}">${escapeHtml(manifest.updatedAt)}</time>
    </p>
    <div class="summary-grid">${platformSummaryCards}</div>
    <div><strong>Covered User Stories:</strong></div>
    <div class="us-index">${usQuickLinks || '<span class="empty">None yet</span>'}</div>
  </header>

  <main>
    <section id="by-platform">
      <h1>Grouped by Platform</h1>
      ${platformSections}
    </section>

    <section id="by-us">
      <h1>Grouped by User Story (US)</h1>
      ${usSections || '<p class="empty">No user story screenshots recorded yet.</p>'}
    </section>
  </main>
</body>
</html>
`;
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function writeScreenshotGallery(
  manifest: ScreenshotManifest,
  screenshotsDir: string = DEFAULT_SCREENSHOTS_DIR,
): { manifestPath: string; galleryPath: string } {
  const manifestPath = path.join(screenshotsDir, 'manifest.json');
  const galleryPath = path.join(screenshotsDir, 'gallery.html');

  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileAtomic(galleryPath, renderScreenshotGalleryHtml(manifest));

  return { manifestPath, galleryPath };
}

export function mergeScreenshotRecords(
  incoming: readonly ScreenshotRecord[],
  screenshotsDir: string = DEFAULT_SCREENSHOTS_DIR,
  updatedAt: string = new Date().toISOString(),
): ScreenshotManifest {
  const existing = loadScreenshotManifest(screenshotsDir);
  const byId = new Map<string, ScreenshotRecord>();

  for (const rec of existing.records) {
    byId.set(rec.id, rec);
  }
  for (const rawRec of incoming) {
    const rec = normalizeRecord(rawRec, screenshotsDir);
    byId.set(rec.id, rec);
  }

  const merged = buildScreenshotManifest(Array.from(byId.values()), updatedAt);
  writeScreenshotGallery(merged, screenshotsDir);
  return merged;
}

export function recordScreenshot(
  record: ScreenshotRecord,
  screenshotsDir: string = DEFAULT_SCREENSHOTS_DIR,
  updatedAt: string = new Date().toISOString(),
): ScreenshotManifest {
  return mergeScreenshotRecords([record], screenshotsDir, updatedAt);
}

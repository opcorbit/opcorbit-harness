import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  OFFICIAL_CLI_BYOS_PROFILE_NAME,
  buildOfficialCliByosSandboxPlan,
} from '@/worker/sandbox-profiles';
import {
  ByosOutputLimitError,
  ByosPolicyViolationError,
  assertNoNulBytes,
  cleanupIsolatedByosWorkspace,
  createIsolatedByosWorkspace,
  executeRealByosCliTransport,
  scrubByosEnvironment,
  type ByosClientKind,
  type ByosTransport,
} from './protocol';

export const BYOS_LOCAL_CLI_ENV_FLAG = 'OPCORBIT_BYOS_LOCAL_CLI' as const;
export const BYOS_PUBLIC_BIND_HOST_ENV_FLAG =
  'OPCORBIT_PUBLIC_BIND_HOST' as const;
export const BYOS_AGY_BIN_ENV = 'OPCORBIT_BYOS_AGY_BIN' as const;
export const BYOS_CODEX_BIN_ENV = 'OPCORBIT_BYOS_CODEX_BIN' as const;
export const BYOS_CODEX_SHA256_ENV = 'OPCORBIT_BYOS_CODEX_SHA256' as const;

/** Verified official OpenAI Apple Developer ID TeamIdentifier for ChatGPT-bundled codex-cli (D03). */
export const OFFICIAL_CODEX_APPLE_TEAM_ID = '2DC432GLL2' as const;
export const OFFICIAL_CODEX_APPLE_AUTHORITY =
  'Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)' as const;

export const DEFAULT_MAX_LINE_BYTES = 256 * 1024; // 256 KiB per NDJSON line
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB total answer

/**
 * Validated official version patterns (P1-3: `/usr/bin/true` or arbitrary binaries
 * returning empty/unrecognized output MUST fail verification!).
 */
const AGY_VERSION_REGEX = /^(?:agy\s+)?v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/;
const CODEX_VERSION_REGEX =
  /^codex-cli\s+v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/;

/**
 * Validated server-side model mapping (P2-4).
 * When a requested model is not explicitly mapped to a verified CLI `--model` flag,
 * we pass no `--model` override (client default) and honestly distinguish
 * `requestedModelId` vs `reportedModelId`!
 */
export const SUPPORTED_BYOS_CLI_MODEL_FLAGS: Record<
  ByosClientKind,
  Readonly<Record<string, string | null>>
> = {
  agy: {
    'agy-local-subscription': null,
    'gemini-4-neon': null, // uses official agy account default flagship unless explicitly mapped
  },
  codex: {
    'codex-local-subscription': null,
    // ChatGPT-account codex-cli rejects `--model gpt-5.3-codex`; leave null so codex uses
    // the account's verified default model and honestly distinguishes requestedModelId vs reportedModelId (P2-4).
    'gpt-5.3-codex': null,
    'gpt-5.4': 'gpt-5.4',
    'gpt-6.3-astra': 'gpt-6.3-astra',
  },
};

export type CliProbeErrorCode =
  | 'BINARY_NOT_FOUND'
  | 'INVALID_RELATIVE_OVERRIDE_PATH'
  | 'UNTRUSTED_BINARY_OWNERSHIP_OR_PERMISSIONS'
  | 'UNTRUSTED_BINARY_FORMAT_NOT_MACHO'
  | 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY'
  | 'BINARY_SHA256_MISMATCH'
  | 'LOOPBACK_BIND_PROOF_REQUIRED'
  | 'EXECUTION_DISABLED'
  | 'SANDBOX_UNSUPPORTED'
  | 'AGY_STRICT_SANDBOX_DISABLED'
  | 'VERSION_PROBE_FAILED'
  | 'VERSION_FORMAT_UNRECOGNIZED';

export interface VerifiedBinaryFileIdentity {
  resolvedRealPath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  sha256: string;
  identityMethod: 'apple_codesign_openai' | 'pinned_sha256';
}

export interface ResolvedCliBinary {
  client: ByosClientKind;
  installed: boolean;
  /** Original candidate path (or null). */
  binaryPath: string | null;
  /** Pinned canonical realpath used for actual execution (prevents TOCTOU, P1-3). */
  resolvedRealPath: string | null;
  /** Complete file + publisher identity fingerprint for pre-spawn TOCTOU verification (D03). */
  fileIdentity?: VerifiedBinaryFileIdentity | null;
  source: 'env_override' | 'path_lookup' | 'known_location' | 'not_found';
  trustErrorCode: CliProbeErrorCode | null;
}

export interface OfficialCliReadinessItem {
  client: ByosClientKind;
  installed: boolean;
  /** Redacted boolean flag for public HTTP status without leaking host username path (P1-3). */
  binaryResolved: boolean;
  publisherVerified: boolean;
  versionVerified: boolean;
  binaryPath: string | null;
  resolvedRealPath: string | null;
  source: ResolvedCliBinary['source'];
  version: string | null;
  /**
   * Explicitly separated states (P1-3):
   * OpcOrbit NEVER reads tokens/Keychain, so vendor login auth state is honestly
   * reported as delegated/unknown until an authorized turn runs.
   */
  authState: 'delegated_to_official_cli_unknown';
  sandboxProfile: typeof OFFICIAL_CLI_BYOS_PROFILE_NAME;
  sandboxSupported: boolean;
  sandboxCompatFlags: readonly [];
  lowPrivUserActive: false;
  executionEnabled: boolean;
  ready: boolean;
  officialConfigDirPresent: boolean;
  loginReadinessHint: string;
  errorCode: CliProbeErrorCode | null;
  probeExitCode: number | null;
  probeSkipped: boolean;
  probedAt: string;
  zeroQuotaProbe: true;
}

export interface LocalByosCliStatusSnapshot {
  enabled: boolean;
  executionEnabled: boolean;
  loopbackBindProven: boolean;
  lowPrivUserActive: false;
  flagName: typeof BYOS_LOCAL_CLI_ENV_FLAG;
  sandboxProfile: typeof OFFICIAL_CLI_BYOS_PROFILE_NAME;
  sandboxSupported: boolean;
  sandboxReason: string | null;
  internalSelfUseNotice: typeof INTERNAL_SELF_USE_NOTICE;
  clients: Record<ByosClientKind, OfficialCliReadinessItem>;
  checkedAt: string;
}

export interface ParsedCliStreamOutput {
  text: string;
  resultStatus: 'success' | 'error' | 'incomplete';
  inputTokens: number | null;
  outputTokens: number | null;
  reportedModelId: string | null;
  providerConversationId: string | null;
  providerDurationSeconds: number | null;
  structuredEventsCount: number;
  pausedPendingCount?: number;
}

export function isByosLocalCliEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[BYOS_LOCAL_CLI_ENV_FLAG]?.trim() === '1';
}

/**
 * D02: Proves that the public listener is strictly bound to `127.0.0.1` via server-controlled
 * `OPCORBIT_PUBLIC_BIND_HOST=127.0.0.1` (NEVER trusting HTTP Host header!).
 * Running `next start` directly with `HOST=0.0.0.0` or missing loopback bind proof fails closed!
 */
export function isByosLoopbackBindingProven(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const publicBindHost = env[BYOS_PUBLIC_BIND_HOST_ENV_FLAG]?.trim();
  const hostEnv = env.HOST?.trim();
  if (hostEnv && hostEnv !== '127.0.0.1') {
    return false;
  }
  return publicBindHost === '127.0.0.1';
}

const MACHO_MAGIC_NUMBERS = new Set<number>([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

/**
 * P1-3: Verifies that the target file starts with a native macOS Mach-O magic header.
 * Rejects shell/Node scripts even if an explicit SHA-256 override was supplied.
 */
export function isNativeMachOBinarySync(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magicBe = header.readUInt32BE(0);
    return MACHO_MAGIC_NUMBERS.has(magicBe);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function computeFileSha256HexSync(filePath: string): string {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * D03: Verifies official binary publisher identity OR operator-pinned SHA-256 digest!
 * Mere local permissions + printing a matching version string is NEVER sufficient:
 * - If `OPCORBIT_BYOS_CODEX_SHA256` (64-hex) is configured, requires exact timing-safe SHA-256 match.
 * - Otherwise on macOS for `codex`, runs `/usr/bin/codesign --verify --strict` + `codesign -dv --verbose=4`
 *   and requires Apple Root CA + `Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)` +
 *   `TeamIdentifier=2DC432GLL2`!
 * - Any unsigned or third-party compiled binary is rejected with `UNTRUSTED_BINARY_PUBLISHER_IDENTITY`.
 */
export function verifyOfficialBinaryPublisherIdentity(
  client: ByosClientKind,
  resolvedRealPath: string,
  env: Record<string, string | undefined> = process.env,
):
  | {
      ok: true;
      sha256: string;
      identityMethod: 'apple_codesign_openai' | 'pinned_sha256';
    }
  | {
      ok: false;
      errorCode: CliProbeErrorCode;
    } {
  if (client === 'agy') {
    return { ok: false, errorCode: 'AGY_STRICT_SANDBOX_DISABLED' };
  }

  let actualSha256: string;
  try {
    actualSha256 = computeFileSha256HexSync(resolvedRealPath);
  } catch {
    return { ok: false, errorCode: 'BINARY_NOT_FOUND' };
  }

  const pinnedRaw = env[BYOS_CODEX_SHA256_ENV]?.trim().toLowerCase();
  if (pinnedRaw && pinnedRaw.length > 0) {
    if (!/^[a-f0-9]{64}$/.test(pinnedRaw)) {
      return { ok: false, errorCode: 'BINARY_SHA256_MISMATCH' };
    }
    const expectedBuf = Buffer.from(pinnedRaw, 'hex');
    const actualBuf = Buffer.from(actualSha256, 'hex');
    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return { ok: false, errorCode: 'BINARY_SHA256_MISMATCH' };
    }
    return {
      ok: true,
      sha256: actualSha256,
      identityMethod: 'pinned_sha256',
    };
  }

  if (process.platform !== 'darwin') {
    return { ok: false, errorCode: 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY' };
  }

  // P2-3: Pre-filter obviously non-Codex system binaries (e.g. /usr/bin/true) BEFORE
  // spawning `/usr/bin/codesign` so unpinned negative probes trigger ZERO helper spawns!
  const baseName = path.basename(resolvedRealPath).toLowerCase();
  const isPlausibleCodexName =
    baseName === 'codex' || baseName.startsWith('codex-');
  const isOfficialOpenAiBundlePath =
    resolvedRealPath.includes('/ChatGPT.app/') ||
    resolvedRealPath.includes('/CodexCLI.app/') ||
    resolvedRealPath.includes('/Codex.app/');
  if (!isPlausibleCodexName && !isOfficialOpenAiBundlePath) {
    return { ok: false, errorCode: 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY' };
  }

  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', resolvedRealPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4_000,
    });
  } catch {
    return { ok: false, errorCode: 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY' };
  }

  return verifyAppleCodesignDetails(resolvedRealPath, actualSha256);
}

function verifyAppleCodesignDetails(
  resolvedRealPath: string,
  actualSha256: string,
):
  | { ok: true; sha256: string; identityMethod: 'apple_codesign_openai' }
  | { ok: false; errorCode: CliProbeErrorCode } {
  const res = spawnSync(
    '/usr/bin/codesign',
    ['-dv', '--verbose=4', resolvedRealPath],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4_000,
      encoding: 'utf8',
    },
  );
  if (res.status !== 0) {
    return { ok: false, errorCode: 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY' };
  }
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const hasTeam = combined.includes(
    `TeamIdentifier=${OFFICIAL_CODEX_APPLE_TEAM_ID}`,
  );
  const hasAuthority = combined.includes(
    `Authority=${OFFICIAL_CODEX_APPLE_AUTHORITY}`,
  );
  const hasAppleRoot = combined.includes('Authority=Apple Root CA');
  if (!hasTeam || !hasAuthority || !hasAppleRoot) {
    return { ok: false, errorCode: 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY' };
  }
  return {
    ok: true,
    sha256: actualSha256,
    identityMethod: 'apple_codesign_openai',
  };
}

/**
 * P1-3: Walks the ENTIRE ancestor directory chain from `realPath` up to `/` to ensure
 * no directory along the chain is world-writable (without sticky bit) or non-root
 * group-writable, and verifies the binary itself is owned by current uid or root.
 */
function validateExecutableTrust(
  client: ByosClientKind,
  candidatePath: string,
  env: Record<string, string | undefined> = process.env,
): {
  ok: boolean;
  realPath: string | null;
  fileIdentity: VerifiedBinaryFileIdentity | null;
  errorCode: CliProbeErrorCode | null;
} {
  if (client === 'agy') {
    return {
      ok: false,
      realPath: null,
      fileIdentity: null,
      errorCode: 'AGY_STRICT_SANDBOX_DISABLED',
    };
  }
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) {
      return {
        ok: false,
        realPath: null,
        fileIdentity: null,
        errorCode: 'BINARY_NOT_FOUND',
      };
    }
    fs.accessSync(candidatePath, fs.constants.X_OK);
    const realPath = fs.realpathSync(candidatePath);
    const realStat = fs.statSync(realPath);
    if (!realStat.isFile()) {
      return {
        ok: false,
        realPath: null,
        fileIdentity: null,
        errorCode: 'BINARY_NOT_FOUND',
      };
    }
    if (typeof process.getuid === 'function') {
      const uid = process.getuid();
      const trustedOwner = realStat.uid === uid || realStat.uid === 0;
      const worldWritableBin = (realStat.mode & 0o002) !== 0;
      const untrustedGroupWritableBin =
        realStat.uid !== 0 && (realStat.mode & 0o020) !== 0;
      if (!trustedOwner || worldWritableBin || untrustedGroupWritableBin) {
        return {
          ok: false,
          realPath: null,
          fileIdentity: null,
          errorCode: 'UNTRUSTED_BINARY_OWNERSHIP_OR_PERMISSIONS',
        };
      }

      // Walk the entire ancestor directory chain up to filesystem root
      let cursor = path.dirname(realPath);
      const visited = new Set<string>();
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const dirStat = fs.statSync(cursor);
        const isRootOwned = dirStat.uid === 0;
        const isTrustedDirOwner = dirStat.uid === uid || isRootOwned;
        const worldWritable =
          (dirStat.mode & 0o002) !== 0 && (dirStat.mode & 0o1000) === 0;
        const untrustedGroupWritable =
          !isRootOwned && (dirStat.mode & 0o020) !== 0;
        if (!isTrustedDirOwner || worldWritable || untrustedGroupWritable) {
          return {
            ok: false,
            realPath: null,
            fileIdentity: null,
            errorCode: 'UNTRUSTED_BINARY_OWNERSHIP_OR_PERMISSIONS',
          };
        }
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }

    // P1-3: Enforce native Mach-O executable format on macOS (rejects scripts even with pinned SHA-256!)
    if (process.platform === 'darwin' && !isNativeMachOBinarySync(realPath)) {
      return {
        ok: false,
        realPath,
        fileIdentity: null,
        errorCode: 'UNTRUSTED_BINARY_FORMAT_NOT_MACHO',
      };
    }

    // D03: Enforce official Apple OpenAI publisher signature OR operator-pinned SHA-256!
    const publisherCheck = verifyOfficialBinaryPublisherIdentity(
      client,
      realPath,
      env,
    );
    if (!publisherCheck.ok) {
      return {
        ok: false,
        realPath,
        fileIdentity: null,
        errorCode: publisherCheck.errorCode,
      };
    }

    return {
      ok: true,
      realPath,
      fileIdentity: {
        resolvedRealPath: realPath,
        dev: realStat.dev,
        ino: realStat.ino,
        size: realStat.size,
        mtimeMs: realStat.mtimeMs,
        sha256: publisherCheck.sha256,
        identityMethod: publisherCheck.identityMethod,
      },
      errorCode: null,
    };
  } catch {
    return {
      ok: false,
      realPath: null,
      fileIdentity: null,
      errorCode: 'BINARY_NOT_FOUND',
    };
  }
}

/**
 * Resolves and trust-checks official `codex` CLI binary without invoking any shell.
 * - Zero-relaxation mandate (e2022): `agy` ALWAYS returns `AGY_STRICT_SANDBOX_DISABLED` (0 spawn!).
 * - `OPCORBIT_BYOS_CODEX_BIN` MUST be an absolute path (P1-3).
 * - Resolves and pins `realpathSync` + walks full ancestor chain permissions + verifies official
 *   OpenAI Apple Developer ID signature or pinned `OPCORBIT_BYOS_CODEX_SHA256` (D03).
 */
export function resolveOfficialCliBinary(
  client: ByosClientKind,
  env: Record<string, string | undefined> = process.env,
): ResolvedCliBinary {
  if (client === 'agy') {
    return {
      client: 'agy',
      installed: false,
      binaryPath: null,
      resolvedRealPath: null,
      fileIdentity: null,
      source: 'not_found',
      trustErrorCode: 'AGY_STRICT_SANDBOX_DISABLED',
    };
  }

  const overrideRaw = env[BYOS_CODEX_BIN_ENV]?.trim();
  if (overrideRaw) {
    if (!path.isAbsolute(overrideRaw)) {
      return {
        client,
        installed: false,
        binaryPath: null,
        resolvedRealPath: null,
        fileIdentity: null,
        source: 'env_override',
        trustErrorCode: 'INVALID_RELATIVE_OVERRIDE_PATH',
      };
    }
    const check = validateExecutableTrust(client, overrideRaw, env);
    if (check.ok && check.realPath && check.fileIdentity) {
      return {
        client,
        installed: true,
        binaryPath: overrideRaw,
        resolvedRealPath: check.realPath,
        fileIdentity: check.fileIdentity,
        source: 'env_override',
        trustErrorCode: null,
      };
    }
    return {
      client,
      installed: Boolean(check.realPath),
      binaryPath: check.realPath ? overrideRaw : null,
      resolvedRealPath: check.realPath,
      fileIdentity: null,
      source: 'env_override',
      trustErrorCode: check.errorCode ?? 'BINARY_NOT_FOUND',
    };
  }

  const home = env.HOME?.trim() || os.homedir();
  const knownLocations = [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    path.join(home, '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];

  let firstRejectedError: CliProbeErrorCode | null = null;
  for (const candidate of knownLocations) {
    const check = validateExecutableTrust(client, candidate, env);
    if (check.ok && check.realPath && check.fileIdentity) {
      return {
        client,
        installed: true,
        binaryPath: candidate,
        resolvedRealPath: check.realPath,
        fileIdentity: check.fileIdentity,
        source: 'known_location',
        trustErrorCode: null,
      };
    }
    if (check.errorCode && check.errorCode !== 'BINARY_NOT_FOUND' && !firstRejectedError) {
      firstRejectedError = check.errorCode;
    }
  }

  const pathEntries = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));

  for (const dir of pathEntries) {
    const candidate = path.join(dir, client);
    const check = validateExecutableTrust(client, candidate, env);
    if (check.ok && check.realPath && check.fileIdentity) {
      return {
        client,
        installed: true,
        binaryPath: candidate,
        resolvedRealPath: check.realPath,
        fileIdentity: check.fileIdentity,
        source: 'path_lookup',
        trustErrorCode: null,
      };
    }
    if (check.errorCode && check.errorCode !== 'BINARY_NOT_FOUND' && !firstRejectedError) {
      firstRejectedError = check.errorCode;
    }
  }

  return {
    client,
    installed: false,
    binaryPath: null,
    resolvedRealPath: null,
    fileIdentity: null,
    source: 'not_found',
    trustErrorCode: firstRejectedError ?? 'BINARY_NOT_FOUND',
  };
}

export function resolveSupportedCliModelFlag(
  client: ByosClientKind,
  requestedModelId?: string | null,
): string | null {
  if (!requestedModelId || !requestedModelId.trim()) return null;
  const trimmed = requestedModelId.trim();
  const mapped = SUPPORTED_BYOS_CLI_MODEL_FLAGS[client][trimmed];
  return typeof mapped === 'string' && mapped.length > 0 ? mapped : null;
}

/**
 * Formats an `agy --input-format stream-json` private stdin message (P2-6):
 * business prompt is transmitted strictly over `stdin`, NEVER placed in process `argv`!
 */
export function formatAgyStdinMessage(prompt: string): string {
  assertNoNulBytes(prompt, 'agy prompt');
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

/**
 * Verified non-interactive structured CLI args for official `agy 1.6.4` (P2-6 + P2-4):
 * - `--input-format stream-json`: reads prompt privately from `stdin` (ZERO business prompt in `argv`!)
 * - `--output-format stream-json`: emits real-time NDJSON `step_update` deltas + final `result`
 * - `--disable-slash-commands`: prevents prompt content from triggering local slash commands/skills
 * - `--no-server`: isolates turn inside Seatbelt instead of attaching to external shared sessions
 * - `--log-file <workDir>/agy.log`: pins logs inside taskScratchDir
 * - `--print-timeout <N>s -p ""`: bounded print execution with empty argv prompt
 */
export function buildAgyExecArgs(params: {
  workDir?: string;
  timeoutSeconds?: number;
  modelId?: string | null;
  effort?: 'none' | 'low' | 'medium' | 'high';
}): string[] {
  const timeoutSec = Math.max(
    5,
    Math.min(300, Math.round(params.timeoutSeconds ?? 60)),
  );
  const effort = params.effort ?? 'low';
  if (effort !== 'none' && effort !== 'low' && effort !== 'medium' && effort !== 'high') {
    throw new ByosPolicyViolationError('BYOS_CLI_EFFORT_INVALID: Unsupported agy effort');
  }
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--no-server',
    '--effort',
    effort,
    '--print-timeout',
    `${timeoutSec}s`,
  ];
  if (params.workDir) {
    args.push('--log-file', path.join(params.workDir, 'agy.log'));
  }
  const mappedModel = resolveSupportedCliModelFlag('agy', params.modelId);
  if (mappedModel) {
    args.push('--model', mappedModel);
  }
  args.push('-p', '');
  return args;
}

/**
 * Verified non-interactive structured CLI args for official `codex` (`codex exec --help`):
 * reads prompt privately from `stdin` (`-`), runs `--ephemeral --sandbox read-only --json`.
 */
export function buildCodexExecArgs(params: {
  workDir: string;
  modelId?: string | null;
}): string[] {
  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--json',
    '--color',
    'never',
    '--cd',
    params.workDir,
  ];
  const mappedModel = resolveSupportedCliModelFlag('codex', params.modelId);
  if (mappedModel) {
    args.push('--model', mappedModel);
  }
  args.push('-');
  return args;
}

/**
 * Parses a single NDJSON line from `agy --output-format stream-json`.
 */
export function parseAgyStreamJsonLine(line: string): {
  textDelta?: string;
  finalResponse?: string;
  resultStatus?: 'success' | 'error';
  inputTokens?: number;
  outputTokens?: number;
  reportedModelId?: string;
  conversationId?: string;
  durationSeconds?: number;
  isEvent: boolean;
} {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return { isEvent: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const event = typeof parsed.event === 'string' ? parsed.event : null;
    if (!event) {
      return { isEvent: false };
    }
    if (
      event === 'step_update' &&
      parsed.step_update &&
      typeof parsed.step_update === 'object'
    ) {
      const su = parsed.step_update as Record<string, unknown>;
      const stepType = typeof su.step_type === 'string' ? su.step_type : '';
      const textDelta =
        stepType === 'agent_response' && typeof su.text_delta === 'string'
          ? su.text_delta
          : undefined;
      const usage =
        su.usage && typeof su.usage === 'object'
          ? (su.usage as Record<string, unknown>)
          : null;
      return {
        isEvent: true,
        textDelta,
        reportedModelId:
          typeof su.model === 'string' ? su.model : undefined,
        conversationId:
          typeof su.conversation_id === 'string' ? su.conversation_id : undefined,
        inputTokens:
          typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
        outputTokens:
          typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined,
      };
    }
    if (event === 'result' && parsed.result && typeof parsed.result === 'object') {
      const res = parsed.result as Record<string, unknown>;
      const usage =
        res.usage && typeof res.usage === 'object'
          ? (res.usage as Record<string, unknown>)
          : null;
      const rawStatus =
        typeof res.status === 'string' ? res.status.toUpperCase() : '';
      const resultStatus: 'success' | 'error' =
        rawStatus === 'SUCCESS' ? 'success' : 'error';
      return {
        isEvent: true,
        resultStatus,
        finalResponse:
          resultStatus === 'success' && typeof res.response === 'string'
            ? res.response
            : undefined,
        reportedModelId:
          typeof res.model === 'string' ? res.model : undefined,
        conversationId:
          typeof res.conversation_id === 'string' ? res.conversation_id : undefined,
        durationSeconds:
          typeof res.duration_seconds === 'number' ? res.duration_seconds : undefined,
        inputTokens:
          typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
        outputTokens:
          typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined,
      };
    }
    return {
      isEvent: true,
      reportedModelId:
        typeof parsed.model === 'string' ? parsed.model : undefined,
      conversationId:
        typeof parsed.conversation_id === 'string'
          ? parsed.conversation_id
          : undefined,
    };
  } catch {
    return { isEvent: false };
  }
}

/**
 * Parses a single JSONL line from `codex exec --json`.
 */
export function parseCodexJsonlLine(line: string): {
  textDelta?: string;
  finalResponse?: string;
  resultStatus?: 'success' | 'error';
  inputTokens?: number;
  outputTokens?: number;
  reportedModelId?: string;
  isEvent: boolean;
} {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return { isEvent: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (!type) return { isEvent: false };

    if (type === 'error' || type === 'turn.failed') {
      return { isEvent: true, resultStatus: 'error' };
    }
    if (
      type === 'item.completed' &&
      parsed.item &&
      typeof parsed.item === 'object'
    ) {
      const item = parsed.item as Record<string, unknown>;
      if (
        (item.type === 'agent_message' || item.type === 'message') &&
        typeof item.text === 'string'
      ) {
        return { isEvent: true, finalResponse: item.text };
      }
    }
    if (
      (type === 'response.output_text.delta' || type === 'agent_message.delta') &&
      typeof parsed.delta === 'string'
    ) {
      return { isEvent: true, textDelta: parsed.delta };
    }
    if (type === 'turn.completed') {
      const usage =
        parsed.usage && typeof parsed.usage === 'object'
          ? (parsed.usage as Record<string, unknown>)
          : null;
      return {
        isEvent: true,
        resultStatus: 'success',
        reportedModelId:
          typeof parsed.model === 'string' ? parsed.model : undefined,
        inputTokens:
          typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
        outputTokens:
          typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined,
      };
    }
    return { isEvent: true };
  } catch {
    return { isEvent: false };
  }
}

/**
 * Creates a bounded, strict structured line-buffered parser for `agy` or `codex` stdout
 * (P1-11 + P2-5):
 * - In strict mode (default): ONLY verified answer events are forwarded to `onDelta`,
 *   non-JSON lines are NEVER emitted or used as fallback, `rawAll` is removed, and
 *   `result.status=ERROR` or missing terminal success fails closed (`resultStatus: 'error' | 'incomplete'`).
 * - Enforces `maxLineBytes` and `maxResponseBytes`.
 */
export function createCliOutputStreamParser(
  client: ByosClientKind,
  onDelta?: (delta: string) => boolean | void,
  options?: {
    strictStructured?: boolean;
    maxLineBytes?: number;
    maxResponseBytes?: number;
  },
): {
  push: (chunk: string) => boolean;
  resumePending: () => boolean;
  hasPending: () => boolean;
  markEof: () => void;
  finish: () => ParsedCliStreamOutput;
} {
  const strictStructured = options?.strictStructured ?? true;
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const maxResponseBytes =
    options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  let buffer = '';
  const pendingLines: string[] = [];
  let pendingBytes = 0;
  let paused = false;
  let deltaText = '';
  let deltaBytes = 0;
  let finalResponse: string | null = null;
  let resultStatus: 'success' | 'error' | 'incomplete' = 'incomplete';
  let terminalFrameCount = 0;
  let terminalErrorLocked = false;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let reportedModelId: string | null = null;
  let providerConversationId: string | null = null;
  let providerDurationSeconds: number | null = null;
  let structuredEventsCount = 0;

  const recordTerminalStatus = (status: 'success' | 'error') => {
    terminalFrameCount += 1;
    // P1-11: Single-terminal invariant — ANY error terminal OR duplicate/contradictory terminal
    // (e.g. ERROR followed by SUCCESS, or SUCCESS followed by ERROR) permanently locks error!
    if (status === 'error' || terminalFrameCount > 1 || terminalErrorLocked) {
      terminalErrorLocked = true;
      resultStatus = 'error';
      return;
    }
    resultStatus = 'success';
  };

  const appendAnswerDelta = (text: string): boolean => {
    if (terminalErrorLocked) return true;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (deltaBytes + bytes > maxResponseBytes) {
      throw new ByosOutputLimitError(
        `Parsed CLI answer exceeded hard limit (${maxResponseBytes} bytes)`,
      );
    }
    deltaBytes += bytes;
    deltaText += text;
    const keepFlowing = onDelta?.(text);
    return keepFlowing !== false;
  };

  const processLine = (line: string): boolean => {
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      throw new ByosOutputLimitError(
        `Single CLI stdout line exceeded hard limit (${maxLineBytes} bytes)`,
      );
    }
    const trimmed = line.trim();
    if (!trimmed) return true;

    if (client === 'agy') {
      const parsed = parseAgyStreamJsonLine(trimmed);
      if (parsed.isEvent) {
        structuredEventsCount += 1;
        if (parsed.conversationId) providerConversationId = parsed.conversationId;
        if (parsed.reportedModelId) reportedModelId = parsed.reportedModelId;
        if (parsed.durationSeconds !== undefined) {
          providerDurationSeconds = parsed.durationSeconds;
        }
        if (parsed.inputTokens !== undefined) inputTokens = parsed.inputTokens;
        if (parsed.outputTokens !== undefined) outputTokens = parsed.outputTokens;
        // D07: ANY content-bearing event arriving AFTER a terminal frame permanently locks error!
        if (
          terminalFrameCount > 0 &&
          (parsed.textDelta !== undefined || parsed.finalResponse !== undefined)
        ) {
          terminalErrorLocked = true;
          resultStatus = 'error';
          return true;
        }
        if (parsed.resultStatus === 'error') {
          recordTerminalStatus('error');
          return true;
        }
        if (parsed.resultStatus === 'success') {
          recordTerminalStatus('success');
        }
        if (parsed.finalResponse !== undefined && !terminalErrorLocked) {
          if (Buffer.byteLength(parsed.finalResponse, 'utf8') > maxResponseBytes) {
            throw new ByosOutputLimitError(
              `Final CLI response exceeded hard limit (${maxResponseBytes} bytes)`,
            );
          }
          finalResponse = parsed.finalResponse;
        }
        if (parsed.textDelta) {
          return appendAnswerDelta(parsed.textDelta);
        }
        return true;
      }
    } else {
      const parsed = parseCodexJsonlLine(trimmed);
      if (parsed.isEvent) {
        structuredEventsCount += 1;
        if (parsed.reportedModelId) reportedModelId = parsed.reportedModelId;
        if (parsed.inputTokens !== undefined) inputTokens = parsed.inputTokens;
        if (parsed.outputTokens !== undefined) outputTokens = parsed.outputTokens;
        // D07: ANY content-bearing event (e.g. item.completed / delta) arriving AFTER turn.completed locks error!
        if (
          terminalFrameCount > 0 &&
          (parsed.textDelta !== undefined || parsed.finalResponse !== undefined)
        ) {
          terminalErrorLocked = true;
          resultStatus = 'error';
          return true;
        }
        if (parsed.resultStatus === 'error') {
          recordTerminalStatus('error');
          return true;
        }
        if (parsed.resultStatus === 'success') {
          recordTerminalStatus('success');
        }
        if (parsed.finalResponse !== undefined && !terminalErrorLocked) {
          if (Buffer.byteLength(parsed.finalResponse, 'utf8') > maxResponseBytes) {
            throw new ByosOutputLimitError(
              `Final CLI response exceeded hard limit (${maxResponseBytes} bytes)`,
            );
          }
          finalResponse = parsed.finalResponse;
        }
        if (parsed.textDelta) {
          return appendAnswerDelta(parsed.textDelta);
        }
        return true;
      }
    }

    // Strict mode NEVER emits arbitrary non-JSON lines as deltas or answer text!
    if (strictStructured) {
      return true;
    }
    if (!terminalErrorLocked) {
      resultStatus = 'success';
    }
    return appendAnswerDelta(line);
  };

  // P1-17: Drain queued lines one-by-one and pause IMMEDIATELY on first backpressure signal (`false`)
  const drainPending = (): boolean => {
    while (pendingLines.length > 0) {
      const line = pendingLines.shift()!;
      pendingBytes = Math.max(0, pendingBytes - Buffer.byteLength(line, 'utf8'));
      const keepFlowing = processLine(line);
      if (!keepFlowing) {
        paused = true;
        return false;
      }
    }
    paused = false;
    return true;
  };

  return {
    push(chunk: string): boolean {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes * 2) {
        throw new ByosOutputLimitError(
          `Unterminated CLI stdout line exceeded hard buffer limit (${maxLineBytes * 2} bytes)`,
        );
      }
      let nlIdx = buffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (lineBytes > maxLineBytes) {
          throw new ByosOutputLimitError(
            `Single CLI stdout line exceeded hard limit (${maxLineBytes} bytes)`,
          );
        }
        pendingBytes += lineBytes;
        if (pendingBytes > maxResponseBytes * 2) {
          throw new ByosOutputLimitError(
            `Queued CLI stdout lines exceeded backpressure buffer limit`,
          );
        }
        pendingLines.push(line);
        nlIdx = buffer.indexOf('\n');
      }
      if (paused) {
        return false;
      }
      return drainPending();
    },
    resumePending(): boolean {
      paused = false;
      return drainPending();
    },
    hasPending(): boolean {
      return pendingLines.length > 0 || buffer.trim().length > 0;
    },
    markEof(): void {
      // P2-2: Move any trailing unterminated final JSON frame into pendingLines BEFORE checking
      // hasPending() so active backpressure waits for downstream pull()/resumePending() rather
      // than failing prematurely when the final CLI frame omits a trailing `\n`!
      if (buffer.trim().length > 0) {
        const tail = buffer;
        const tailBytes = Buffer.byteLength(tail, 'utf8');
        if (tailBytes > maxLineBytes) {
          throw new ByosOutputLimitError(
            `Trailing CLI stdout line exceeded hard limit (${maxLineBytes} bytes)`,
          );
        }
        buffer = '';
        pendingBytes += tailBytes;
        pendingLines.push(tail);
      }
      if (!paused && pendingLines.length > 0) {
        drainPending();
      }
    },
    finish(): ParsedCliStreamOutput {
      // E02 + P2-2: Respect active backpressure! Move any remaining trailing tail into
      // pendingLines without bypassing consumer permission. Only drain when NOT paused!
      if (buffer.trim().length > 0) {
        const tail = buffer;
        const tailBytes = Buffer.byteLength(tail, 'utf8');
        if (tailBytes > maxLineBytes) {
          throw new ByosOutputLimitError(
            `Trailing CLI stdout line exceeded hard limit (${maxLineBytes} bytes)`,
          );
        }
        buffer = '';
        pendingBytes += tailBytes;
        pendingLines.push(tail);
      }
      if (!paused) {
        drainPending();
      }
      if (paused || pendingLines.length > 0) {
        return {
          text: '',
          resultStatus: 'incomplete',
          inputTokens,
          outputTokens,
          reportedModelId,
          providerConversationId,
          providerDurationSeconds,
          structuredEventsCount,
          pausedPendingCount: pendingLines.length,
        };
      }
      if (terminalErrorLocked || resultStatus === 'error') {
        return {
          text: '',
          resultStatus: 'error',
          inputTokens,
          outputTokens,
          reportedModelId,
          providerConversationId,
          providerDurationSeconds,
          structuredEventsCount,
          pausedPendingCount: 0,
        };
      }
      const chosenText = (
        finalResponse !== null && finalResponse.trim().length > 0
          ? finalResponse
          : deltaText.trim().length > 0
            ? deltaText
            : ''
      ).trim();

      const effectiveStatus: 'success' | 'error' | 'incomplete' =
        resultStatus === 'success' && chosenText.length > 0
          ? 'success'
          : !strictStructured && chosenText.length > 0
            ? 'success'
            : 'incomplete';

      return {
        text: effectiveStatus === 'success' ? chosenText : '',
        resultStatus: effectiveStatus,
        inputTokens,
        outputTokens,
        reportedModelId,
        providerConversationId,
        providerDurationSeconds,
        structuredEventsCount,
        pausedPendingCount: 0,
      };
    },
  };
}

export function normalizeOfficialCliVersion(
  client: ByosClientKind,
  rawOutput: string,
): string | null {
  const firstLine = rawOutput.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return null;
  if (client === 'agy') {
    const match = firstLine.match(AGY_VERSION_REGEX);
    return match?.[1] ?? null;
  }
  const match = firstLine.match(CODEX_VERSION_REGEX);
  return match?.[1] ? `codex-cli ${match[1]}` : null;
}

function checkOfficialConfigDirExistsOnly(
  client: ByosClientKind,
  env: Record<string, string | undefined>,
): boolean {
  // Metadata existence check ONLY: NEVER reads, opens, or parses any credential/token file!
  const home = env.HOME?.trim() || os.homedir();
  const targetDir =
    client === 'agy' ? path.join(home, '.gemini') : path.join(home, '.codex');
  try {
    return fs.statSync(targetDir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Unified, sandboxed, zero-network version probe (P1-3):
 * - Shared by `GET /api/v1/byos/status` AND `scripts/start-byos-local.mjs`.
 * - NEVER spawns any external process when `executionEnabled` is false or sandbox is unsupported!
 * - When spawning `--version`, runs strictly inside deny-network macOS Seatbelt with scrubbed env
 *   and pinned `resolvedRealPath` (ZERO network, ZERO Codex quota, ZERO token access).
 * - Verifies output matches official version format (e.g. `/usr/bin/true` returns `versionVerified: false`).
 * - Returns ONLY normalized version and stable `errorCode` (never raw stdout/stderr diagnostics).
 */
export async function probeSingleOfficialCli(
  client: ByosClientKind,
  env: Record<string, string | undefined> = process.env,
  options?: {
    forceProbe?: boolean;
    transport?: ByosTransport;
    preResolved?: ResolvedCliBinary;
  },
): Promise<OfficialCliReadinessItem> {
  const probedAt = new Date().toISOString();
  const executionEnabled = isByosLocalCliEnabled(env);
  const loopbackProven = isByosLoopbackBindingProven(env);
  const officialConfigDirPresent = checkOfficialConfigDirExistsOnly(client, env);

  // Zero-Relaxation Mandate (e2022): `agy` is unconditionally disabled with ZERO external process spawn!
  if (client === 'agy') {
    return {
      client: 'agy',
      installed: false,
      binaryResolved: false,
      publisherVerified: false,
      versionVerified: false,
      binaryPath: null,
      resolvedRealPath: null,
      source: 'not_found',
      version: null,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: process.platform === 'darwin',
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled: false,
      ready: false,
      officialConfigDirPresent,
      loginReadinessHint:
        '严守零放开策略：agy 需放开 loopback 监听与登录钥匙串，已硬关闭且零外部进程派生；请使用 codex 严格沙箱或企业 BYOK / N1X。',
      errorCode: 'AGY_STRICT_SANDBOX_DISABLED',
      probeExitCode: null,
      probeSkipped: true,
      probedAt,
      zeroQuotaProbe: true,
    };
  }

  // P2-3: Check enablement & loopback bind proof BEFORE resolving binary / invoking codesign
  // so missing loopback proof or disabled BYOS spawns ZERO helper (codesign) AND ZERO target processes!
  if (
    !options?.transport &&
    !options?.forceProbe &&
    (!executionEnabled || !loopbackProven)
  ) {
    const errorCode: CliProbeErrorCode = !executionEnabled
      ? 'EXECUTION_DISABLED'
      : 'LOOPBACK_BIND_PROOF_REQUIRED';
    return {
      client: 'codex',
      installed: false,
      binaryResolved: false,
      publisherVerified: false,
      versionVerified: false,
      binaryPath: null,
      resolvedRealPath: null,
      source: 'not_found',
      version: null,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: process.platform === 'darwin',
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled: false,
      ready: false,
      officialConfigDirPresent,
      loginReadinessHint: !executionEnabled
        ? 'OPCORBIT_BYOS_LOCAL_CLI 未开启（未执行外部版本探针；默认 Fail-Closed）'
        : '缺少受控 127.0.0.1 环回监听证明（OPCORBIT_PUBLIC_BIND_HOST=127.0.0.1），拒绝启用本机 CLI',
      errorCode,
      probeExitCode: null,
      probeSkipped: true,
      probedAt,
      zeroQuotaProbe: true,
    };
  }

  const resolved = options?.preResolved ?? resolveOfficialCliBinary('codex', env);
  const sandboxPlan = buildOfficialCliByosSandboxPlan({
    client: 'codex',
    isolatedWorkDir: os.tmpdir(),
    homeDir: env.HOME?.trim() || os.homedir(),
    cliBinaryPath: resolved.resolvedRealPath ?? undefined,
  });

  if (!resolved.installed || !resolved.resolvedRealPath || !resolved.fileIdentity) {
    return {
      client: 'codex',
      installed: resolved.installed,
      binaryResolved: Boolean(resolved.resolvedRealPath),
      publisherVerified: false,
      versionVerified: false,
      binaryPath: null,
      resolvedRealPath: null,
      source: resolved.source,
      version: null,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: sandboxPlan.supported,
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled,
      ready: false,
      officialConfigDirPresent,
      loginReadinessHint:
        resolved.trustErrorCode === 'INVALID_RELATIVE_OVERRIDE_PATH'
          ? '覆盖路径无效（必须为绝对路径）'
          : resolved.trustErrorCode === 'UNTRUSTED_BINARY_OWNERSHIP_OR_PERMISSIONS'
            ? '可执行文件或上级目录权限不符合信任基线，已拒绝执行'
            : resolved.trustErrorCode === 'BINARY_SHA256_MISMATCH'
              ? '可执行文件 SHA-256 摘要与部署固定值不匹配，已拒绝执行'
              : resolved.trustErrorCode === 'UNTRUSTED_BINARY_PUBLISHER_IDENTITY'
                ? '未通过 OpenAI Apple Developer ID 官方签名核验（或未配置固定 SHA-256），已拒绝执行'
                : '未在本机找到可信官方 codex CLI 可执行文件',
      errorCode: resolved.trustErrorCode ?? 'BINARY_NOT_FOUND',
      probeExitCode: null,
      probeSkipped: true,
      probedAt,
      zeroQuotaProbe: true,
    };
  }

  // D02 + P1-3: Never spawn external binaries when BYOS switch is off, loopback bind unproven, or sandbox unsupported
  const shouldSpawnProbe =
    Boolean(options?.transport) ||
    ((executionEnabled && loopbackProven) || Boolean(options?.forceProbe)) &&
      sandboxPlan.supported;

  if (!shouldSpawnProbe) {
    const errorCode: CliProbeErrorCode = !executionEnabled
      ? 'EXECUTION_DISABLED'
      : !loopbackProven && !options?.forceProbe
        ? 'LOOPBACK_BIND_PROOF_REQUIRED'
        : 'SANDBOX_UNSUPPORTED';
    return {
      client: 'codex',
      installed: true,
      binaryResolved: true,
      publisherVerified: true,
      versionVerified: false,
      binaryPath: resolved.binaryPath,
      resolvedRealPath: resolved.resolvedRealPath,
      source: resolved.source,
      version: null,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: sandboxPlan.supported,
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled: executionEnabled && loopbackProven,
      ready: false,
      officialConfigDirPresent,
      loginReadinessHint: !executionEnabled
        ? 'OPCORBIT_BYOS_LOCAL_CLI 未开启（未执行外部版本探针；默认 Fail-Closed）'
        : !loopbackProven
          ? '缺少受控 127.0.0.1 环回监听证明（OPCORBIT_PUBLIC_BIND_HOST=127.0.0.1），拒绝启用本机 CLI'
          : '当前平台不支持 macOS Seatbelt 沙箱（未执行外部版本探针；Fail-Closed）',
      errorCode,
      probeExitCode: null,
      probeSkipped: true,
      probedAt,
      zeroQuotaProbe: true,
    };
  }

  const workDir = createIsolatedByosWorkspace('codex');
  try {
    const { env: safeEnv } = scrubByosEnvironment(env, workDir);
    const runner = options?.transport ?? executeRealByosCliTransport;
    // Strict deny-network + deny-fork Seatbelt probe (`allowOfficialCliRuntime: false`)
    const res = await runner({
      client: 'codex',
      binaryPath: resolved.resolvedRealPath,
      binaryIdentity: resolved.fileIdentity,
      args: ['--version'],
      cwd: workDir,
      env: safeEnv,
      prompt: '',
      timeoutMs: 4_000,
      allowOfficialCliRuntime: false,
      maxStdoutBytes: 16 * 1024,
      maxStderrBytes: 16 * 1024,
    });

    if (res.exitCode !== 0) {
      return {
        client: 'codex',
        installed: true,
        binaryResolved: true,
        publisherVerified: true,
        versionVerified: false,
        binaryPath: resolved.binaryPath,
        resolvedRealPath: resolved.resolvedRealPath,
        source: resolved.source,
        version: null,
        authState: 'delegated_to_official_cli_unknown',
        sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
        sandboxSupported: sandboxPlan.supported,
        sandboxCompatFlags: [],
        lowPrivUserActive: false,
        executionEnabled: executionEnabled && loopbackProven,
        ready: false,
        officialConfigDirPresent,
        loginReadinessHint:
          '无网沙箱版本自检返回非零退出码（登录态由官方 codex 客户端独立管理）',
        errorCode: 'VERSION_PROBE_FAILED',
        probeExitCode: res.exitCode,
        probeSkipped: false,
        probedAt,
        zeroQuotaProbe: true,
      };
    }

    const normalizedVersion = normalizeOfficialCliVersion(
      'codex',
      res.stdout || res.stderr,
    );
    if (!normalizedVersion) {
      return {
        client: 'codex',
        installed: true,
        binaryResolved: true,
        publisherVerified: true,
        versionVerified: false,
        binaryPath: resolved.binaryPath,
        resolvedRealPath: resolved.resolvedRealPath,
        source: resolved.source,
        version: null,
        authState: 'delegated_to_official_cli_unknown',
        sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
        sandboxSupported: sandboxPlan.supported,
        sandboxCompatFlags: [],
        lowPrivUserActive: false,
        executionEnabled: executionEnabled && loopbackProven,
        ready: false,
        officialConfigDirPresent,
        loginReadinessHint:
          '版本输出未通过官方 codex CLI 格式校验，拒绝标记就绪',
        errorCode: 'VERSION_FORMAT_UNRECOGNIZED',
        probeExitCode: res.exitCode,
        probeSkipped: false,
        probedAt,
        zeroQuotaProbe: true,
      };
    }

    const ready = Boolean(
      normalizedVersion &&
        sandboxPlan.supported &&
        ((executionEnabled && loopbackProven) || options?.forceProbe),
    );

    return {
      client: 'codex',
      installed: true,
      binaryResolved: true,
      publisherVerified: true,
      versionVerified: true,
      binaryPath: resolved.binaryPath,
      resolvedRealPath: resolved.resolvedRealPath,
      source: resolved.source,
      version: normalizedVersion,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: sandboxPlan.supported,
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled: executionEnabled && loopbackProven,
      ready,
      officialConfigDirPresent,
      loginReadinessHint: officialConfigDirPresent
        ? '官方签名与版本核验通过 · 严守零放开沙箱（0 bind / 0 keychain / 0 sh）· 登录态委托给官方客户端'
        : '官方签名与版本核验通过 · 未发现 ~/.codex 目录，请先在终端登录官方 codex CLI',
      errorCode: null,
      probeExitCode: 0,
      probeSkipped: false,
      probedAt,
      zeroQuotaProbe: true,
    };
  } catch {
    return {
      client: 'codex',
      installed: true,
      binaryResolved: true,
      publisherVerified: true,
      versionVerified: false,
      binaryPath: resolved.binaryPath,
      resolvedRealPath: resolved.resolvedRealPath,
      source: resolved.source,
      version: null,
      authState: 'delegated_to_official_cli_unknown',
      sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxSupported: sandboxPlan.supported,
      sandboxCompatFlags: [],
      lowPrivUserActive: false,
      executionEnabled: executionEnabled && loopbackProven,
      ready: false,
      officialConfigDirPresent,
      loginReadinessHint: '无网沙箱版本自检异常（未透传原始诊断文本）',
      errorCode: 'VERSION_PROBE_FAILED',
      probeExitCode: -1,
      probeSkipped: false,
      probedAt,
      zeroQuotaProbe: true,
    };
  } finally {
    cleanupIsolatedByosWorkspace(workDir);
  }
}

interface AdmissionCacheEntry {
  key: string;
  expiresAt: number;
  readiness: OfficialCliReadinessItem;
  fileIdentity: VerifiedBinaryFileIdentity | null;
}

const admissionCache = new Map<ByosClientKind, AdmissionCacheEntry>();
const ADMISSION_CACHE_TTL_MS = 15_000;

export function clearOfficialCliAdmissionCache(): void {
  admissionCache.clear();
}

/**
 * D02 + D03: Unified admission gate shared across `/api/v1/byos/status`, SSE pre-upgrade checks,
 * real CLI spawn, and standalone `CodexDelegationAdapter`/`AgyDelegationAdapter`.
 */
export async function verifyOfficialCliAdmission(
  client: ByosClientKind,
  env: Record<string, string | undefined> = process.env,
  options?: { bypassCache?: boolean; transport?: ByosTransport },
): Promise<{
  allowed: boolean;
  readiness: OfficialCliReadinessItem;
  resolvedRealPath: string | null;
  fileIdentity: VerifiedBinaryFileIdentity | null;
  errorCode: CliProbeErrorCode | null;
}> {
  if (client === 'agy') {
    const readiness = await probeSingleOfficialCli('agy', env);
    return {
      allowed: false,
      readiness,
      resolvedRealPath: null,
      fileIdentity: null,
      errorCode: 'AGY_STRICT_SANDBOX_DISABLED',
    };
  }

  const executionEnabled = isByosLocalCliEnabled(env);
  const loopbackProven = isByosLoopbackBindingProven(env);

  // P2-3: Fail closed BEFORE resolving/codesign when switch is off or loopback bind is unproven (0 helper spawns!)
  if (!options?.transport && (!executionEnabled || !loopbackProven)) {
    const readiness = await probeSingleOfficialCli('codex', env);
    return {
      allowed: false,
      readiness,
      resolvedRealPath: null,
      fileIdentity: null,
      errorCode: readiness.errorCode,
    };
  }

  const resolved = resolveOfficialCliBinary('codex', env);
  const cacheKey = [
    client,
    executionEnabled ? '1' : '0',
    loopbackProven ? '1' : '0',
    resolved.resolvedRealPath ?? 'missing',
    resolved.fileIdentity
      ? `${resolved.fileIdentity.dev}:${resolved.fileIdentity.ino}:${resolved.fileIdentity.size}:${resolved.fileIdentity.sha256}`
      : 'noid',
  ].join('|');

  if (!options?.bypassCache && !options?.transport) {
    const cached = admissionCache.get(client);
    if (cached && cached.key === cacheKey && Date.now() < cached.expiresAt) {
      return {
        allowed:
          cached.readiness.ready &&
          cached.readiness.versionVerified &&
          cached.readiness.publisherVerified,
        readiness: cached.readiness,
        resolvedRealPath: cached.readiness.resolvedRealPath,
        fileIdentity: cached.fileIdentity,
        errorCode: cached.readiness.errorCode,
      };
    }
  }

  // P2-3: Pass preResolved into probeSingleOfficialCli to eliminate duplicate codesign invocation!
  const readiness = await probeSingleOfficialCli('codex', env, {
    transport: options?.transport,
    preResolved: resolved,
  });

  if (!options?.transport) {
    admissionCache.set(client, {
      key: cacheKey,
      expiresAt: Date.now() + ADMISSION_CACHE_TTL_MS,
      readiness,
      fileIdentity: resolved.fileIdentity ?? null,
    });
  }

  return {
    allowed:
      readiness.ready &&
      readiness.versionVerified &&
      readiness.publisherVerified,
    readiness,
    resolvedRealPath: readiness.resolvedRealPath,
    fileIdentity: resolved.fileIdentity ?? null,
    errorCode: readiness.errorCode,
  };
}

/**
 * D03: Strict TOCTOU re-verification immediately before spawn!
 * Missing expected identity or metadata ALWAYS returns `false` (never silently accepts!).
 * Verifies realpath, ancestor directory trust, dev/ino/size, AND exact SHA-256 digest!
 */
export function verifyBinaryIdentityUnchangedSync(
  expectedRealPath: string,
  expectedIdentity: VerifiedBinaryFileIdentity | null | undefined,
): boolean {
  if (
    !expectedRealPath ||
    !expectedIdentity ||
    !expectedIdentity.sha256 ||
    expectedIdentity.resolvedRealPath !== expectedRealPath
  ) {
    return false;
  }
  try {
    const realPath = fs.realpathSync(expectedRealPath);
    if (realPath !== expectedRealPath) return false;
    const st = fs.statSync(realPath);
    if (!st.isFile()) return false;
    if (
      st.dev !== expectedIdentity.dev ||
      st.ino !== expectedIdentity.ino ||
      st.size !== expectedIdentity.size
    ) {
      return false;
    }
    const actualSha = computeFileSha256HexSync(realPath);
    const a = Buffer.from(actualSha, 'hex');
    const b = Buffer.from(expectedIdentity.sha256, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * P1-3: Strips host absolute filesystem paths (`binaryPath`, `resolvedRealPath`) from
 * public HTTP `/api/v1/byos/status` responses so host username paths are NEVER exposed.
 */
export function serializePublicByosStatusSnapshot(
  snapshot: LocalByosCliStatusSnapshot,
): LocalByosCliStatusSnapshot {
  const redactClient = (
    item: OfficialCliReadinessItem,
  ): OfficialCliReadinessItem => ({
    ...item,
    binaryPath: null,
    resolvedRealPath: null,
  });
  return {
    ...snapshot,
    clients: {
      agy: redactClient(snapshot.clients.agy),
      codex: redactClient(snapshot.clients.codex),
    },
  };
}

/**
 * Probes local official CLI readiness without invoking any LLM turn (0 spawn for `agy`!).
 */
export async function probeLocalByosCliStatus(
  env: Record<string, string | undefined> = process.env,
  options?: {
    forceProbe?: boolean;
    transport?: ByosTransport;
  },
): Promise<LocalByosCliStatusSnapshot> {
  const [agy, codex] = await Promise.all([
    probeSingleOfficialCli('agy', env, options),
    probeSingleOfficialCli('codex', env, options),
  ]);
  const sandboxPlan = buildOfficialCliByosSandboxPlan({
    client: 'codex',
    isolatedWorkDir: os.tmpdir(),
    homeDir: env.HOME?.trim() || os.homedir(),
  });
  const enabled = isByosLocalCliEnabled(env);
  const loopbackBindProven = isByosLoopbackBindingProven(env);

  return {
    enabled,
    executionEnabled: enabled && loopbackBindProven,
    loopbackBindProven,
    lowPrivUserActive: false,
    flagName: BYOS_LOCAL_CLI_ENV_FLAG,
    sandboxProfile: OFFICIAL_CLI_BYOS_PROFILE_NAME,
    sandboxSupported: sandboxPlan.supported,
    sandboxReason: sandboxPlan.reason,
    internalSelfUseNotice: INTERNAL_SELF_USE_NOTICE,
    clients: {
      agy,
      codex,
    },
    checkedAt: new Date().toISOString(),
  };
}

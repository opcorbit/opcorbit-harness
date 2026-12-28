import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OsSandboxProfileSchema,
  type OsSandboxProfile,
} from '@contracts/executor-ipc';
import { buildLinuxSeccompProbeShellScript } from './os-runners/linux-seccomp-runner';
import { buildWindowsG01ProbeDriverPs1 } from './os-runners/windows-appcontainer-runner';

export type SupportedSandboxPlatform = 'darwin' | 'linux' | 'win32';

export class SandboxUnsupportedError extends Error {
  readonly code = 'SANDBOX_UNSUPPORTED';
  readonly platform: string;

  constructor(platform: string, message: string) {
    super(message);
    this.name = 'SandboxUnsupportedError';
    this.platform = platform;
  }
}

export interface SandboxProfileOptions {
  platform?: NodeJS.Platform;
  exclusiveTmpDir: string;
  lowPrivOsUser?: string;
  nodeExecutablePath?: string;
  readableEntryPaths?: readonly string[];
  extraDeniedReadPaths?: readonly string[];
  homeDir?: string;
  cgroupMaxMemoryMb?: number;
  cgroupMaxPids?: number;
  prewarmProvenNeverDispatched?: boolean;
}

export interface DarwinSandboxSpec {
  platform: 'darwin';
  profile: Extract<OsSandboxProfile, { platform: 'darwin' }>;
  seatbeltProfileText: string;
  sandboxExecPath: string;
  nodeRealPath: string;
  deniedSensitivePaths: readonly string[];
}

export interface LinuxSeccompRule {
  syscall: string;
  action: 'SCMP_ACT_ERRNO_EPERM' | 'SCMP_ACT_ALLOW_IF_CLONE_THREAD';
  condition?: string;
}

export interface LinuxSandboxSpec {
  platform: 'linux';
  profile: Extract<OsSandboxProfile, { platform: 'linux' }>;
  seccompPolicy: {
    defaultAction: 'SCMP_ACT_ERRNO_EPERM';
    explicitlyDeniedSyscalls: readonly string[];
    conditionalAllows: readonly LinuxSeccompRule[];
    prSetPdeathsig: 'SIGKILL';
  };
  cgroupV2: {
    enabled: true;
    maxMemoryMb: number;
    maxPids: number;
    controllerPathTemplate: string;
  };
  wsl2VerificationHelperScript: string;
}

export interface WindowsSandboxSpec {
  platform: 'win32';
  profile: Extract<OsSandboxProfile, { platform: 'win32' }>;
  jobObject: {
    limitFlags: readonly [
      'JOB_OBJECT_LIMIT_ACTIVE_PROCESS',
      'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE',
    ];
    activeProcessLimit: 1;
    killOnJobClose: true;
  };
  appContainer: {
    profileName: string;
    restrictedSid: true;
    networkCapabilities: readonly [];
    allowedWritePaths: readonly [string];
    deniedSensitivePaths: readonly string[];
  };
  win11LauncherScript: string;
}

export type PlatformSandboxSpec =
  | DarwinSandboxSpec
  | LinuxSandboxSpec
  | WindowsSandboxSpec;

const DEFAULT_SENSITIVE_HOME_SUBPATHS = [
  '.config/opcorbit-harness',
  '.ssh',
  '.aws',
  '.kube',
] as const;

export const LINUX_DENIED_SYSCALLS = [
  'io_uring_setup',
  'socket',
  'connect',
  'bind',
  'listen',
  'accept',
  'accept4',
  'sendto',
  'recvfrom',
  'execve',
  'execveat',
  'fork',
  'vfork',
  'clone3',
] as const;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function assertSafePath(rawPath: string, label: string): string {
  if (!rawPath || rawPath.length < 2) {
    throw new Error(`Invalid ${label}: path must be non-empty`);
  }
  if (/[\0\r\n"\\()]/.test(rawPath)) {
    throw new Error(
      `Invalid ${label}: path contains forbidden control or sandbox-expression characters`,
    );
  }
  return rawPath;
}

function resolveRealPathIfExists(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((v) => v.length > 0)));
}

function resolveSensitivePaths(
  homeDir: string,
  extraDeniedReadPaths: readonly string[] = [],
): string[] {
  const base = DEFAULT_SENSITIVE_HOME_SUBPATHS.map((rel) =>
    path.join(homeDir, rel),
  );
  const expanded: string[] = [];
  for (const p of [...base, ...extraDeniedReadPaths]) {
    const resolved = path.resolve(p);
    expanded.push(resolved);
    const real = resolveRealPathIfExists(resolved);
    if (real !== resolved) {
      expanded.push(real);
    }
  }
  return uniqueStrings(expanded);
}

export type LowPrivUserStatus = 'ACTIVE' | 'PENDING_SUDO';

export interface LowPrivUserResolution {
  lowPrivOsUser: string;
  hostUid: number | null;
  hostGid: number | null;
  targetUid: number | null;
  targetGid: number | null;
  canDropPrivilege: boolean;
  lowPrivUserActive: boolean;
  lowPrivUserStatus: LowPrivUserStatus;
}

export function resolveLowPrivOsUser(override?: string): string {
  if (override && override.trim().length >= 2) {
    return override.trim();
  }
  if (process.env.OPCORBIT_SANDBOX_OS_USER?.trim()) {
    return process.env.OPCORBIT_SANDBOX_OS_USER.trim();
  }
  return '_opcorbit_sandbox';
}

/**
 * P1-1: Honest OS low-privilege user resolution.
 * - Checks explicit `OPCORBIT_SANDBOX_UID` & `OPCORBIT_SANDBOX_GID` or system `id -u/-g <user>`.
 * - Only reports `canDropPrivilege: true` when target uid/gid exist, differ from hostUid,
 *   and host process actually has root privilege (`hostUid === 0`) to drop uid/gid on spawn.
 * - Otherwise honestly reports `lowPrivUserActive: false, lowPrivUserStatus: 'PENDING_SUDO'`.
 */
export function resolveLowPrivUserPlan(
  override?: string,
): LowPrivUserResolution {
  const lowPrivOsUser = resolveLowPrivOsUser(override);
  const hostUid =
    typeof process.getuid === 'function' ? process.getuid() : null;
  const hostGid =
    typeof process.getgid === 'function' ? process.getgid() : null;

  let targetUid: number | null = null;
  let targetGid: number | null = null;

  const envUidRaw = process.env.OPCORBIT_SANDBOX_UID?.trim();
  const envGidRaw = process.env.OPCORBIT_SANDBOX_GID?.trim();
  if (envUidRaw && envGidRaw) {
    const parsedUid = Number.parseInt(envUidRaw, 10);
    const parsedGid = Number.parseInt(envGidRaw, 10);
    if (
      Number.isInteger(parsedUid) &&
      parsedUid > 0 &&
      Number.isInteger(parsedGid) &&
      parsedGid > 0
    ) {
      targetUid = parsedUid;
      targetGid = parsedGid;
    }
  } else if (process.platform !== 'win32') {
    try {
      const uidOut = execFileSync('id', ['-u', lowPrivOsUser], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const gidOut = execFileSync('id', ['-g', lowPrivOsUser], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsedUid = Number.parseInt(uidOut, 10);
      const parsedGid = Number.parseInt(gidOut, 10);
      if (
        Number.isInteger(parsedUid) &&
        parsedUid > 0 &&
        Number.isInteger(parsedGid) &&
        parsedGid > 0
      ) {
        targetUid = parsedUid;
        targetGid = parsedGid;
      }
    } catch {
      // User does not exist yet on host -> honest PENDING_SUDO
    }
  }

  const canDropPrivilege = Boolean(
    targetUid !== null &&
      targetGid !== null &&
      hostUid !== null &&
      targetUid !== hostUid &&
      hostUid === 0,
  );

  return {
    lowPrivOsUser,
    hostUid,
    hostGid,
    targetUid,
    targetGid,
    canDropPrivilege,
    lowPrivUserActive: canDropPrivilege,
    lowPrivUserStatus: canDropPrivilege ? 'ACTIVE' : 'PENDING_SUDO',
  };
}

export const OFFICIAL_CLI_BYOS_PROFILE_NAME = 'official_cli_byos' as const;
export type OfficialCliByosClient = 'agy' | 'codex';

export type OfficialCliSandboxCompatFlag = never;

export interface OfficialCliByosSandboxOptions {
  client: OfficialCliByosClient;
  isolatedWorkDir: string;
  homeDir?: string;
  cliBinaryPath?: string;
  extraDeniedReadPaths?: readonly string[];
  deniedPgPorts?: readonly number[];
  /**
   * Ephemeral local loopback port of the controlled per-run HTTP CONNECT egress proxy.
   * Seatbelt allows `network-outbound` ONLY to `localhost:<allowedProxyPort>`.
   * When omitted, ZERO outbound network rules are emitted.
   */
  allowedProxyPort?: number | null;
  platform?: NodeJS.Platform;
}

export interface OfficialCliByosSandboxPlan {
  supported: boolean;
  failClosed: boolean;
  platform: string;
  profileName: typeof OFFICIAL_CLI_BYOS_PROFILE_NAME;
  sandboxExecPath: string | null;
  seatbeltProfileText: string | null;
  seatbeltProfileDigest: string | null;
  deniedSensitivePaths: readonly string[];
  deniedPgPorts: readonly number[];
  deniedPgSocketPaths: readonly string[];
  allowedProxyPort: number | null;
  sandboxCompatFlags: readonly OfficialCliSandboxCompatFlag[];
  reason: string | null;
}

function normalizeDeniedPgPorts(
  deniedPgPorts?: readonly number[],
): number[] {
  const ports = new Set<number>([5432]);
  if (deniedPgPorts) {
    for (const p of deniedPgPorts) {
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        ports.add(p);
      }
    }
  }
  const envPortRaw = process.env.PGPORT?.trim();
  if (envPortRaw) {
    const parsed = Number.parseInt(envPortRaw, 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      ports.add(parsed);
    }
  }
  const extraRaw = process.env.OPCORBIT_BYOS_EXTRA_DENIED_PG_PORTS?.trim();
  if (extraRaw) {
    for (const part of extraRaw.split(',')) {
      const parsed = Number.parseInt(part.trim(), 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        ports.add(parsed);
      }
    }
  }
  return Array.from(ports).sort((a, b) => a - b);
}

/**
 * Strictly READ-ONLY minimal official CLI auth/config paths on host real HOME.
 * Zero-relaxation mandate (e2022):
 * - ZERO `file-write*` anywhere inside real `$HOME` (all runtime logs, crashes, caches,
 *   conversations, and temp files live inside `taskScratchDir/iso-home`!).
 * - ZERO `login.keychain-db`, ZERO `com.apple.security.plist`, ZERO `/usr/bin/security`,
 *   ZERO SecurityServer Mach services, ZERO `/bin/sh`, ZERO `network-bind`, ZERO `network-inbound`.
 */
function resolveOfficialCliReadOnlyConfigRules(
  client: OfficialCliByosClient,
  homeSubpaths: readonly string[],
): string[] {
  const rules: string[] = [];
  if (client === 'codex') {
    for (const h of homeSubpaths) {
      rules.push(
        `  (literal "${assertSafePath(path.join(h, '.codex/auth.json'), 'codexAuth')}")`,
        `  (literal "${assertSafePath(path.join(h, '.codex/config.toml'), 'codexConfig')}")`,
      );
    }
  }
  return uniqueStrings(rules);
}

/**
 * Dedicated strictly zero-relaxation `official_cli_byos` macOS Seatbelt allowlist profile (e2022):
 *
 * Explicitly separated from the G01 untrusted-code sandbox (`generateDarwinSeatbeltProfile`)
 * and the default deny-network BYOS profile (`allowOfficialCliRuntime: false`):
 * - **Network**: ZERO direct `*:443`, ZERO direct `*:53`, ZERO `localhost:*` outbound,
 *   ZERO `network-bind`, and ZERO `network-inbound` unconditionally!
 *   Allows `network-outbound` ONLY to `localhost:<allowedProxyPort>` (per-run controlled HTTP
 *   CONNECT proxy).
 * - **Filesystem & Process**:
 *   - ZERO `file-write*` on real `$HOME` or `~/Library/Keychains`!
 *   - ZERO `/bin/sh` (executes direct verified native Mach-O binary)!
 *   - ZERO `login.keychain-db` read, ZERO `/usr/bin/security`, ZERO SecurityServer Mach lookup!
 *   - Scoped `process-exec` ONLY to the pinned realpath CLI binary!
 *   - Final non-overridable hard denies on `~/.ssh`, `~/.config/opcorbit-harness`, `~/.aws`,
 *     `~/.kube`, PG sockets, and all `extraDeniedReadPaths`.
 */
export function generateDarwinOfficialCliByosSeatbeltProfile(params: {
  client: OfficialCliByosClient;
  isolatedWorkDir: string;
  homeDir?: string;
  cliBinaryPath?: string;
  extraDeniedReadPaths?: readonly string[];
  deniedPgPorts?: readonly number[];
  allowedProxyPort?: number | null;
}): string {
  const workRaw = assertSafePath(
    path.resolve(params.isolatedWorkDir),
    'isolatedWorkDir',
  );
  const workReal = assertSafePath(
    resolveRealPathIfExists(workRaw),
    'isolatedWorkDir(realpath)',
  );
  const workSubpaths = uniqueStrings([workRaw, workReal]);

  const homeDir = assertSafePath(
    path.resolve(params.homeDir ?? os.homedir()),
    'homeDir',
  );
  const homeReal = assertSafePath(
    resolveRealPathIfExists(homeDir),
    'homeDir(realpath)',
  );
  const homeSubpaths = uniqueStrings([homeDir, homeReal]);

  const deniedSensitivePaths = resolveSensitivePaths(
    homeDir,
    params.extraDeniedReadPaths,
  ).map((p) => assertSafePath(p, 'deniedSensitivePath'));

  const deniedPgPorts = normalizeDeniedPgPorts(params.deniedPgPorts);
  const deniedPgSocketPaths = uniqueStrings(
    deniedPgPorts.flatMap((port) => [
      `/tmp/.s.PGSQL.${port}`,
      `/private/tmp/.s.PGSQL.${port}`,
    ]),
  );

  // Scoped process-exec & exact binary read rules (ZERO /bin/sh, ZERO /usr/bin/security, NO broad parent dir!)
  const execLiterals: string[] = [];
  const binaryReadRules: string[] = [];
  if (params.cliBinaryPath && params.cliBinaryPath.trim().length > 0) {
    const cliAbs = assertSafePath(
      path.resolve(params.cliBinaryPath),
      'cliBinaryPath',
    );
    const cliReal = assertSafePath(
      resolveRealPathIfExists(cliAbs),
      'cliBinaryPath(realpath)',
    );
    for (const p of uniqueStrings([cliAbs, cliReal])) {
      execLiterals.push(`  (literal "${p}")`);
      binaryReadRules.push(`  (literal "${p}")`);
    }
    if (
      params.client === 'codex' &&
      cliReal.startsWith('/Applications/ChatGPT.app/Contents/Resources/codex-cli/')
    ) {
      const codexMachO =
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
      execLiterals.push(`  (literal "${codexMachO}")`);
      binaryReadRules.push(
        `  (literal "${codexMachO}")`,
        '  (subpath "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app")',
      );
    }
  }
  if (execLiterals.length === 0) {
    const nodeReal = assertSafePath(
      resolveRealPathIfExists(process.execPath),
      'nodeRealPath',
    );
    execLiterals.push(`  (literal "${nodeReal}")`);
    binaryReadRules.push(`  (literal "${nodeReal}")`);
  }

  // If executing a Homebrew Cellar binary (e.g. Node in tests), allow ONLY its exact Cellar version dir + shared `.dylib` libs.
  const cliRealResolved = params.cliBinaryPath
    ? resolveRealPathIfExists(path.resolve(params.cliBinaryPath))
    : '';
  if (cliRealResolved.startsWith('/opt/homebrew/Cellar/')) {
    const segs = cliRealResolved.split('/');
    if (segs.length >= 6) {
      const exactCellarRoot = assertSafePath(
        segs.slice(0, 6).join('/'),
        'cellarRoot',
      );
      binaryReadRules.push(`  (subpath "${exactCellarRoot}")`);
      binaryReadRules.push(
        '  (regex #"^/opt/homebrew/(lib|opt/[^/]+/lib|Cellar/[^/]+/[^/]+/lib)/.*\\.dylib$")',
      );
      binaryReadRules.push('  (subpath "/opt/homebrew/etc/openssl@3")');
      binaryReadRules.push('  (subpath "/opt/homebrew/etc/openssl@4")');
    }
  }

  const uniqueExecLiterals = uniqueStrings(execLiterals);
  const uniqueBinaryReadRules = uniqueStrings(binaryReadRules);
  const readOnlyConfigRules = resolveOfficialCliReadOnlyConfigRules(
    params.client,
    homeSubpaths,
  );

  // Validate allowedProxyPort (MUST NOT be a denied PG port!)
  const validProxyPort =
    params.allowedProxyPort !== undefined &&
    params.allowedProxyPort !== null &&
    Number.isInteger(params.allowedProxyPort) &&
    params.allowedProxyPort > 0 &&
    params.allowedProxyPort <= 65535 &&
    !deniedPgPorts.includes(params.allowedProxyPort)
      ? params.allowedProxyPort
      : null;

  const networkAllowSection = validProxyPort
    ? `;; Controlled per-run egress proxy ONLY (ZERO direct *:443, ZERO *:53, ZERO localhost:* outbound!)
(allow network-outbound (remote tcp "localhost:${validProxyPort}"))`
    : `;; No controlled egress proxy port attached -> ZERO network-outbound allowed
(deny network*)`;

  const embeddedBindSection = `;; Strictly zero-relaxation: ZERO network-bind and ZERO network-inbound permitted
(deny network-bind)
(deny network-inbound)`;

  const machServices = [
    '  (global-name "com.apple.system.logger")',
    '  (global-name "com.apple.SystemConfiguration.configd")',
    '  (global-name "com.apple.trustd.agent")',
    '  (global-name "com.apple.CoreServices.coreservicesd")',
    '  (global-name "com.apple.distributed_notifications@Uv3")',
    '  (global-name "com.apple.cfprefsd.agent")',
    '  (global-name "com.apple.cfprefsd.daemon")',
  ];

  const pgNetworkDenyRules = deniedPgPorts
    .flatMap((port) => [
      `  (remote ip "localhost:${port}")`,
      `  (remote tcp "localhost:${port}")`,
      `  (remote tcp "*:${port}")`,
    ])
    .concat(
      deniedPgSocketPaths.map(
        (sockPath) => `  (remote unix-socket (path-literal "${sockPath}"))`,
      ),
    );

  const readOnlyAllowEntries = [
    ...uniqueBinaryReadRules,
    ...readOnlyConfigRules,
  ];

  return `(version 1)
(deny default)

;; ${OFFICIAL_CLI_BYOS_PROFILE_NAME}: Strictly Zero-Relaxation Official CLI BYOS Sandbox (${params.client})
(allow process-exec
${uniqueExecLiterals.join('\n')})
(allow process-fork)
(allow process-info* (target self))
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow ipc-posix-shm*)

;; Scoped macOS system mach services only (ZERO SecurityServer / securityd.xpc)
(allow mach-lookup
${machServices.join('\n')})

;; Minimal macOS system runtime read-only access (no /opt/homebrew blanket, no host home, no host /tmp)
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  (subpath "/usr/lib")
  (subpath "/usr/share")
  (subpath "/System/Library")
  (subpath "/Library/Preferences")
  (subpath "/private/etc")
  (subpath "/etc")
  (subpath "/private/var/db")
  (subpath "/dev"))

;; Explicit defense-in-depth deny on host /tmp and host real HOME BEFORE allowlists
(deny file-read* file-write*
  (subpath "/tmp")
  (subpath "/private/tmp")
${homeSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})

;; Exact verified CLI binary & strictly READ-ONLY minimal official auth metadata (ZERO write to real HOME or Keychains!)
(allow file-read*
${readOnlyAllowEntries.join('\n')})

;; Read + write allowed ONLY inside the run's exclusive taskScratchDir (including isolated HOME/TMPDIR) & /dev/null
(allow file-read* file-write*
  (literal "/dev/null")
  (literal "/dev/tty")
${workSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})

${networkAllowSection}
${embeddedBindSection}

;; FINAL NON-OVERRIDABLE HARD DENIES (last-match-wins):
;; Block PostgreSQL loopback (Seatbelt "localhost" covers both 127.0.0.1 and ::1) & PG Unix sockets
(deny network-outbound
${pgNetworkDenyRules.join('\n')})

;; Block ~/.ssh, ~/.config/opcorbit-harness, ~/.aws, ~/.kube, PG Unix sockets & unauthorized opportunity/project dirs
(deny file-read* file-write*
${deniedSensitivePaths.map((p) => `  (subpath "${p}")`).join('\n')}
${deniedPgSocketPaths.map((p) => `  (literal "${p}")`).join('\n')})
`;
}

/**
 * Builds the strictly zero-relaxation `official_cli_byos` sandbox plan.
 */
export function buildOfficialCliByosSandboxPlan(
  options: OfficialCliByosSandboxOptions,
): OfficialCliByosSandboxPlan {
  const targetPlatform = options.platform ?? process.platform;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const deniedSensitivePaths = resolveSensitivePaths(
    homeDir,
    options.extraDeniedReadPaths,
  );
  const deniedPgPorts = normalizeDeniedPgPorts(options.deniedPgPorts);
  const deniedPgSocketPaths = uniqueStrings(
    deniedPgPorts.flatMap((port) => [
      `/tmp/.s.PGSQL.${port}`,
      `/private/tmp/.s.PGSQL.${port}`,
    ]),
  );
  const sandboxCompatFlags: readonly OfficialCliSandboxCompatFlag[] = [];

  if (targetPlatform !== 'darwin') {
    return {
      supported: false,
      failClosed: true,
      platform: targetPlatform,
      profileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxExecPath: null,
      seatbeltProfileText: null,
      seatbeltProfileDigest: null,
      deniedSensitivePaths,
      deniedPgPorts,
      deniedPgSocketPaths,
      allowedProxyPort: null,
      sandboxCompatFlags,
      reason: `official_cli_byos Seatbelt allowlist sandbox is only supported on macOS (current platform="${targetPlatform}"); failing closed`,
    };
  }

  const sandboxExecPath = '/usr/bin/sandbox-exec';
  if (process.platform === 'darwin' && !fs.existsSync(sandboxExecPath)) {
    return {
      supported: false,
      failClosed: true,
      platform: targetPlatform,
      profileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
      sandboxExecPath: null,
      seatbeltProfileText: null,
      seatbeltProfileDigest: null,
      deniedSensitivePaths,
      deniedPgPorts,
      deniedPgSocketPaths,
      allowedProxyPort: null,
      sandboxCompatFlags,
      reason: `macOS Seatbelt binary missing at ${sandboxExecPath}; failing closed`,
    };
  }

  const seatbeltProfileText = generateDarwinOfficialCliByosSeatbeltProfile({
    client: options.client,
    isolatedWorkDir: options.isolatedWorkDir,
    homeDir,
    cliBinaryPath: options.cliBinaryPath,
    extraDeniedReadPaths: options.extraDeniedReadPaths,
    deniedPgPorts,
    allowedProxyPort: options.allowedProxyPort,
  });

  return {
    supported: true,
    failClosed: false,
    platform: targetPlatform,
    profileName: OFFICIAL_CLI_BYOS_PROFILE_NAME,
    sandboxExecPath,
    seatbeltProfileText,
    seatbeltProfileDigest: sha256Hex(seatbeltProfileText),
    deniedSensitivePaths,
    deniedPgPorts,
    deniedPgSocketPaths,
    allowedProxyPort: options.allowedProxyPort ?? null,
    sandboxCompatFlags,
    reason: null,
  };
}

/**
 * P0-B: Strict `(deny default)` minimal-allowlist macOS Seatbelt profile for BYOS
 * subscription CLI delegation (`protocol.ts`).
 * - Default mode (`allowOfficialCliRuntime: false`): unchanged strict deny-all network &
 *   deny-fork profile restricting writes strictly to `isolatedWorkDir`.
 * - Explicit `allowOfficialCliRuntime: true`: delegates to the dedicated zero-relaxation
 *   `official_cli_byos` allowlist profile.
 */
export function generateDarwinByosSeatbeltProfile(params: {
  isolatedWorkDir: string;
  homeDir?: string;
  cliBinaryPath?: string;
  extraDeniedReadPaths?: readonly string[];
  allowByosOutbound?: boolean;
  allowOfficialCliRuntime?: boolean;
  client?: OfficialCliByosClient;
  deniedPgPorts?: readonly number[];
  allowedProxyPort?: number | null;
}): string {
  if (params.allowOfficialCliRuntime) {
    return generateDarwinOfficialCliByosSeatbeltProfile({
      client: params.client ?? 'codex',
      isolatedWorkDir: params.isolatedWorkDir,
      homeDir: params.homeDir,
      cliBinaryPath: params.cliBinaryPath,
      extraDeniedReadPaths: params.extraDeniedReadPaths,
      deniedPgPorts: params.deniedPgPorts,
      allowedProxyPort: params.allowedProxyPort,
    });
  }

  const workRaw = assertSafePath(
    path.resolve(params.isolatedWorkDir),
    'isolatedWorkDir',
  );
  const workReal = assertSafePath(
    resolveRealPathIfExists(workRaw),
    'isolatedWorkDir(realpath)',
  );
  const workSubpaths = uniqueStrings([workRaw, workReal]);
  const homeDir = assertSafePath(
    path.resolve(params.homeDir ?? os.homedir()),
    'homeDir',
  );
  const homeReal = assertSafePath(
    resolveRealPathIfExists(homeDir),
    'homeDir(realpath)',
  );
  const homeSubpaths = uniqueStrings([homeDir, homeReal]);

  const deniedSensitivePaths = resolveSensitivePaths(
    homeDir,
    params.extraDeniedReadPaths,
  ).map((p) => assertSafePath(p, 'deniedSensitivePath'));

  const nodeReal = assertSafePath(
    resolveRealPathIfExists(process.execPath),
    'nodeRealPath',
  );

  const execAllowEntries: string[] = [];
  if (params.cliBinaryPath && params.cliBinaryPath.trim().length > 0) {
    const cliAbs = assertSafePath(
      path.resolve(params.cliBinaryPath),
      'cliBinaryPath',
    );
    const cliReal = assertSafePath(
      resolveRealPathIfExists(cliAbs),
      'cliBinaryPath(realpath)',
    );
    for (const p of uniqueStrings([cliAbs, cliReal])) {
      execAllowEntries.push(`  (literal "${p}")`);
    }
  } else {
    execAllowEntries.push(`  (literal "${nodeReal}")`);
    execAllowEntries.push('  (subpath "/opt/homebrew/Cellar")');
    execAllowEntries.push('  (subpath "/opt/homebrew/opt")');
    execAllowEntries.push('  (subpath "/opt/homebrew/bin")');
  }

  const networkSection = params.allowByosOutbound
    ? `;; Controlled BYOS provider HTTPS outbound only; strictly deny loopback & Unix sockets
(allow network-outbound (remote tcp "*:443"))
(deny network-outbound (remote ip "localhost:*"))
(deny network-outbound (remote ip "127.0.0.1:*"))
(deny network-outbound (remote ip "::1:*"))
(deny network-outbound (remote unix-socket))`
    : `;; Strict deny-all network (no outbound, no loopback PG 18, no Unix sockets)
(deny network*)`;

  return `(version 1)
(deny default)

;; P0-B Strict BYOS Seatbelt: allow executing ONLY the explicit target CLI binary
(allow process-exec
${execAllowEntries.join('\n')})
(deny process-fork)
(allow process-info* (target self))
(allow signal (target self))

;; Minimal macOS / Homebrew runtime read-only access (no host home, no host /tmp)
(allow sysctl-read)
(allow mach-lookup
  (global-name "com.apple.system.logger")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.SystemConfiguration.configd"))
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  (subpath "/usr/lib")
  (subpath "/usr/share/icu")
  (subpath "/System/Library")
  (subpath "/Library/Preferences")
  (subpath "/private/var/db")
  (subpath "/dev")
  (subpath "/opt/homebrew/Cellar")
  (subpath "/opt/homebrew/opt")
  (subpath "/opt/homebrew/lib")
  (subpath "/opt/homebrew/bin")
  (subpath "/opt/homebrew/etc/openssl@3")
  (subpath "/opt/homebrew/etc/openssl@4"))

;; Explicit defense-in-depth deny on host /tmp and host home BEFORE workspace allowlist
(deny file-read*
  (subpath "/tmp")
  (subpath "/private/tmp")
${homeSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})

;; Read + write allowed ONLY inside the run's exclusive BYOS workspace & /dev/null
(allow file-read* file-write*
  (literal "/dev/null")
  (literal "/dev/tty")
${workSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})

;; Final non-overridable deny on host secrets (~/.ssh, ~/.config/opcorbit-harness, ~/.aws, ~/.kube)
(deny file-read* file-write*
${deniedSensitivePaths.map((p) => `  (subpath "${p}")`).join('\n')})

${networkSection}
`;
}

export function generateDarwinSeatbeltProfile(params: {
  nodeRealPath: string;
  exclusiveTmpDir: string;
  readableEntryPaths?: readonly string[];
  deniedSensitivePaths: readonly string[];
}): string {
  const nodeReal = assertSafePath(params.nodeRealPath, 'nodeRealPath');
  const tmpRaw = assertSafePath(
    path.resolve(params.exclusiveTmpDir),
    'exclusiveTmpDir',
  );
  const tmpReal = assertSafePath(
    resolveRealPathIfExists(tmpRaw),
    'exclusiveTmpDir(realpath)',
  );

  const tmpSubpaths = uniqueStrings([tmpRaw, tmpReal]);
  const readableLiterals: string[] = [];
  for (const entry of params.readableEntryPaths ?? []) {
    const abs = assertSafePath(path.resolve(entry), 'readableEntryPath');
    const real = assertSafePath(
      resolveRealPathIfExists(abs),
      'readableEntryPath(realpath)',
    );
    readableLiterals.push(abs);
    if (real !== abs) readableLiterals.push(real);
  }
  const uniqueReadable = uniqueStrings(readableLiterals);

  const deniedSubpaths = params.deniedSensitivePaths.map((p) =>
    assertSafePath(p, 'deniedSensitivePath'),
  );

  const readableSection =
    uniqueReadable.length > 0
      ? `\n;; Explicit read-only worker script entry points\n(allow file-read*\n${uniqueReadable
          .map((p) => `  (literal "${p}")`)
          .join('\n')})\n`
      : '';

  return `(version 1)
(deny default)

;; G01 Hard Sandbox: allow launching ONLY the resolved Node 24 binary; deny post-init fork/exec
(allow process-exec (literal "${nodeReal}"))
(deny process-fork)

;; Minimal macOS / Homebrew Node 24 runtime read-only access
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.logger"))
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  (subpath "/usr/lib")
  (subpath "/System/Library")
  (subpath "/Library/Preferences")
  (subpath "/private/var/db")
  (subpath "/dev")
  (subpath "/opt/homebrew/Cellar")
  (subpath "/opt/homebrew/opt")
  (subpath "/opt/homebrew/lib")
  (subpath "/opt/homebrew/etc/openssl@3")
  (subpath "/opt/homebrew/etc/openssl@4"))
${readableSection}
;; Exclusive per-Run temp directory (read + write)
(allow file-read* file-write*
${tmpSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})

;; Strict deny-all network (outbound TCP/UDP, 127.0.0.1, ::1, Unix domain sockets)
(deny network*)

;; Explicit defense-in-depth deny on host sensitive credential & config paths
(deny file-read*
${deniedSubpaths.map((p) => `  (subpath "${p}")`).join('\n')})
`;
}

export function buildDarwinSandboxSpec(
  options: SandboxProfileOptions,
): DarwinSandboxSpec {
  const sandboxExecPath = '/usr/bin/sandbox-exec';
  if (process.platform === 'darwin' && !fs.existsSync(sandboxExecPath)) {
    throw new SandboxUnsupportedError(
      'darwin',
      `macOS hard sandbox binary missing at ${sandboxExecPath}; failing closed`,
    );
  }

  const nodePath = options.nodeExecutablePath ?? process.execPath;
  const nodeRealPath = resolveRealPathIfExists(nodePath);
  const homeDir = options.homeDir ?? os.homedir();
  const deniedSensitivePaths = resolveSensitivePaths(
    homeDir,
    options.extraDeniedReadPaths,
  );
  const exclusiveTmpDir = path.resolve(options.exclusiveTmpDir);

  const seatbeltProfileText = generateDarwinSeatbeltProfile({
    nodeRealPath,
    exclusiveTmpDir,
    readableEntryPaths: options.readableEntryPaths,
    deniedSensitivePaths,
  });

  const profile = OsSandboxProfileSchema.parse({
    platform: 'darwin',
    mechanism: 'seatbelt_profile',
    lowPrivOsUser: resolveLowPrivOsUser(options.lowPrivOsUser),
    exclusiveTmpDir,
    denyAllNetwork: true,
    denyLoopback: true,
    denyUnixSockets: true,
    ipcTransport: 'inherited_anonymous_socketpair',
    denyForkExecPostInit: true,
    pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true,
    hostSensitiveFileReadProbeBlocked: true,
    prewarmProvenNeverDispatched: options.prewarmProvenNeverDispatched ?? false,
    seatbeltProfileDigest: sha256Hex(seatbeltProfileText),
    pipeEofSelfExit: true,
  });

  if (profile.platform !== 'darwin') {
    throw new SandboxUnsupportedError('darwin', 'Unexpected profile platform');
  }

  return {
    platform: 'darwin',
    profile,
    seatbeltProfileText,
    sandboxExecPath,
    nodeRealPath,
    deniedSensitivePaths,
  };
}

export function buildLinuxCgroupSeccompHelperScript(params: {
  exclusiveTmpDir: string;
  lowPrivOsUser: string;
  maxMemoryMb: number;
  maxPids: number;
  deniedSyscalls: readonly string[];
}): string {
  assertSafePath(params.exclusiveTmpDir, 'exclusiveTmpDir');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  // P1-2: Real executable SECCOMP_MODE_FILTER BPF + PR_SET_PDEATHSIG(SIGKILL) + cgroup v2 runner
  return buildLinuxSeccompProbeShellScript({
    arch,
    maxMemoryMb: params.maxMemoryMb,
    maxPids: params.maxPids,
    hostAlias: `linux-${params.lowPrivOsUser}`,
  });
}

export function buildLinuxSandboxSpec(
  options: SandboxProfileOptions,
): LinuxSandboxSpec {
  const exclusiveTmpDir = path.resolve(options.exclusiveTmpDir);
  const lowPrivOsUser = resolveLowPrivOsUser(options.lowPrivOsUser);
  const maxMemoryMb = options.cgroupMaxMemoryMb ?? 512;
  const maxPids = options.cgroupMaxPids ?? 32;

  const profile = OsSandboxProfileSchema.parse({
    platform: 'linux',
    mechanism: 'seccomp_bpf',
    lowPrivOsUser,
    exclusiveTmpDir,
    denyAllNetwork: true,
    denyLoopback: true,
    denyUnixSockets: true,
    ipcTransport: 'inherited_anonymous_socketpair',
    denyForkExecPostInit: true,
    pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true,
    hostSensitiveFileReadProbeBlocked: true,
    prewarmProvenNeverDispatched: options.prewarmProvenNeverDispatched ?? false,
    deniedSyscalls: [...LINUX_DENIED_SYSCALLS],
    allowCloneThread: true,
    prSetPdeathsig: true,
    cgroupV2Enabled: true,
    cgroupMaxMemoryMb: maxMemoryMb,
  });

  if (profile.platform !== 'linux') {
    throw new SandboxUnsupportedError('linux', 'Unexpected profile platform');
  }

  return {
    platform: 'linux',
    profile,
    seccompPolicy: {
      defaultAction: 'SCMP_ACT_ERRNO_EPERM',
      explicitlyDeniedSyscalls: [...LINUX_DENIED_SYSCALLS],
      conditionalAllows: [
        {
          syscall: 'clone',
          action: 'SCMP_ACT_ALLOW_IF_CLONE_THREAD',
          condition: '(arg0 & CLONE_THREAD) == CLONE_THREAD',
        },
      ],
      prSetPdeathsig: 'SIGKILL',
    },
    cgroupV2: {
      enabled: true,
      maxMemoryMb,
      maxPids,
      controllerPathTemplate: '/sys/fs/cgroup/opcorbit-run-<runId>',
    },
    wsl2VerificationHelperScript: buildLinuxCgroupSeccompHelperScript({
      exclusiveTmpDir,
      lowPrivOsUser,
      maxMemoryMb,
      maxPids,
      deniedSyscalls: LINUX_DENIED_SYSCALLS,
    }),
  };
}

export function buildWindowsAppContainerLauncherSpec(params: {
  exclusiveTmpDir: string;
  profileName: string;
}): string {
  assertSafePath(params.exclusiveTmpDir, 'exclusiveTmpDir');
  // P1-2: Real executable Win32 CreateJobObjectW + CreateAppContainerProfile + CreateProcessW driver
  return buildWindowsG01ProbeDriverPs1(`win32-${params.profileName}`);
}

export function buildWindowsSandboxSpec(
  options: SandboxProfileOptions,
): WindowsSandboxSpec {
  const exclusiveTmpDir = path.resolve(options.exclusiveTmpDir);
  const lowPrivOsUser = resolveLowPrivOsUser(options.lowPrivOsUser);
  const homeDir = options.homeDir ?? os.homedir();
  const deniedSensitivePaths = resolveSensitivePaths(
    homeDir,
    options.extraDeniedReadPaths,
  );
  const profileName = `opcorbit.sandbox.${sha256Hex(exclusiveTmpDir).slice(0, 12)}`;

  const profile = OsSandboxProfileSchema.parse({
    platform: 'win32',
    mechanism: 'job_object_appcontainer',
    lowPrivOsUser,
    exclusiveTmpDir,
    denyAllNetwork: true,
    denyLoopback: true,
    denyUnixSockets: true,
    ipcTransport: 'inherited_anonymous_socketpair',
    denyForkExecPostInit: true,
    pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true,
    hostSensitiveFileReadProbeBlocked: true,
    prewarmProvenNeverDispatched: options.prewarmProvenNeverDispatched ?? false,
    jobActiveProcessLimit: 1,
    killOnJobClose: true,
    appContainerIsolation: true,
  });

  if (profile.platform !== 'win32') {
    throw new SandboxUnsupportedError('win32', 'Unexpected profile platform');
  }

  return {
    platform: 'win32',
    profile,
    jobObject: {
      limitFlags: [
        'JOB_OBJECT_LIMIT_ACTIVE_PROCESS',
        'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE',
      ],
      activeProcessLimit: 1,
      killOnJobClose: true,
    },
    appContainer: {
      profileName,
      restrictedSid: true,
      networkCapabilities: [],
      allowedWritePaths: [exclusiveTmpDir],
      deniedSensitivePaths,
    },
    win11LauncherScript: buildWindowsAppContainerLauncherSpec({
      exclusiveTmpDir,
      profileName,
    }),
  };
}

/**
 * Builds the OS-native hard sandbox specification for the requested platform.
 * Fails closed (`SandboxUnsupportedError`) if the platform cannot enforce hard OS isolation.
 */
export function buildSandboxProfileSpec(
  options: SandboxProfileOptions,
): PlatformSandboxSpec {
  const targetPlatform = options.platform ?? process.platform;
  switch (targetPlatform) {
    case 'darwin':
      return buildDarwinSandboxSpec(options);
    case 'linux':
      return buildLinuxSandboxSpec(options);
    case 'win32':
      return buildWindowsSandboxSpec(options);
    default:
      throw new SandboxUnsupportedError(
        targetPlatform,
        `Hard OS sandbox is unsupported on platform "${targetPlatform}"; automatic execution disabled (fail-closed)`,
      );
  }
}

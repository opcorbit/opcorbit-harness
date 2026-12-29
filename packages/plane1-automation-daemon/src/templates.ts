import { PLANE1, TemplateSanitizationError } from './types.js';

export interface LaunchdPlistOptions {
  /** Reverse-DNS label, e.g. `com.opcorbit.plane1.automation-daemon`. */
  readonly label?: string;
  /** Sanitized absolute path to Node 24 binary, e.g. `/opt/opcorbit/bin/node`. */
  readonly nodeBinaryPath?: string;
  /** Sanitized absolute path to daemon entry script. */
  readonly entryScriptPath?: string;
  /** Sanitized working directory path. */
  readonly workingDirectory?: string;
  /** Sanitized stdout log path. */
  readonly stdoutLogPath?: string;
  /** Sanitized stderr log path. */
  readonly stderrLogPath?: string;
  /** Loopback health probe port (default 18410). */
  readonly healthPort?: number;
  /** Loopback inbound webhook gateway port (default 18411). */
  readonly gatewayPort?: number;
  /** IANA timezone for scheduler runtime (default Asia/Shanghai). */
  readonly timezone?: string;
  /** Graceful SIGTERM timeout in seconds before launchd sends SIGKILL (default 30). */
  readonly exitTimeOutSeconds?: number;
  /** Minimum restart backoff interval in seconds (default 10). */
  readonly throttleIntervalSeconds?: number;
  /** Additional non-secret environment variables. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface TunnelTemplateOptions {
  /** Public placeholder hostname, e.g. `hooks.example.com`. */
  readonly publicHostname?: string;
  /** Loopback gateway port bound exclusively on `127.0.0.1`. */
  readonly localGatewayPort?: number;
  /** Allowed webhook path prefix (default `/webhooks`). */
  readonly pathPrefix?: string;
  /** Placeholder tunnel identifier for Cloudflare Tunnel YAML. */
  readonly tunnelIdPlaceholder?: string;
}

const FORBIDDEN_HOME_PREFIXES = [
  ['', 'users', ''].join('/'),
  ['', 'home', ''].join('/'),
];

const WINDOWS_HOME_PATTERN = new RegExp(
  '^[a-z]:\\\\' + 'users\\\\',
  'i',
);

const IPV4_CANDIDATE_PATTERN = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;

const SECRET_LIKE_ENV_KEY_PATTERN =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|WEBHOOK_URL)/i;

function hasForbiddenPersonalPath(value: string): boolean {
  const lower = value.toLowerCase();
  if (FORBIDDEN_HOME_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  return WINDOWS_HOME_PATTERN.test(lower);
}

/**
 * Detects RFC1918 private LAN and RFC6598 shared-address-space IPv4 ranges via
 * numeric octet inspection while permitting loopback 127.0.0.1.
 */
function containsPrivateIpv4(value: string): boolean {
  for (const match of value.matchAll(IPV4_CANDIDATE_PATTERN)) {
    const a = Number.parseInt(match[1]!, 10);
    const b = Number.parseInt(match[2]!, 10);
    const c = Number.parseInt(match[3]!, 10);
    const d = Number.parseInt(match[4]!, 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) {
      continue;
    }
    const isRfc1918 =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
    const isCgnat = a === 100 && b >= 64 && b <= 127;
    if (isRfc1918 || isCgnat) {
      return true;
    }
  }
  return false;
}

function assertSanitizedPath(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/')) {
    throw new TemplateSanitizationError(
      `${fieldName} must be a POSIX absolute path, got "${value}"`,
    );
  }
  if (hasForbiddenPersonalPath(trimmed)) {
    throw new TemplateSanitizationError(
      `${fieldName} must not contain personal user directory paths (got "${value}")`,
    );
  }
  if (containsPrivateIpv4(trimmed)) {
    throw new TemplateSanitizationError(
      `${fieldName} must not embed private network IP addresses`,
    );
  }
  return trimmed;
}

function assertSanitizedHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  if (
    trimmed.length === 0 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(trimmed)
  ) {
    throw new TemplateSanitizationError(
      `Invalid sanitized hostname: "${hostname}"`,
    );
  }
  if (containsPrivateIpv4(trimmed)) {
    throw new TemplateSanitizationError(
      `Hostname must not contain private IP addresses: "${hostname}"`,
    );
  }
  return trimmed;
}

function assertValidPort(port: number, fieldName: string): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new TemplateSanitizationError(
      `${fieldName} must be an unprivileged TCP port in 1024..65535, got ${port}`,
    );
  }
  return port;
}

function escapeXml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Pure string generator for a sanitized macOS launchd plist.
 * NEVER touches disk or ~/Library/LaunchAgents.
 */
export function generateLaunchdPlist(options: LaunchdPlistOptions = {}): string {
  const label = (
    options.label ?? 'com.opcorbit.plane1.automation-daemon'
  ).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(label)) {
    throw new TemplateSanitizationError(`Invalid launchd label: "${label}"`);
  }

  const nodeBinaryPath = assertSanitizedPath(
    options.nodeBinaryPath ?? '/opt/opcorbit/bin/node',
    'nodeBinaryPath',
  );
  const entryScriptPath = assertSanitizedPath(
    options.entryScriptPath ??
      '/opt/opcorbit/harness/packages/plane1-automation-daemon/dist/cli.js',
    'entryScriptPath',
  );
  const workingDirectory = assertSanitizedPath(
    options.workingDirectory ?? '/opt/opcorbit/harness',
    'workingDirectory',
  );
  const stdoutLogPath = assertSanitizedPath(
    options.stdoutLogPath ?? '/var/log/opcorbit/plane1-daemon.out.log',
    'stdoutLogPath',
  );
  const stderrLogPath = assertSanitizedPath(
    options.stderrLogPath ?? '/var/log/opcorbit/plane1-daemon.err.log',
    'stderrLogPath',
  );

  const healthPort = assertValidPort(options.healthPort ?? 18410, 'healthPort');
  const gatewayPort = assertValidPort(
    options.gatewayPort ?? 18411,
    'gatewayPort',
  );
  const timezone = (options.timezone ?? 'Asia/Shanghai').trim();
  const exitTimeOutSeconds = Math.max(
    5,
    Math.trunc(options.exitTimeOutSeconds ?? 30),
  );
  const throttleIntervalSeconds = Math.max(
    1,
    Math.trunc(options.throttleIntervalSeconds ?? 10),
  );

  const envVars: Record<string, string> = {
    NODE_ENV: 'production',
    TZ: timezone,
    OPCORBIT_PLANE: PLANE1,
    OPCORBIT_HEALTH_HOST: '127.0.0.1',
    OPCORBIT_HEALTH_PORT: String(healthPort),
    OPCORBIT_GATEWAY_HOST: '127.0.0.1',
    OPCORBIT_GATEWAY_PORT: String(gatewayPort),
  };

  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (SECRET_LIKE_ENV_KEY_PATTERN.test(key)) {
        throw new TemplateSanitizationError(
          `Refusing to inline secret-like env key "${key}" into launchd plist; inject via OS keychain or secret manager at runtime`,
        );
      }
      if (hasForbiddenPersonalPath(val) || containsPrivateIpv4(val)) {
        throw new TemplateSanitizationError(
          `Refusing to inline personal path or private IP in env key "${key}"`,
        );
      }
      envVars[key] = val;
    }
  }

  const envEntries = Object.entries(envVars)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, v]) =>
        `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`,
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodeBinaryPath)}</string>`,
    `    <string>${escapeXml(entryScriptPath)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(workingDirectory)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    `  <integer>${throttleIntervalSeconds}</integer>`,
    '  <key>ExitTimeOut</key>',
    `  <integer>${exitTimeOutSeconds}</integer>`,
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutLogPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrLogPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envEntries,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Generates a sanitized Tailscale Funnel zero-public-bind reverse-proxy
 * configuration forwarding HTTPS webhook paths strictly to `127.0.0.1:<port>`.
 */
export function generateTailscaleFunnelTemplate(
  options: TunnelTemplateOptions = {},
): string {
  const hostname = assertSanitizedHostname(
    options.publicHostname ?? 'plane1-hooks.example.ts.net',
  );
  const localPort = assertValidPort(
    options.localGatewayPort ?? 18411,
    'localGatewayPort',
  );
  const pathPrefix = (options.pathPrefix ?? '/webhooks').trim();
  if (!pathPrefix.startsWith('/')) {
    throw new TemplateSanitizationError(
      `pathPrefix must start with "/", got "${pathPrefix}"`,
    );
  }

  const config = {
    plane: PLANE1,
    exposureMode: 'tailscale_funnel_loopback_only',
    bindInvariant: '127.0.0.1',
    publicEndpoint: `https://${hostname}${pathPrefix}`,
    AllowFunnel: {
      [`${hostname}:443`]: true,
    },
    Web: {
      [`${hostname}:443`]: {
        Handlers: {
          [pathPrefix]: {
            Proxy: `http://127.0.0.1:${localPort}${pathPrefix}`,
          },
        },
      },
    },
    cliExample: `tailscale funnel --bg --set-path=${pathPrefix} http://127.0.0.1:${localPort}${pathPrefix}`,
  };

  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Generates a sanitized Cloudflare Tunnel (`cloudflared`) ingress YAML template
 * exposing ONLY configured webhook paths backed by `http://127.0.0.1:<port>`.
 */
export function generateCloudflareTunnelTemplate(
  options: TunnelTemplateOptions = {},
): string {
  const hostname = assertSanitizedHostname(
    options.publicHostname ?? 'plane1-hooks.example.com',
  );
  const localPort = assertValidPort(
    options.localGatewayPort ?? 18411,
    'localGatewayPort',
  );
  const pathPrefix = (options.pathPrefix ?? '/webhooks').trim();
  if (!pathPrefix.startsWith('/')) {
    throw new TemplateSanitizationError(
      `pathPrefix must start with "/", got "${pathPrefix}"`,
    );
  }
  const tunnelId = (
    options.tunnelIdPlaceholder ?? '00000000-0000-0000-0000-000000000000'
  ).trim();

  return [
    '# OpcOrbit Plane 1 Zero-Public-Bind Cloudflare Tunnel Ingress Template',
    '# Backend gateway MUST listen exclusively on 127.0.0.1 (never 0.0.0.0).',
    `tunnel: ${tunnelId}`,
    'credentials-file: /etc/cloudflared/plane1-tunnel-credentials.json',
    'ingress:',
    `  - hostname: ${hostname}`,
    `    path: ^${pathPrefix}/(github|alerts)$`,
    `    service: http://127.0.0.1:${localPort}`,
    '    originRequest:',
    '      connectTimeout: 5s',
    '      noHappyEyeballs: true',
    '  - service: http_status:404',
    '',
  ].join('\n');
}

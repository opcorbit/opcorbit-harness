/**
 * Next.js Node.js Runtime Instrumentation Hook (P0-A):
 * Automatically boots the out-of-event-loop `worker_threads` revocation control plane
 * (`SharedArrayBuffer` epochs + live heartbeat) on server startup so `/api/v1` and
 * `/control/v1/*` always share live atomic revocation state without manual bootstrapping.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    return;
  }

  const [{ ensureControlPlaneStarted }, { getRuntimeState }] = await Promise.all([
    import('@/http/integrated-adapters'),
    import('@/http/runtime-state'),
  ]);

  const rawPort = process.env.OPCORBIT_CONTROL_PORT?.trim();
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 0;
  const bindPort =
    Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
      ? parsedPort
      : 0;

  const controlDatabaseUrl =
    process.env.OPCORBIT_CONTROL_DATABASE_URL?.trim() ||
    (process.env.NODE_ENV === 'test'
      ? process.env.CONTROL_DATABASE_URL_TEST?.trim()
      : process.env.CONTROL_DATABASE_URL?.trim()) ||
    undefined;

  await ensureControlPlaneStarted({
    bindHost: process.env.OPCORBIT_CONTROL_HOST?.trim() || '127.0.0.1',
    bindPort,
    socketPath: process.env.OPCORBIT_CONTROL_SOCKET?.trim() || undefined,
    controlAuthToken: process.env.OPCORBIT_CONTROL_TOKEN?.trim() || undefined,
    controlDatabaseUrl,
    heartbeatIntervalMs: 40,
    defaultMaxHeartbeatAgeMs: 1500,
    registerAsActive: true,
  });

  // Prime RuntimeState singleton with the integrated control-plane adapter
  getRuntimeState();
}

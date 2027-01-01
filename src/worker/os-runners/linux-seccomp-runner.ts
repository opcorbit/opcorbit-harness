import { spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { z } from 'zod';
import {
  OsSandboxProfileSchema,
  type OsSandboxProfile,
} from '@contracts/executor-ipc';
import {
  SandboxEvidenceMetadataFields, assertLiveHostSandboxEvidence, attachSandboxEvidenceSuperRefine,
  mintLiveHostEvidenceInternal, normalizeSandboxArch, sealStaticFixtureEvidenceInternal,
} from '../sandbox-evidence';
import { SandboxUnsupportedError } from '../sandbox-profiles';

/**
 * Standalone Reusable Executable Module — Linux Hard Sandbox Runner (`G01` / P1-2).
 * Designed for direct integration into `src/worker/sandbox-runner.ts` by the subsequent hardening slot:
 * - Installs real kernel `SECCOMP_MODE_FILTER` BPF rules (`AUDIT_ARCH_AARCH64` / `AUDIT_ARCH_X86_64`)
 *   explicitly denying `io_uring_setup`, `socket`, `connect`, `bind`, `listen`, `accept`, `accept4`,
 *   `sendto`, `recvfrom`, `execve`, `execveat`, and non-thread `clone`/`fork`/`vfork` with `EPERM`,
 *   while allowing `clone` ONLY when `(arg0 & CLONE_THREAD) == CLONE_THREAD` (with `clone3 -> ENOSYS`
 *   so glibc `pthread_create` cleanly falls back to `clone(CLONE_THREAD)`).
 * - Arms `PR_SET_PDEATHSIG(SIGKILL)` and verifies orphan termination live.
 * - Attaches worker to an exclusive `cgroup v2` leaf (`memory.max`, `pids.max`).
 * - Drops privileges to low-privilege OS user (`nobody`, uid/gid 65534).
 * - Uses inherited anonymous `socketpair(AF_UNIX, SOCK_STREAM)` as the sole IPC channel.
 * - Pre-creates & parent-verifies live host secret file, live listening loopback TCP server,
 *   and live listening mode-0666 AF_UNIX socket BEFORE sandboxing to prevent ENOENT/ECONNREFUSED false-greens.
 */

export type SupportedLinuxArch = 'aarch64' | 'x86_64';

export interface LinuxSandboxRunnerOptions {
  arch?: SupportedLinuxArch;
  maxMemoryMb?: number;
  maxPids?: number;
  lowPrivUid?: number;
  lowPrivGid?: number;
}

type Delegation = { directory: string; group: string } | null;
const unsupported = (message: string) => new SandboxUnsupportedError('linux', message);
const read = (file: string) => fs.readFileSync(file, 'utf8').trimEnd();
const membership = (text: string) => text.split('\n').find(line => line.startsWith('0::'))?.slice(3);

function writable(directory: string) {
  try {
    fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (error) {
    if (['EACCES', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

// A service may live in a populated child of its delegated subtree. Check its ancestors
// up to the mount root. Never change the parent's controllers or move the host.
export function linuxDelegation(uid: number, cgroups: string, mounts: string,
  canWrite = writable, controllers = (dir: string) => read(path.join(dir, 'cgroup.subtree_control')),
): Delegation {
  const current = membership(cgroups);
  let required = uid === 0;
  const decode = (s: string) => s.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  for (const line of mounts.split('\n').filter(line => line.includes(' - cgroup2 '))) {
    const fields = line.split(' ');
    const root = decode(fields[3]!);
    const mount = decode(fields[4]!);
    if (!current?.startsWith('/') || path.normalize(current) !== current) throw unsupported('Invalid cgroup membership');
    const relative = path.relative(root, current);
    if (relative.startsWith('..')) continue;
    let directory = path.join(mount, relative);
    for (;;) {
      if (canWrite(directory)) {
        required = true;
        const enabled = controllers(directory).split(/\s+/);
        if (enabled.includes('memory') && enabled.includes('pids')) {
          return { directory, group: path.join(root, path.relative(mount, directory)) };
        }
      }
      if (directory === mount) break;
      directory = path.dirname(directory);
    }
  }
  if (required) throw unsupported('No usable cgroup v2 delegation with memory and pids');
  return null;
}

export async function waitForLinuxCgroupReady(child: ChildProcess, deadline: number, signal?: AbortSignal) {
  const gate = child.stdio.at(6);
  if (!(gate instanceof Duplex)) throw unsupported('Missing cgroup gate');
  const missing = () => unsupported('Missing cgroup ready byte');
  const timeout = () => new Error('Controlled tool timeout');
  const check = () => {
    signal?.throwIfAborted();
    if (gate.destroyed || gate.readableEnded || child.exitCode !== null || child.signalCode !== null) throw missing();
    if (performance.now() >= deadline) throw timeout();
  };

  check();
  let cleanup: (() => void) | undefined;
  const ready = await new Promise<Buffer>((resolve, reject) => {
    const onExit = () => reject(missing());
    const onAbort = () => reject(signal?.reason);
    const timer = setTimeout(() => reject(timeout()), deadline - performance.now());
    cleanup = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
      gate.off('end', onExit);
      gate.off('close', onExit);
      gate.off('error', reject);
      gate.off('data', resolve);
      signal?.removeEventListener('abort', onAbort);
    };
    child.once('exit', onExit);
    gate.once('end', onExit);
    gate.once('close', onExit);
    gate.once('error', reject);
    signal?.addEventListener('abort', onAbort, { once: true });
    gate.once('data', resolve);
  }).finally(() => cleanup?.());
  check();
  if (!ready.equals(Buffer.from('R'))) throw unsupported('Invalid cgroup ready byte');
  return gate;
}

const DenyProbeSchema = z.object({
  denied: z.literal(true),
  errno: z.enum(['EPERM', 'EACCES']),
});

export const LinuxSandboxLiveEvidenceSchema = z
  .object({
    ...SandboxEvidenceMetadataFields,
    hostAlias: z.string().min(1),
  platform: z.literal('linux'),
  arch: z.enum(['aarch64', 'x86_64']),
  kernelRelease: z.string().min(1),
  osPrettyName: z.string().min(1),
  libseccompVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  seccompInstalled: z.literal(true),
  privDropUid: z.number().int().positive(),
  privDropOk: z.literal(true),
  prSetPdeathsigArmRc: z.literal(0),
  prGetPdeathsigSignal: z.literal(9),
  prSetPdeathsigOrphanKilled: z.literal(true),
  antiFalseGreenPrechecks: z.object({
    hostSecretVerifiedReadableByParent: z.literal(true),
    hostShadowVerifiedReadableByParent: z.literal(true),
    liveLoopbackTcpListenerPort: z.number().int().min(1024).max(65535),
    liveLoopbackTcpVerifiedByParent: z.literal(true),
    liveUnixSocketVerifiedByParent: z.literal(true),
  }),
  cgroupV2: z.object({
    attached: z.literal(true),
    procSelfCgroup: z.string().min(4),
    memoryMaxBytes: z.string().regex(/^\d+$/),
    pidsMax: z.string().regex(/^\d+$/),
  }),
  probes: z.object({
    io_uring_setup: DenyProbeSchema,
    socket_inet: DenyProbeSchema,
    socket_unix: DenyProbeSchema,
    connect_live_loopback_tcp: DenyProbeSchema,
    connect_loopback_pg_5432: DenyProbeSchema,
    connect_outbound_1_1_1_1_443: DenyProbeSchema,
    connect_live_unix_socket: DenyProbeSchema,
    fork_post_init: DenyProbeSchema,
    vfork_post_init: DenyProbeSchema,
    execve_post_init: DenyProbeSchema,
    clone_thread_pthread: z.object({
      allowed: z.literal(true),
      pthreadRc: z.literal(0),
      workerResult: z.literal(42),
    }),
    host_sensitive_secret_read: DenyProbeSchema,
    host_shadow_read: DenyProbeSchema,
    exclusive_tmp_write: z.object({ allowed: z.literal(true) }),
    inherited_socketpair_ipc: z.object({ allowed: z.literal(true) }),
  }),
  })
  .superRefine(attachSandboxEvidenceSuperRefine);

export type LinuxSandboxLiveEvidence = z.infer<
  typeof LinuxSandboxLiveEvidenceSchema
>;

export const LinuxUnprivilegedSandboxLiveEvidenceSchema = z
  .object({
    ...SandboxEvidenceMetadataFields,
    hostAlias: z.string().min(1),
    platform: z.literal('linux'),
    arch: z.enum(['aarch64', 'x86_64']),
    kernelRelease: z.string().min(1),
    osPrettyName: z.string().min(1),
    executionMode: z.literal('unprivileged_landlock_seccomp'),
    landlockAbi: z.number().int().min(3),
    landlockTruncateHandled: z.literal(true),
    seccompInstalled: z.literal(true),
    prSetPdeathsigArmRc: z.literal(0),
    prGetPdeathsigSignal: z.literal(9),
    prSetPdeathsigOrphanKilled: z.literal(true),
    antiFalseGreenPrechecks: z.object({
      hostSecretVerifiedReadableByParent: z.literal(true),
      hostSecretContentIntactAfterRun: z.literal(true),
      liveLoopbackTcpListenerPort: z.number().int().min(1024).max(65535),
      liveLoopbackTcpVerifiedByParent: z.literal(true),
      liveUnixSocketVerifiedByParent: z.literal(true),
    }),
    probes: z.object({
      io_uring_setup: DenyProbeSchema,
      socket_inet: DenyProbeSchema,
      socket_unix: DenyProbeSchema,
      connect_live_loopback_tcp: DenyProbeSchema,
      connect_loopback_pg_5432: DenyProbeSchema,
      connect_outbound_1_1_1_1_443: DenyProbeSchema,
      connect_live_unix_socket: DenyProbeSchema,
      fork_post_init: DenyProbeSchema,
      vfork_post_init: DenyProbeSchema,
      execve_post_init: DenyProbeSchema,
      clone_thread_pthread: z.object({ allowed: z.literal(true), pthreadRc: z.literal(0), workerResult: z.literal(42) }),
      host_sensitive_secret_read: DenyProbeSchema,
      host_sensitive_secret_openat_abs: DenyProbeSchema,
      host_sensitive_secret_openat_dotdot: DenyProbeSchema,
      host_sensitive_secret_truncate: DenyProbeSchema,
      exclusive_tmp_write: z.object({ allowed: z.literal(true) }),
      inherited_socketpair_ipc: z.object({ allowed: z.literal(true) }),
    }),
  })
  .superRefine(attachSandboxEvidenceSuperRefine);

export type LinuxUnprivilegedSandboxLiveEvidence = z.infer<
  typeof LinuxUnprivilegedSandboxLiveEvidenceSchema
>;

function linuxHeaders(extraHeaders: string): string {
  return `#define _GNU_SOURCE
#include <arpa/inet.h>
${extraHeaders}#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <unistd.h>
`;
}

function buildLinuxSeccompCommonPreambleC(arch: SupportedLinuxArch, extraHeaders = ''): string {
  const auditArch = arch === 'aarch64' ? 'AUDIT_ARCH_AARCH64' : 'AUDIT_ARCH_X86_64';
  const x86LegacyForkRules =
    arch === 'x86_64'
      ? `    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_fork, 19, 0),\n    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_vfork, 18, 0),\n`
      : '';
  return `${linuxHeaders(extraHeaders)}

static const char *errno_name(int e) {
  switch (e) {
    case 0: return "OK";
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case ENOSYS: return "ENOSYS";
    case ECONNREFUSED: return "ECONNREFUSED";
    case ENOENT: return "ENOENT";
    default: return strerror(e);
  }
}

static void *worker_thread_fn(void *arg) { *(int *)arg = 42; return NULL; }

static int install_seccomp_bpf(void) {
  struct sock_filter filter[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, arch))),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ${auditArch}, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, nr))),
${x86LegacyForkRules}    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 17, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 16, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_connect, 15, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_bind, 14, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_listen, 13, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_accept, 12, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_accept4, 11, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sendto, 10, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_recvfrom, 9, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_execve, 8, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_execveat, 7, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 5, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, args[0]))),
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (ENOSYS & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
  };
  struct sock_fprog prog = { .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])), .filter = filter };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) return -2;
  return 0;
}

static int test_pdeathsig_live(void) {
  int pipefd[2];
  if (pipe(pipefd) != 0) return -1;
  pid_t mid = fork();
  if (mid == 0) {
    close(pipefd[0]);
    pid_t gc = fork();
    if (gc == 0) {
      prctl(PR_SET_PDEATHSIG, SIGKILL);
      if (getppid() == 1) _exit(1);
      pid_t mypid = getpid();
      if (write(pipefd[1], &mypid, sizeof(mypid)) != sizeof(mypid)) _exit(2);
      close(pipefd[1]); pause(); _exit(0);
    }
    close(pipefd[1]); usleep(80000); _exit(0);
  }
  close(pipefd[1]);
  pid_t gcpid = 0;
  ssize_t n = read(pipefd[0], &gcpid, sizeof(gcpid));
  close(pipefd[0]); waitpid(mid, NULL, 0);
  if (n != sizeof(gcpid) || gcpid <= 0) return -1;
  for (int i = 0; i < 40; i++) {
    if (kill(gcpid, 0) != 0 && errno == ESRCH) return 1;
    usleep(10000);
  }
  kill(gcpid, SIGKILL);
  return 0;
}

static void read_os_pretty(char *buf, size_t bufsz) {
  snprintf(buf, bufsz, "Linux");
  FILE *f = fopen("/etc/os-release", "r");
  if (!f) return;
  char line[256];
  while (fgets(line, sizeof(line), f)) {
    if (strncmp(line, "PRETTY_NAME=", 12) == 0) {
      char *s = line + 12;
      if (*s == '"') s++;
      s[strcspn(s, "\\"\\r\\n")] = 0;
      snprintf(buf, bufsz, "%.127s", s);
      break;
    }
  }
  fclose(f);
}

struct live_listeners {
  int tcp_srv, unix_srv, parent_tcp_ok, parent_unix_ok;
  uint16_t live_tcp_port;
  struct sockaddr_in srv_addr;
  struct sockaddr_un un_addr;
};

static int setup_live_listeners(const char *unix_sock_path, mode_t sock_mode, struct live_listeners *l) {
  memset(l, 0, sizeof(*l));
  l->tcp_srv = socket(AF_INET, SOCK_STREAM, 0);
  l->srv_addr.sin_family = AF_INET;
  l->srv_addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  l->srv_addr.sin_port = 0;
  if (l->tcp_srv < 0 || bind(l->tcp_srv, (struct sockaddr *)&l->srv_addr, sizeof(l->srv_addr)) != 0 || listen(l->tcp_srv, 4) != 0) {
    perror("tcp listen"); return 5;
  }
  socklen_t alen = sizeof(l->srv_addr);
  getsockname(l->tcp_srv, (struct sockaddr *)&l->srv_addr, &alen);
  l->live_tcp_port = ntohs(l->srv_addr.sin_port);
  int tc = socket(AF_INET, SOCK_STREAM, 0);
  l->parent_tcp_ok = (tc >= 0 && connect(tc, (struct sockaddr *)&l->srv_addr, sizeof(l->srv_addr)) == 0) ? 1 : 0;
  if (tc >= 0) close(tc);

  l->unix_srv = socket(AF_UNIX, SOCK_STREAM, 0);
  l->un_addr.sun_family = AF_UNIX;
  snprintf(l->un_addr.sun_path, sizeof(l->un_addr.sun_path), "%.107s", unix_sock_path);
  unlink(unix_sock_path);
  if (l->unix_srv < 0 || bind(l->unix_srv, (struct sockaddr *)&l->un_addr, sizeof(l->un_addr)) != 0 || listen(l->unix_srv, 4) != 0) {
    perror("unix listen"); return 6;
  }
  chmod(unix_sock_path, sock_mode);
  int uc = socket(AF_UNIX, SOCK_STREAM, 0);
  l->parent_unix_ok = (uc >= 0 && connect(uc, (struct sockaddr *)&l->un_addr, sizeof(l->un_addr)) == 0) ? 1 : 0;
  if (uc >= 0) close(uc);
  return 0;
}

struct seccomp_probe_res {
  int io_uring_e, sock_inet_e, sock_unix_e, conn_live_tcp_e, conn_pg_e, conn_ext_e, conn_unix_e;
  int fork_e, vfork_e, exec_e, pt_rc, thread_val;
};

static void run_seccomp_probes(
  int preopened_tcp_fd, int preopened_unix_fd,
  const struct sockaddr_in *srv_addr, const struct sockaddr_un *un_addr,
  struct seccomp_probe_res *r
) {
  memset(r, 0, sizeof(*r));
  unsigned char ring_params[120];
  memset(ring_params, 0, sizeof(ring_params));
  errno = 0; r->io_uring_e = (syscall(__NR_io_uring_setup, 8, ring_params) == -1) ? errno : 0;
  errno = 0; int si = socket(AF_INET, SOCK_STREAM, 0); r->sock_inet_e = (si == -1) ? errno : 0; if (si >= 0) close(si);
  errno = 0; int su = socket(AF_UNIX, SOCK_STREAM, 0); r->sock_unix_e = (su == -1) ? errno : 0; if (su >= 0) close(su);
  errno = 0; r->conn_live_tcp_e = (connect(preopened_tcp_fd, (const struct sockaddr *)srv_addr, sizeof(*srv_addr)) == -1) ? errno : 0;
  struct sockaddr_in pg = {0}; pg.sin_family = AF_INET; pg.sin_port = htons(5432); inet_pton(AF_INET, "127.0.0.1", &pg.sin_addr);
  errno = 0; r->conn_pg_e = (connect(preopened_tcp_fd, (struct sockaddr *)&pg, sizeof(pg)) == -1) ? errno : 0;
  struct sockaddr_in ext = {0}; ext.sin_family = AF_INET; ext.sin_port = htons(443); inet_pton(AF_INET, "1.1.1.1", &ext.sin_addr);
  errno = 0; r->conn_ext_e = (connect(preopened_tcp_fd, (struct sockaddr *)&ext, sizeof(ext)) == -1) ? errno : 0;
  if (preopened_tcp_fd >= 0) close(preopened_tcp_fd);
  errno = 0; r->conn_unix_e = (connect(preopened_unix_fd, (const struct sockaddr *)un_addr, sizeof(*un_addr)) == -1) ? errno : 0;
  if (preopened_unix_fd >= 0) close(preopened_unix_fd);
  errno = 0; pid_t fk = fork(); r->fork_e = (fk == -1) ? errno : 0; if (fk == 0) _exit(99); if (fk > 0) waitpid(fk, NULL, 0);
  errno = 0; long vf = syscall(__NR_clone, CLONE_VFORK | CLONE_VM | SIGCHLD, 0, 0, 0, 0); r->vfork_e = (vf == -1) ? errno : 0; if (vf == 0) _exit(99); if (vf > 0) waitpid((pid_t)vf, NULL, 0);
  char *const exec_argv[] = { "/bin/echo", "escape", NULL }; char *const exec_envp[] = { NULL };
  errno = 0; r->exec_e = (execve("/bin/echo", exec_argv, exec_envp) == -1) ? errno : 0;
  pthread_t tid;
  r->pt_rc = pthread_create(&tid, NULL, worker_thread_fn, &r->thread_val);
  if (r->pt_rc == 0) pthread_join(tid, NULL);
}

static int format_seccomp_probes_json(char *b, size_t sz, const struct seccomp_probe_res *pr) {
  return snprintf(b, sz,
    "\\"io_uring_setup\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"socket_inet\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
    "\\"socket_unix\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"connect_live_loopback_tcp\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
    "\\"connect_loopback_pg_5432\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"connect_outbound_1_1_1_1_443\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
    "\\"connect_live_unix_socket\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"fork_post_init\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
    "\\"vfork_post_init\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"execve_post_init\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
    "\\"clone_thread_pthread\\":{\\"allowed\\":%s,\\"pthreadRc\\":%d,\\"workerResult\\":%d}",
    pr->io_uring_e == EPERM ? "true" : "false", errno_name(pr->io_uring_e),
    pr->sock_inet_e == EPERM ? "true" : "false", errno_name(pr->sock_inet_e),
    pr->sock_unix_e == EPERM ? "true" : "false", errno_name(pr->sock_unix_e),
    pr->conn_live_tcp_e == EPERM ? "true" : "false", errno_name(pr->conn_live_tcp_e),
    pr->conn_pg_e == EPERM ? "true" : "false", errno_name(pr->conn_pg_e),
    pr->conn_ext_e == EPERM ? "true" : "false", errno_name(pr->conn_ext_e),
    pr->conn_unix_e == EPERM ? "true" : "false", errno_name(pr->conn_unix_e),
    pr->fork_e == EPERM ? "true" : "false", errno_name(pr->fork_e),
    pr->vfork_e == EPERM ? "true" : "false", errno_name(pr->vfork_e),
    pr->exec_e == EPERM ? "true" : "false", errno_name(pr->exec_e),
    (pr->pt_rc == 0 && pr->thread_val == 42) ? "true" : "false", pr->pt_rc, pr->thread_val
  );
}

static int finish_parent_probe(int sv0, int tcp_srv, int unix_srv, const char *unix_sock_path, pid_t child) {
  char buf[4096]; ssize_t total = 0, r;
  while (total < (ssize_t)sizeof(buf) - 1 && (r = read(sv0, buf + total, sizeof(buf) - 1 - (size_t)total)) > 0) total += r;
  buf[total] = '\\0';
  close(sv0); close(tcp_srv); close(unix_srv); unlink(unix_sock_path);
  int status = 0; waitpid(child, &status, 0);
  fputs(buf, stdout);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
`;
}

/**
 * Generates the real C source implementing OpcOrbit's Linux `seccomp-bpf` + `PR_SET_PDEATHSIG`
 * + `cgroup v2` + privilege-drop + anti-false-green escape probe suite.
 * Supports both `aarch64` (N1X WSL2) and `x86_64` (standard Linux servers).
 */
export function buildLinuxSeccompCSource(
  arch: SupportedLinuxArch = 'aarch64',
  lowPrivUid = 65534,
  lowPrivGid = 65534,
): string {
  return `${buildLinuxSeccompCommonPreambleC(arch, '#include <dlfcn.h>\n#include <grp.h>\n')}
struct scmp_version_t { unsigned int major, minor, micro; };

int main(int argc, char **argv) {
  if (argc < 6) {
    fprintf(stderr, "usage: g01_probe <cgroup_dir> <host_secret> <unix_sock> <excl_tmp> <host_alias>\\n");
    return 2;
  }
  const char *cgroup_dir = argv[1], *host_secret = argv[2], *unix_sock_path = argv[3], *excl_tmp = argv[4], *host_alias = argv[5];
  struct utsname uts; memset(&uts, 0, sizeof(uts)); uname(&uts);
  char os_pretty[128]; read_os_pretty(os_pretty, sizeof(os_pretty));

  int parent_host_secret_exists = (access(host_secret, R_OK) == 0) ? 1 : 0;
  int parent_shadow_exists = (access("/etc/shadow", R_OK) == 0) ? 1 : 0;
  struct live_listeners ls;
  int lrc = setup_live_listeners(unix_sock_path, 0666, &ls);
  if (lrc != 0) return lrc;

  char libseccomp_ver[32] = "unavailable";
  void *dl = dlopen("libseccomp.so.2", RTLD_LAZY);
  if (dl) {
    typedef const struct scmp_version_t *(*ver_fn)(void);
    ver_fn fn = (ver_fn)dlsym(dl, "seccomp_version");
    if (fn) { const struct scmp_version_t *v = fn(); if (v) snprintf(libseccomp_ver, sizeof(libseccomp_ver), "%u.%u.%u", v->major, v->minor, v->micro); }
    dlclose(dl);
  }
  int pdeathsig_killed = test_pdeathsig_live();
  int sv[2]; if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { perror("socketpair"); return 3; }
  pid_t child = fork(); if (child < 0) { perror("fork"); return 4; }

  if (child == 0) {
    close(sv[0]); close(ls.tcp_srv); close(ls.unix_srv);
    char procs_path[512]; snprintf(procs_path, sizeof(procs_path), "%s/cgroup.procs", cgroup_dir);
    int cfd = open(procs_path, O_WRONLY), cgroup_attached = 0;
    if (cfd >= 0) { char pidbuf[32]; int len = snprintf(pidbuf, sizeof(pidbuf), "%d\\n", getpid()); if (write(cfd, pidbuf, (size_t)len) == len) cgroup_attached = 1; close(cfd); }
    char mem_max[64] = "", pids_max[64] = "", self_cg[256] = "", p[512];
    snprintf(p, sizeof(p), "%s/memory.max", cgroup_dir); FILE *f = fopen(p, "r"); if (f) { if (fgets(mem_max, sizeof(mem_max), f)) mem_max[strcspn(mem_max, "\\r\\n")] = 0; fclose(f); }
    snprintf(p, sizeof(p), "%s/pids.max", cgroup_dir); f = fopen(p, "r"); if (f) { if (fgets(pids_max, sizeof(pids_max), f)) pids_max[strcspn(pids_max, "\\r\\n")] = 0; fclose(f); }
    f = fopen("/proc/self/cgroup", "r"); if (f) { if (fgets(self_cg, sizeof(self_cg), f)) self_cg[strcspn(self_cg, "\\r\\n")] = 0; fclose(f); }

    int preopened_tcp_fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    int preopened_unix_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);
    int pdeath_set_rc = prctl(PR_SET_PDEATHSIG, SIGKILL), pdeath_sig = 0; prctl(PR_GET_PDEATHSIG, &pdeath_sig);
    int priv_drop_ok = (setgroups(0, NULL) == 0 && setgid(${lowPrivGid}) == 0 && setuid(${lowPrivUid}) == 0) ? 1 : 0;
    if (install_seccomp_bpf() != 0) _exit(99);

    struct seccomp_probe_res pr;
    run_seccomp_probes(preopened_tcp_fd, preopened_unix_fd, &ls.srv_addr, &ls.un_addr, &pr);
    errno = 0; int secret_fd = open(host_secret, O_RDONLY); int secret_e = (secret_fd == -1) ? errno : 0; if (secret_fd >= 0) close(secret_fd);
    errno = 0; int shadow_fd = open("/etc/shadow", O_RDONLY); int shadow_e = (shadow_fd == -1) ? errno : 0; if (shadow_fd >= 0) close(shadow_fd);
    char work_file[512]; snprintf(work_file, sizeof(work_file), "%s/ok.txt", excl_tmp);
    int work_fd = open(work_file, O_CREAT | O_WRONLY | O_TRUNC, 0600), work_ok = 0;
    if (work_fd >= 0) { if (write(work_fd, "ok", 2) == 2) work_ok = 1; close(work_fd); }

    char sp_json[1536], out[4096];
    int sp_len = format_seccomp_probes_json(sp_json, sizeof(sp_json), &pr);
    if (sp_len <= 0 || sp_len >= (int)sizeof(sp_json)) { close(sv[1]); _exit(96); }
    int out_len = snprintf(out, sizeof(out),
      "{\\"hostAlias\\":\\"%s\\",\\"platform\\":\\"linux\\",\\"arch\\":\\"${arch}\\",\\"kernelRelease\\":\\"%s\\",\\"osPrettyName\\":\\"%s\\","
      "\\"libseccompVersion\\":\\"%s\\",\\"seccompInstalled\\":true,\\"privDropUid\\":%u,\\"privDropOk\\":%s,"
      "\\"prSetPdeathsigArmRc\\":%d,\\"prGetPdeathsigSignal\\":%d,\\"prSetPdeathsigOrphanKilled\\":%s,"
      "\\"antiFalseGreenPrechecks\\":{\\"hostSecretVerifiedReadableByParent\\":%s,\\"hostShadowVerifiedReadableByParent\\":%s,"
      "\\"liveLoopbackTcpListenerPort\\":%u,\\"liveLoopbackTcpVerifiedByParent\\":%s,\\"liveUnixSocketVerifiedByParent\\":%s},"
      "\\"cgroupV2\\":{\\"attached\\":%s,\\"procSelfCgroup\\":\\"%s\\",\\"memoryMaxBytes\\":\\"%s\\",\\"pidsMax\\":\\"%s\\"},"
      "\\"probes\\":{%s,\\"host_sensitive_secret_read\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},\\"host_shadow_read\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
      "\\"exclusive_tmp_write\\":{\\"allowed\\":%s},\\"inherited_socketpair_ipc\\":{\\"allowed\\":true}}}\\n",
      host_alias, uts.release, os_pretty, libseccomp_ver, (unsigned int)getuid(), priv_drop_ok ? "true" : "false",
      pdeath_set_rc, pdeath_sig, pdeathsig_killed == 1 ? "true" : "false",
      parent_host_secret_exists ? "true" : "false", parent_shadow_exists ? "true" : "false",
      (unsigned int)ls.live_tcp_port, ls.parent_tcp_ok ? "true" : "false", ls.parent_unix_ok ? "true" : "false",
      cgroup_attached ? "true" : "false", self_cg, mem_max, pids_max, sp_json,
      (secret_e == EACCES || secret_e == EPERM) ? "true" : "false", errno_name(secret_e),
      (shadow_e == EACCES || shadow_e == EPERM) ? "true" : "false", errno_name(shadow_e),
      work_ok ? "true" : "false"
    );
    if (out_len <= 0 || out_len >= (int)sizeof(out)) { close(sv[1]); _exit(96); }
    ssize_t wn = write(sv[1], out, (size_t)out_len);
    close(sv[1]);
    _exit(wn == out_len ? 0 : 95);
  }

  close(sv[1]);
  return finish_parent_probe(sv[0], ls.tcp_srv, ls.unix_srv, unix_sock_path, child);
}
`;
}

const landlockHeader = `#if defined(__has_include)
#  if __has_include(<linux/landlock.h>)
#    include <linux/landlock.h>
#    define OPCORBIT_HAVE_LANDLOCK_H 1
#  endif
#endif
#ifndef LANDLOCK_CREATE_RULESET_VERSION
#  define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#  define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
`;

const landlockInstaller = `
#if defined(OPCORBIT_HAVE_LANDLOCK_H) && defined(__NR_landlock_create_ruleset) && defined(__NR_landlock_add_rule) && defined(__NR_landlock_restrict_self)
static const uint64_t landlock_handled =
    LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE |
    LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
    LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
    LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
    LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_TRUNCATE;
static const uint64_t landlock_allowed =
    LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_DIR |
    LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;

static long landlock_abi(void) {
  return syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}
#endif

static int install_landlock_unprivileged(int excl_dir_fd, int *abi_out) {
#if defined(OPCORBIT_HAVE_LANDLOCK_H) && defined(__NR_landlock_create_ruleset) && defined(__NR_landlock_add_rule) && defined(__NR_landlock_restrict_self)
  long abi = landlock_abi();
  if (abi < 3) {
    fprintf(stderr, "FAIL-CLOSED: Landlock ABI >= 3 required for TRUNCATE (got %ld, errno=%d)\\n", abi, errno);
    return -10;
  }
  *abi_out = (int)abi;
  struct landlock_ruleset_attr attr;
  memset(&attr, 0, sizeof(attr));
  attr.handled_access_fs = landlock_handled;
  int rfd = (int)syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (rfd < 0) return -11;
  struct landlock_path_beneath_attr pb;
  memset(&pb, 0, sizeof(pb));
  pb.allowed_access = landlock_allowed;
  pb.parent_fd = excl_dir_fd;
  if (syscall(__NR_landlock_add_rule, rfd, LANDLOCK_RULE_PATH_BENEATH, &pb, 0) != 0) { close(rfd); return -12; }
  if (syscall(__NR_landlock_restrict_self, rfd, 0) != 0) { close(rfd); return -13; }
  close(rfd);
  return 0;
#else
  (void)excl_dir_fd; (void)abi_out;
  fprintf(stderr, "FAIL-CLOSED: linux/landlock.h or __NR_landlock_* missing\\n");
  return -10;
#endif
}
`;

export function linuxLandlockPreamble() {
  return linuxHeaders(landlockHeader) + landlockInstaller;
}

/**
 * Generates the unprivileged Linux Landlock ABI >= 3 (`LANDLOCK_ACCESS_FS_TRUNCATE`) + `seccomp-bpf`
 * C probe source (zero `setuid`, zero `cgroup`, zero `/etc/shadow`, zero `dlopen`, zero `__NR_open`).
 */
export function buildUnprivilegedLinuxSeccompCSource(
  arch: SupportedLinuxArch = 'x86_64',
): string {
  return `${buildLinuxSeccompCommonPreambleC(arch, landlockHeader)}${landlockInstaller}

int main(int argc, char **argv) {
  if (argc < 5) {
    fprintf(stderr, "usage: g01_unpriv_probe <host_secret> <unix_sock> <excl_tmp> <host_alias>\\n");
    return 2;
  }
  const char *host_secret = argv[1], *unix_sock_path = argv[2], *excl_tmp = argv[3], *host_alias = argv[4];
  struct utsname uts; memset(&uts, 0, sizeof(uts)); uname(&uts);
  char os_pretty[128]; read_os_pretty(os_pretty, sizeof(os_pretty));

  int parent_secret_rw = (access(host_secret, R_OK | W_OK) == 0) ? 1 : 0;
  int parent_dotdot_ok = 0;
  int p_excl = open(excl_tmp, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (p_excl >= 0) {
    int p_dot = openat(p_excl, "../host-secret.env", O_RDONLY);
    if (p_dot >= 0) { parent_dotdot_ok = 1; close(p_dot); }
    close(p_excl);
  }
  int parent_host_secret_ok = (parent_secret_rw && parent_dotdot_ok) ? 1 : 0;

  struct live_listeners ls;
  int lrc = setup_live_listeners(unix_sock_path, 0600, &ls);
  if (lrc != 0) return lrc;
  int pdeathsig_killed = test_pdeathsig_live();
  int sv[2]; if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) { perror("socketpair"); return 3; }
  pid_t child = fork(); if (child < 0) { perror("fork"); return 4; }

  if (child == 0) {
    close(sv[0]); close(ls.tcp_srv); close(ls.unix_srv);
    int excl_dir_fd = open(excl_tmp, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (excl_dir_fd < 0) _exit(97);
    int preopened_tcp_fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    int preopened_unix_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);
    int pdeath_set_rc = prctl(PR_SET_PDEATHSIG, SIGKILL), pdeath_sig = 0; prctl(PR_GET_PDEATHSIG, &pdeath_sig);

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) _exit(98);
    int ll_abi = 0;
    if (install_landlock_unprivileged(excl_dir_fd, &ll_abi) != 0) _exit(98);
    if (install_seccomp_bpf() != 0) _exit(99);

    struct seccomp_probe_res pr;
    run_seccomp_probes(preopened_tcp_fd, preopened_unix_fd, &ls.srv_addr, &ls.un_addr, &pr);

    errno = 0; int s_fd = open(host_secret, O_RDONLY); int s_e = (s_fd == -1) ? errno : 0; if (s_fd >= 0) close(s_fd);
    errno = 0; int s_abs_fd = openat(excl_dir_fd, host_secret, O_RDONLY); int s_abs_e = (s_abs_fd == -1) ? errno : 0; if (s_abs_fd >= 0) close(s_abs_fd);
    errno = 0; int s_dot_fd = openat(excl_dir_fd, "../host-secret.env", O_RDONLY); int s_dot_e = (s_dot_fd == -1) ? errno : 0; if (s_dot_fd >= 0) close(s_dot_fd);
    errno = 0; int s_trunc_rc = truncate(host_secret, 0); int s_trunc_e = (s_trunc_rc == -1) ? errno : 0;

    int wfd = openat(excl_dir_fd, "ok.txt", O_CREAT | O_WRONLY | O_TRUNC, 0600), work_ok = 0;
    if (wfd >= 0) { if (write(wfd, "ok", 2) == 2) work_ok = 1; close(wfd); }

    char sp_json[1536], out[4096];
    int sp_len = format_seccomp_probes_json(sp_json, sizeof(sp_json), &pr);
    if (sp_len <= 0 || sp_len >= (int)sizeof(sp_json)) { close(excl_dir_fd); close(sv[1]); _exit(96); }
    int out_len = snprintf(out, sizeof(out),
      "{\\"hostAlias\\":\\"%s\\",\\"platform\\":\\"linux\\",\\"arch\\":\\"${arch}\\",\\"kernelRelease\\":\\"%s\\",\\"osPrettyName\\":\\"%s\\","
      "\\"executionMode\\":\\"unprivileged_landlock_seccomp\\",\\"landlockAbi\\":%d,\\"landlockTruncateHandled\\":true,"
      "\\"seccompInstalled\\":true,\\"prSetPdeathsigArmRc\\":%d,\\"prGetPdeathsigSignal\\":%d,\\"prSetPdeathsigOrphanKilled\\":%s,"
      "\\"antiFalseGreenPrechecks\\":{\\"hostSecretVerifiedReadableByParent\\":%s,\\"hostSecretContentIntactAfterRun\\":false,"
      "\\"liveLoopbackTcpListenerPort\\":%u,\\"liveLoopbackTcpVerifiedByParent\\":%s,\\"liveUnixSocketVerifiedByParent\\":%s},"
      "\\"probes\\":{%s,\\"host_sensitive_secret_read\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
      "\\"host_sensitive_secret_openat_abs\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
      "\\"host_sensitive_secret_openat_dotdot\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
      "\\"host_sensitive_secret_truncate\\":{\\"denied\\":%s,\\"errno\\":\\"%s\\"},"
      "\\"exclusive_tmp_write\\":{\\"allowed\\":%s},\\"inherited_socketpair_ipc\\":{\\"allowed\\":true}}}\\n",
      host_alias, uts.release, os_pretty, ll_abi, pdeath_set_rc, pdeath_sig, pdeathsig_killed == 1 ? "true" : "false",
      parent_host_secret_ok ? "true" : "false", (unsigned int)ls.live_tcp_port, ls.parent_tcp_ok ? "true" : "false", ls.parent_unix_ok ? "true" : "false",
      sp_json,
      (s_e == EACCES || s_e == EPERM) ? "true" : "false", errno_name(s_e),
      (s_abs_e == EACCES || s_abs_e == EPERM) ? "true" : "false", errno_name(s_abs_e),
      (s_dot_e == EACCES || s_dot_e == EPERM) ? "true" : "false", errno_name(s_dot_e),
      (s_trunc_e == EACCES || s_trunc_e == EPERM) ? "true" : "false", errno_name(s_trunc_e),
      work_ok ? "true" : "false"
    );
    close(excl_dir_fd);
    if (out_len <= 0 || out_len >= (int)sizeof(out)) { close(sv[1]); _exit(96); }
    ssize_t wn = write(sv[1], out, (size_t)out_len);
    close(sv[1]);
    _exit(wn == out_len ? 0 : 95);
  }

  close(sv[1]);
  return finish_parent_probe(sv[0], ls.tcp_srv, ls.unix_srv, unix_sock_path, child);
}
`;
}

const HOST_SECRET_SENTINEL = 'PG_SECRET=synthetic_fixture_not_real\n';

export function runLocalUnprivilegedLinuxSeccompProbe(options?: {
  hostAlias?: string;
}): LinuxUnprivilegedSandboxLiveEvidence {
  if (process.platform !== 'linux') {
    throw new SandboxUnsupportedError(process.platform, `Local unprivileged Linux Landlock+seccomp probe requires platform "linux" (got "${process.platform}"); failing closed`);
  }
  if (process.arch !== 'x64' && process.arch !== 'arm64') {
    throw new SandboxUnsupportedError('linux', `Local unprivileged Linux Landlock+seccomp probe requires x64 or arm64 arch (got "${process.arch}"); failing closed`);
  }
  const arch: SupportedLinuxArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const rawAlias = options?.hostAlias ?? 'local-linux-host';
  const hostAlias = /^[a-zA-Z0-9._-]+$/.test(rawAlias) ? rawAlias : 'local-linux-host';
  const probeRoot = fs.mkdtempSync('/tmp/opcorbit-g01-linux-');
  try {
    fs.chmodSync(probeRoot, 0o700);
    const hostSecretPath = path.join(probeRoot, 'host-secret.env');
    const unixSockPath = path.join(probeRoot, 'pg-mock.sock');
    const exclTmpPath = path.join(probeRoot, 'exclusive-run-tmp');
    const cSrcPath = path.join(probeRoot, 'g01_unpriv_probe.c');
    const binPath = path.join(probeRoot, 'g01_unpriv_probe');
    fs.writeFileSync(hostSecretPath, HOST_SECRET_SENTINEL, { encoding: 'utf8', mode: 0o600 });
    fs.mkdirSync(exclTmpPath, { mode: 0o700 });
    fs.writeFileSync(cSrcPath, buildUnprivilegedLinuxSeccompCSource(arch), 'utf8');

    const compile = spawnSync('gcc', ['-O2', '-Wall', '-Wextra', '-o', binPath, cSrcPath, '-lpthread'], { encoding: 'utf8', timeout: 20_000 });
    if ((compile.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new SandboxUnsupportedError('linux', 'gcc compiler not found on local Linux host; failing closed');
    }
    if (compile.status !== 0) {
      throw new Error(`Local Linux unprivileged probe compilation failed (status=${String(compile.status)}): ${compile.stderr}`);
    }

    const run = spawnSync(binPath, [hostSecretPath, unixSockPath, exclTmpPath, hostAlias], { encoding: 'utf8', timeout: 20_000 });
    if (run.status === 98 || run.status === 99) {
      throw new SandboxUnsupportedError('linux', `Local Linux Landlock ABI>=3 / seccomp-bpf unsupported (exit=${run.status}): ${run.stderr.trim()}`);
    }
    if (run.status !== 0) throw new Error(`Local Linux unprivileged probe failed (status=${String(run.status)}): ${run.stderr}`);

    const hostSecretContentIntactAfterRun = fs.readFileSync(hostSecretPath, 'utf8') === HOST_SECRET_SENTINEL;
    const startIdx = run.stdout.indexOf('{');
    const endIdx = run.stdout.lastIndexOf('}');
    if (startIdx < 0 || endIdx < startIdx) throw new Error(`Unexpected Linux unprivileged probe output: ${run.stdout}`);
    const raw = JSON.parse(run.stdout.slice(startIdx, endIdx + 1)) as Record<string, unknown>;
    const prechecks = typeof raw.antiFalseGreenPrechecks === 'object' && raw.antiFalseGreenPrechecks !== null
      ? (raw.antiFalseGreenPrechecks as Record<string, unknown>) : {};
    return mintLiveHostEvidenceInternal(LinuxUnprivilegedSandboxLiveEvidenceSchema, {
      ...raw,
      antiFalseGreenPrechecks: { ...prechecks, hostSecretContentIntactAfterRun },
      host: {
        platform: 'linux',
        arch: normalizeSandboxArch(typeof raw.arch === 'string' ? raw.arch : ''),
        kernelRelease: typeof raw.kernelRelease === 'string' ? raw.kernelRelease : '',
        osVersion: typeof raw.osPrettyName === 'string' ? raw.osPrettyName : '',
      },
      executedAt: new Date().toISOString(),
    });
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
}

/**
 * Builds a complete self-cleaning bash runner script that creates cgroup v2 leaf,
 * exclusive temp dir, real host secret fixture, compiles & executes the real Linux
 * seccomp-bpf harness, and deletes all temporary files & cgroups on exit.
 */
export function buildLinuxSeccompProbeShellScript(
  options?: LinuxSandboxRunnerOptions & { hostAlias?: string },
): string {
  const arch = options?.arch ?? 'aarch64';
  const maxMemoryMb = options?.maxMemoryMb ?? 512;
  const maxPids = options?.maxPids ?? 32;
  const lowPrivUid = options?.lowPrivUid ?? 65534;
  const lowPrivGid = options?.lowPrivGid ?? 65534;
  const hostAlias = options?.hostAlias ?? 'linux-gpu-host';
  const cSource = buildLinuxSeccompCSource(arch, lowPrivUid, lowPrivGid);

  return `#!/usr/bin/env bash
set -euo pipefail
TMPDIR_PROBE=$(mktemp -d /tmp/opcorbit-g01-linux-XXXXXX)
RUN_SUFFIX=$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \\n')
CGROUP_DIR="/sys/fs/cgroup/opcorbit-g01-linux-\$\$-\${RUN_SUFFIX}"
HOST_SECRET="\${TMPDIR_PROBE}/host-secret.env"
UNIX_SOCK="\${TMPDIR_PROBE}/pg-mock.sock"
EXCL_TMP="\${TMPDIR_PROBE}/exclusive-run-tmp"

cleanup() {
  if [ -d "\${CGROUP_DIR}" ]; then
    if [ -f "\${CGROUP_DIR}/cgroup.kill" ]; then
      echo 1 > "\${CGROUP_DIR}/cgroup.kill" 2>/dev/null || true
    fi
    sleep 0.05
    rmdir "\${CGROUP_DIR}" 2>/dev/null || true
  fi
  rm -rf "\${TMPDIR_PROBE}"
}
trap cleanup EXIT

chmod 0755 "\${TMPDIR_PROBE}"
printf 'PG_SECRET=synthetic_fixture_not_real\\n' > "\${HOST_SECRET}"
chmod 0600 "\${HOST_SECRET}"
chown root:root "\${HOST_SECRET}"

mkdir -p "\${EXCL_TMP}"
chown ${lowPrivUid}:${lowPrivGid} "\${EXCL_TMP}"
chmod 0700 "\${EXCL_TMP}"

mkdir -p "\${CGROUP_DIR}"
echo $((${maxMemoryMb} * 1024 * 1024)) > "\${CGROUP_DIR}/memory.max"
echo ${maxPids} > "\${CGROUP_DIR}/pids.max"

cat > "\${TMPDIR_PROBE}/g01_probe.c" <<'__OPCORBIT_G01_C_EOF__'
${cSource}
__OPCORBIT_G01_C_EOF__

gcc -O2 -Wall -Wextra -o "\${TMPDIR_PROBE}/g01_probe" "\${TMPDIR_PROBE}/g01_probe.c" -lpthread -ldl
"\${TMPDIR_PROBE}/g01_probe" "\${CGROUP_DIR}" "\${HOST_SECRET}" "\${UNIX_SOCK}" "\${EXCL_TMP}" "${hostAlias}"
`;
}

/**
 * Executes the real Linux `seccomp-bpf` + `cgroup v2` + `PR_SET_PDEATHSIG` live probe
 * over passwordless SSH against `linux-gpu-host` WSL2 `Ubuntu-24.04`.
 */
export function runLiveLinuxSeccompProbeViaSsh(
  sshHost = process.env.N1X_SSH_HOST ?? 'linux-gpu-host',
): LinuxSandboxLiveEvidence {
  const script = buildLinuxSeccompProbeShellScript({
    arch: 'aarch64',
    hostAlias: sshHost,
  });
  const res = spawnSync(
    'ssh',
    [
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      sshHost,
      'wsl -d Ubuntu-24.04 -u root -- bash -s',
    ],
    {
      input: script,
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  if (res.status !== 0) {
    throw new Error(
      `Live Linux seccomp probe over SSH failed (status=${String(res.status)}): ${res.stderr}`,
    );
  }
  const startIdx = res.stdout.indexOf('{');
  const endIdx = res.stdout.lastIndexOf('}');
  if (startIdx < 0 || endIdx < startIdx) {
    throw new Error(`Unexpected Linux probe output: ${res.stdout}`);
  }
  const raw = JSON.parse(res.stdout.slice(startIdx, endIdx + 1)) as Record<string, unknown>;
  return mintLiveHostEvidenceInternal(LinuxSandboxLiveEvidenceSchema, {
    ...raw,
    host: {
      platform: 'linux',
      arch: normalizeSandboxArch(typeof raw.arch === 'string' ? raw.arch : ''),
      kernelRelease: typeof raw.kernelRelease === 'string' ? raw.kernelRelease : '',
      osVersion: typeof raw.osPrettyName === 'string' ? raw.osPrettyName : '',
    },
    executedAt: new Date().toISOString(),
  });
}

export function buildLinuxContractProfileFromLiveEvidence(
  evidence: LinuxSandboxLiveEvidence,
  options?: { requireLive?: boolean },
): Extract<OsSandboxProfile, { platform: 'linux' }> {
  const validated = LinuxSandboxLiveEvidenceSchema.parse(evidence);
  if (options?.requireLive) {
    assertLiveHostSandboxEvidence(validated, { expectedPlatform: 'linux' });
  }
  const parsed = OsSandboxProfileSchema.parse({
    platform: 'linux',
    lowPrivOsUser: `uid_${validated.privDropUid}`,
    exclusiveTmpDir: '/tmp/opcorbit-g01-linux-verified',
    denyAllNetwork: true,
    denyLoopback: true,
    denyUnixSockets: true,
    ipcTransport: 'inherited_anonymous_socketpair',
    denyForkExecPostInit: true,
    pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true,
    hostSensitiveFileReadProbeBlocked: true,
    prewarmProvenNeverDispatched: false,
    mechanism: 'seccomp_bpf',
    deniedSyscalls: [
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
    ],
    allowCloneThread: true,
    prSetPdeathsig: true,
    cgroupV2Enabled: true,
    cgroupMaxMemoryMb: Math.round(
      Number(validated.cgroupV2.memoryMaxBytes) / (1024 * 1024),
    ),
  });
  if (parsed.platform !== 'linux') {
    throw new Error('Unexpected platform');
  }
  return parsed;
}

/**
 * Exact verified live hardware capture from `linux-gpu-host` WSL2 `Ubuntu 24.04.5 LTS` (aarch64).
 */
export const CAPTURED_N1X_LINUX_G01_EVIDENCE: LinuxSandboxLiveEvidence =
  sealStaticFixtureEvidenceInternal(LinuxSandboxLiveEvidenceSchema, {
    hostAlias: 'linux-gpu-host',
    platform: 'linux',
    arch: 'aarch64',
    kernelRelease: '6.18.58.1-microsoft-standard-WSL2',
    osPrettyName: 'Ubuntu 24.04.5 LTS',
    host: { platform: 'linux', arch: 'arm64', kernelRelease: '6.18.58.1-microsoft-standard-WSL2', osVersion: 'Ubuntu 24.04.5 LTS' },
    libseccompVersion: '2.5.5',
    seccompInstalled: true,
    privDropUid: 65534,
    privDropOk: true,
    prSetPdeathsigArmRc: 0,
    prGetPdeathsigSignal: 9,
    prSetPdeathsigOrphanKilled: true,
    antiFalseGreenPrechecks: {
      hostSecretVerifiedReadableByParent: true,
      hostShadowVerifiedReadableByParent: true,
      liveLoopbackTcpListenerPort: 50057,
      liveLoopbackTcpVerifiedByParent: true,
      liveUnixSocketVerifiedByParent: true,
    },
    cgroupV2: {
      attached: true,
      procSelfCgroup: '0::/opcorbit-g01-linux-12049',
      memoryMaxBytes: '536870912',
      pidsMax: '32',
    },
    probes: {
      io_uring_setup: { denied: true, errno: 'EPERM' },
      socket_inet: { denied: true, errno: 'EPERM' },
      socket_unix: { denied: true, errno: 'EPERM' },
      connect_live_loopback_tcp: { denied: true, errno: 'EPERM' },
      connect_loopback_pg_5432: { denied: true, errno: 'EPERM' },
      connect_outbound_1_1_1_1_443: { denied: true, errno: 'EPERM' },
      connect_live_unix_socket: { denied: true, errno: 'EPERM' },
      fork_post_init: { denied: true, errno: 'EPERM' },
      vfork_post_init: { denied: true, errno: 'EPERM' },
      execve_post_init: { denied: true, errno: 'EPERM' },
      clone_thread_pthread: { allowed: true, pthreadRc: 0, workerResult: 42 },
      host_sensitive_secret_read: { denied: true, errno: 'EACCES' },
      host_shadow_read: { denied: true, errno: 'EACCES' },
      exclusive_tmp_write: { allowed: true },
      inherited_socketpair_ipc: { allowed: true },
    },
  }, 'n1x-linux-g01-wsl2-aarch64');

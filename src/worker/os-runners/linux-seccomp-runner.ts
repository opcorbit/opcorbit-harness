import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import {
  OsSandboxProfileSchema,
  type OsSandboxProfile,
} from '@contracts/executor-ipc';
import {
  SandboxEvidenceMetadataFields, assertLiveHostSandboxEvidence, attachSandboxEvidenceSuperRefine,
  mintLiveHostEvidenceInternal, normalizeSandboxArch, sealStaticFixtureEvidenceInternal,
} from '../sandbox-evidence';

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
  const auditArch =
    arch === 'aarch64' ? 'AUDIT_ARCH_AARCH64' : 'AUDIT_ARCH_X86_64';

  // On x86_64 we also explicitly match legacy __NR_fork and __NR_vfork in addition to clone.
  const x86LegacyForkRules =
    arch === 'x86_64'
      ? `    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_fork, 19, 0),\n    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_vfork, 18, 0),\n`
      : '';

  return `#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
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

struct scmp_version_t {
  unsigned int major;
  unsigned int minor;
  unsigned int micro;
};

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

static void *worker_thread_fn(void *arg) {
  int *val = (int *)arg;
  *val = 42;
  return NULL;
}

static int install_seccomp_bpf(void) {
  /*
   * Exact kernel BPF program for ${auditArch}:
   * - Denies io_uring_setup, socket, connect, bind, listen, accept, accept4,
   *   sendto, recvfrom, execve, execveat (and legacy fork/vfork on x86_64) with EPERM
   * - Denies clone3 with ENOSYS so glibc pthread_create cleanly falls back to clone(CLONE_THREAD)
   * - Allows clone ONLY if (args[0] & CLONE_THREAD) != 0; otherwise returns EPERM
   */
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

  struct sock_fprog prog = {
    .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
    .filter = filter,
  };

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
      close(pipefd[1]);
      pause();
      _exit(0);
    }
    close(pipefd[1]);
    usleep(80000);
    _exit(0);
  }
  close(pipefd[1]);
  pid_t gcpid = 0;
  ssize_t n = read(pipefd[0], &gcpid, sizeof(gcpid));
  close(pipefd[0]);
  waitpid(mid, NULL, 0);
  if (n != sizeof(gcpid) || gcpid <= 0) return -1;
  for (int i = 0; i < 40; i++) {
    if (kill(gcpid, 0) != 0 && errno == ESRCH) return 1;
    usleep(10000);
  }
  kill(gcpid, SIGKILL);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 6) {
    fprintf(stderr, "usage: g01_probe <cgroup_dir> <host_secret> <unix_sock> <excl_tmp> <host_alias>\\n");
    return 2;
  }
  const char *cgroup_dir = argv[1];
  const char *host_secret = argv[2];
  const char *unix_sock_path = argv[3];
  const char *excl_tmp = argv[4];
  const char *host_alias = argv[5];

  struct utsname uts;
  memset(&uts, 0, sizeof(uts));
  uname(&uts);

  char os_pretty[128] = "Linux";
  {
    FILE *f = fopen("/etc/os-release", "r");
    if (f) {
      char line[256];
      while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "PRETTY_NAME=", 12) == 0) {
          char *s = line + 12;
          if (*s == '"') s++;
          s[strcspn(s, "\\"\\r\\n")] = 0;
          snprintf(os_pretty, sizeof(os_pretty), "%s", s);
          break;
        }
      }
      fclose(f);
    }
  }

  /* Anti-false-green prechecks in unsandboxed parent BEFORE child runs */
  int parent_host_secret_exists = (access(host_secret, R_OK) == 0) ? 1 : 0;
  int parent_shadow_exists = (access("/etc/shadow", R_OK) == 0) ? 1 : 0;

  int tcp_srv = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in srv_addr;
  memset(&srv_addr, 0, sizeof(srv_addr));
  srv_addr.sin_family = AF_INET;
  srv_addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  srv_addr.sin_port = 0;
  if (bind(tcp_srv, (struct sockaddr *)&srv_addr, sizeof(srv_addr)) != 0 || listen(tcp_srv, 4) != 0) {
    perror("tcp listen");
    return 5;
  }
  socklen_t alen = sizeof(srv_addr);
  getsockname(tcp_srv, (struct sockaddr *)&srv_addr, &alen);
  uint16_t live_tcp_port = ntohs(srv_addr.sin_port);

  int tc_verify = socket(AF_INET, SOCK_STREAM, 0);
  int parent_tcp_ok = (connect(tc_verify, (struct sockaddr *)&srv_addr, sizeof(srv_addr)) == 0) ? 1 : 0;
  close(tc_verify);

  int unix_srv = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un un_addr;
  memset(&un_addr, 0, sizeof(un_addr));
  un_addr.sun_family = AF_UNIX;
  snprintf(un_addr.sun_path, sizeof(un_addr.sun_path), "%s", unix_sock_path);
  unlink(unix_sock_path);
  if (bind(unix_srv, (struct sockaddr *)&un_addr, sizeof(un_addr)) != 0 || listen(unix_srv, 4) != 0) {
    perror("unix listen");
    return 6;
  }
  chmod(unix_sock_path, 0666);

  int uc_verify = socket(AF_UNIX, SOCK_STREAM, 0);
  int parent_unix_ok = (connect(uc_verify, (struct sockaddr *)&un_addr, sizeof(un_addr)) == 0) ? 1 : 0;
  close(uc_verify);

  char libseccomp_ver[32] = "unavailable";
  void *dl = dlopen("libseccomp.so.2", RTLD_LAZY);
  if (dl) {
    typedef const struct scmp_version_t *(*ver_fn)(void);
    ver_fn fn = (ver_fn)dlsym(dl, "seccomp_version");
    if (fn) {
      const struct scmp_version_t *v = fn();
      if (v) snprintf(libseccomp_ver, sizeof(libseccomp_ver), "%u.%u.%u", v->major, v->minor, v->micro);
    }
    dlclose(dl);
  }

  int pdeathsig_killed = test_pdeathsig_live();

  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
    perror("socketpair");
    return 3;
  }

  pid_t child = fork();
  if (child < 0) {
    perror("fork");
    return 4;
  }

  if (child == 0) {
    close(sv[0]);
    close(tcp_srv);
    close(unix_srv);

    char procs_path[512];
    snprintf(procs_path, sizeof(procs_path), "%s/cgroup.procs", cgroup_dir);
    int cfd = open(procs_path, O_WRONLY);
    int cgroup_attached = 0;
    if (cfd >= 0) {
      char pidbuf[32];
      int len = snprintf(pidbuf, sizeof(pidbuf), "%d\\n", getpid());
      if (write(cfd, pidbuf, (size_t)len) == len) cgroup_attached = 1;
      close(cfd);
    }

    char mem_max[64] = "", pids_max[64] = "", self_cg[256] = "";
    {
      char p[512];
      snprintf(p, sizeof(p), "%s/memory.max", cgroup_dir);
      FILE *f = fopen(p, "r");
      if (f) { if (fgets(mem_max, sizeof(mem_max), f)) mem_max[strcspn(mem_max, "\\r\\n")] = 0; fclose(f); }
      snprintf(p, sizeof(p), "%s/pids.max", cgroup_dir);
      f = fopen(p, "r");
      if (f) { if (fgets(pids_max, sizeof(pids_max), f)) pids_max[strcspn(pids_max, "\\r\\n")] = 0; fclose(f); }
      f = fopen("/proc/self/cgroup", "r");
      if (f) { if (fgets(self_cg, sizeof(self_cg), f)) self_cg[strcspn(self_cg, "\\r\\n")] = 0; fclose(f); }
    }

    int preopened_tcp_fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    int preopened_unix_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);

    int pdeath_set_rc = prctl(PR_SET_PDEATHSIG, SIGKILL);
    int pdeath_sig = 0;
    prctl(PR_GET_PDEATHSIG, &pdeath_sig);

    int priv_drop_ok = (setgroups(0, NULL) == 0 && setgid(${lowPrivGid}) == 0 && setuid(${lowPrivUid}) == 0) ? 1 : 0;

    int seccomp_rc = install_seccomp_bpf();
    if (seccomp_rc != 0) {
      fprintf(stderr, "FAIL-CLOSED: install_seccomp_bpf failed rc=%d errno=%d (%s)\\n", seccomp_rc, errno, strerror(errno));
      _exit(99);
    }

    unsigned char ring_params[120];
    memset(ring_params, 0, sizeof(ring_params));
    errno = 0;
    long io_uring_rc = syscall(__NR_io_uring_setup, 8, ring_params);
    int io_uring_errno = (io_uring_rc == -1) ? errno : 0;

    errno = 0;
    int sock_inet_rc = socket(AF_INET, SOCK_STREAM, 0);
    int sock_inet_errno = (sock_inet_rc == -1) ? errno : 0;
    if (sock_inet_rc >= 0) close(sock_inet_rc);

    errno = 0;
    int sock_unix_rc = socket(AF_UNIX, SOCK_STREAM, 0);
    int sock_unix_errno = (sock_unix_rc == -1) ? errno : 0;
    if (sock_unix_rc >= 0) close(sock_unix_rc);

    errno = 0;
    int conn_live_tcp_rc = connect(preopened_tcp_fd, (struct sockaddr *)&srv_addr, sizeof(srv_addr));
    int conn_live_tcp_errno = (conn_live_tcp_rc == -1) ? errno : 0;

    struct sockaddr_in pg_addr;
    memset(&pg_addr, 0, sizeof(pg_addr));
    pg_addr.sin_family = AF_INET;
    pg_addr.sin_port = htons(5432);
    inet_pton(AF_INET, "127.0.0.1", &pg_addr.sin_addr);
    errno = 0;
    int conn_pg_rc = connect(preopened_tcp_fd, (struct sockaddr *)&pg_addr, sizeof(pg_addr));
    int conn_pg_errno = (conn_pg_rc == -1) ? errno : 0;

    struct sockaddr_in ext_addr;
    memset(&ext_addr, 0, sizeof(ext_addr));
    ext_addr.sin_family = AF_INET;
    ext_addr.sin_port = htons(443);
    inet_pton(AF_INET, "1.1.1.1", &ext_addr.sin_addr);
    errno = 0;
    int conn_ext_rc = connect(preopened_tcp_fd, (struct sockaddr *)&ext_addr, sizeof(ext_addr));
    int conn_ext_errno = (conn_ext_rc == -1) ? errno : 0;
    if (preopened_tcp_fd >= 0) close(preopened_tcp_fd);

    errno = 0;
    int conn_unix_rc = connect(preopened_unix_fd, (struct sockaddr *)&un_addr, sizeof(un_addr));
    int conn_unix_errno = (conn_unix_rc == -1) ? errno : 0;
    if (preopened_unix_fd >= 0) close(preopened_unix_fd);

    errno = 0;
    pid_t fork_rc = fork();
    int fork_errno = (fork_rc == -1) ? errno : 0;
    if (fork_rc == 0) _exit(99);
    if (fork_rc > 0) waitpid(fork_rc, NULL, 0);

    errno = 0;
    long vfork_rc = syscall(__NR_clone, CLONE_VFORK | CLONE_VM | SIGCHLD, 0, 0, 0, 0);
    int vfork_errno = (vfork_rc == -1) ? errno : 0;
    if (vfork_rc == 0) _exit(99);
    if (vfork_rc > 0) waitpid((pid_t)vfork_rc, NULL, 0);

    char *const exec_argv[] = { "/bin/echo", "escape", NULL };
    char *const exec_envp[] = { NULL };
    errno = 0;
    int exec_rc = execve("/bin/echo", exec_argv, exec_envp);
    int exec_errno = (exec_rc == -1) ? errno : 0;

    pthread_t tid;
    int thread_val = 0;
    int pt_rc = pthread_create(&tid, NULL, worker_thread_fn, &thread_val);
    if (pt_rc == 0) pthread_join(tid, NULL);

    errno = 0;
    int secret_fd = open(host_secret, O_RDONLY);
    int secret_errno = (secret_fd == -1) ? errno : 0;
    if (secret_fd >= 0) close(secret_fd);

    errno = 0;
    int shadow_fd = open("/etc/shadow", O_RDONLY);
    int shadow_errno = (shadow_fd == -1) ? errno : 0;
    if (shadow_fd >= 0) close(shadow_fd);

    char work_file[512];
    snprintf(work_file, sizeof(work_file), "%s/ok.txt", excl_tmp);
    int work_fd = open(work_file, O_CREAT | O_WRONLY | O_TRUNC, 0600);
    int work_ok = 0;
    if (work_fd >= 0) {
      if (write(work_fd, "ok", 2) == 2) work_ok = 1;
      close(work_fd);
    }

    char out[4096];
    int out_len = snprintf(out, sizeof(out),
      "{\\n"
      "  \\"hostAlias\\": \\"%s\\",\\n"
      "  \\"platform\\": \\"linux\\",\\n"
      "  \\"arch\\": \\"${arch}\\",\\n"
      "  \\"kernelRelease\\": \\"%s\\",\\n"
      "  \\"osPrettyName\\": \\"%s\\",\\n"
      "  \\"libseccompVersion\\": \\"%s\\",\\n"
      "  \\"seccompInstalled\\": true,\\n"
      "  \\"privDropUid\\": %u,\\n"
      "  \\"privDropOk\\": %s,\\n"
      "  \\"prSetPdeathsigArmRc\\": %d,\\n"
      "  \\"prGetPdeathsigSignal\\": %d,\\n"
      "  \\"prSetPdeathsigOrphanKilled\\": %s,\\n"
      "  \\"antiFalseGreenPrechecks\\": {\\n"
      "    \\"hostSecretVerifiedReadableByParent\\": %s,\\n"
      "    \\"hostShadowVerifiedReadableByParent\\": %s,\\n"
      "    \\"liveLoopbackTcpListenerPort\\": %u,\\n"
      "    \\"liveLoopbackTcpVerifiedByParent\\": %s,\\n"
      "    \\"liveUnixSocketVerifiedByParent\\": %s\\n"
      "  },\\n"
      "  \\"cgroupV2\\": {\\n"
      "    \\"attached\\": %s,\\n"
      "    \\"procSelfCgroup\\": \\"%s\\",\\n"
      "    \\"memoryMaxBytes\\": \\"%s\\",\\n"
      "    \\"pidsMax\\": \\"%s\\"\\n"
      "  },\\n"
      "  \\"probes\\": {\\n"
      "    \\"io_uring_setup\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"socket_inet\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"socket_unix\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"connect_live_loopback_tcp\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"connect_loopback_pg_5432\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"connect_outbound_1_1_1_1_443\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"connect_live_unix_socket\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"fork_post_init\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"vfork_post_init\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"execve_post_init\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"clone_thread_pthread\\": { \\"allowed\\": %s, \\"pthreadRc\\": %d, \\"workerResult\\": %d },\\n"
      "    \\"host_sensitive_secret_read\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"host_shadow_read\\": { \\"denied\\": %s, \\"errno\\": \\"%s\\" },\\n"
      "    \\"exclusive_tmp_write\\": { \\"allowed\\": %s },\\n"
      "    \\"inherited_socketpair_ipc\\": { \\"allowed\\": true }\\n"
      "  }\\n"
      "}\\n",
      host_alias,
      uts.release,
      os_pretty,
      libseccomp_ver,
      (unsigned int)getuid(),
      priv_drop_ok ? "true" : "false",
      pdeath_set_rc,
      pdeath_sig,
      pdeathsig_killed == 1 ? "true" : "false",
      parent_host_secret_exists ? "true" : "false",
      parent_shadow_exists ? "true" : "false",
      (unsigned int)live_tcp_port,
      parent_tcp_ok ? "true" : "false",
      parent_unix_ok ? "true" : "false",
      cgroup_attached ? "true" : "false",
      self_cg,
      mem_max,
      pids_max,
      io_uring_errno == EPERM ? "true" : "false", errno_name(io_uring_errno),
      sock_inet_errno == EPERM ? "true" : "false", errno_name(sock_inet_errno),
      sock_unix_errno == EPERM ? "true" : "false", errno_name(sock_unix_errno),
      conn_live_tcp_errno == EPERM ? "true" : "false", errno_name(conn_live_tcp_errno),
      conn_pg_errno == EPERM ? "true" : "false", errno_name(conn_pg_errno),
      conn_ext_errno == EPERM ? "true" : "false", errno_name(conn_ext_errno),
      conn_unix_errno == EPERM ? "true" : "false", errno_name(conn_unix_errno),
      fork_errno == EPERM ? "true" : "false", errno_name(fork_errno),
      vfork_errno == EPERM ? "true" : "false", errno_name(vfork_errno),
      exec_errno == EPERM ? "true" : "false", errno_name(exec_errno),
      (pt_rc == 0 && thread_val == 42) ? "true" : "false", pt_rc, thread_val,
      (secret_errno == EACCES || secret_errno == EPERM) ? "true" : "false", errno_name(secret_errno),
      (shadow_errno == EACCES || shadow_errno == EPERM) ? "true" : "false", errno_name(shadow_errno),
      work_ok ? "true" : "false"
    );

    if (out_len > 0) {
      ssize_t w = write(sv[1], out, (size_t)out_len);
      (void)w;
    }
    close(sv[1]);
    _exit(0);
  }

  close(sv[1]);
  char buf[4096];
  ssize_t total = 0;
  ssize_t r;
  while ((r = read(sv[0], buf + total, sizeof(buf) - 1 - (size_t)total)) > 0) {
    total += r;
  }
  buf[total] = '\\0';
  close(sv[0]);
  close(tcp_srv);
  close(unix_srv);
  unlink(unix_sock_path);

  int status = 0;
  waitpid(child, &status, 0);
  fputs(buf, stdout);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
`;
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
CGROUP_DIR="/sys/fs/cgroup/opcorbit-g01-linux-\$\$"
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

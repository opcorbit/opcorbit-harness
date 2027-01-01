import assert from 'node:assert/strict';
import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify, types } from 'node:util';
import { z } from 'zod';
import {
  EXECUTOR_IPC_VERSION as ipcVersion, ExecutorRunRequestFrameSchema, ExecutorRunResultFrameSchema,
  ExecutorToolTicketCallFrameSchema, OsSandboxProfileSchema,
} from '@contracts/executor-ipc';
import { ActorIdSchema, Sha256HexSchema, TenantIdSchema } from '@contracts/identity';
import { OpportunityIdSchema } from '@contracts/opportunity';
import {
  assertNoNestedToolSwap, canonicalizeJson, parseStrictJson, sha256Hex, verifyCanonicalArgsMatch,
} from '@/ai/provider-api/raw-validator';
import { claimControlledTicket } from '../controlled-tool';
import { encodeNdjsonFrame, MAX_IPC_FRAME_BYTES } from '../ipc-host';
import type { RunInOsSandboxOptions } from '../sandbox-runner';
import { SandboxUnsupportedError } from '../sandbox-profiles';
import {
  linuxDelegation, linuxLandlockPreamble, waitForLinuxCgroupReady, type SupportedLinuxArch,
} from './linux-seccomp-runner';

const denied = [
  'fork', 'vfork', 'execve', 'execveat', 'socket', 'connect', 'bind', 'listen', 'accept', 'accept4',
  'sendto', 'recvfrom', 'sendmsg', 'recvmsg', 'sendmmsg', 'recvmmsg', 'socketpair', 'ptrace',
  'process_vm_readv', 'process_vm_writev', 'io_uring_setup', 'io_uring_enter', 'io_uring_register',
  'pidfd_getfd', 'unshare', 'setns', 'bpf',
  'kill', 'tkill', 'tgkill', 'pidfd_send_signal', 'rt_sigqueueinfo', 'rt_tgsigqueueinfo',
];

function buildLinuxControlledTool(arch: SupportedLinuxArch) {
  // arm64 has no separate fork/vfork entry points. Every deny jump is local to its return.
  const syscalls = arch === 'aarch64' ? denied.slice(2) : denied;
  const rules = syscalls.map(name =>
    `  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_${name}, 0, 1),\n  DENY,`,
  ).join('\n');
  return linuxLandlockPreamble() + codec + String.raw`
#include <poll.h>
#include <sys/resource.h>
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
static struct sock_filter filter[] = {
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ${arch === 'aarch64' ? 'AUDIT_ARCH_AARCH64' : 'AUDIT_ARCH_X86_64'}, 1, 0),
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
  BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1), // disallow x32 syscall encoding
  DENY,
${rules}
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone3, 0, 1),
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 3),
  BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
  BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
  DENY,
  BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
};

static long long limit(int resource, rlim_t cap, int apply) {
  struct rlimit r;
  REQUIRE(!getrlimit(resource,&r));
  if (r.rlim_cur < cap) cap = r.rlim_cur;
  REQUIRE(cap > 0);
  if (apply) {
    r.rlim_cur = r.rlim_max = cap;
    REQUIRE(!setrlimit(resource,&r) && !getrlimit(resource,&r));
    REQUIRE(r.rlim_cur == cap && r.rlim_max == cap);
  }
  return (long long)cap;
}

static void send_all(int fd, const char *data, size_t size) {
  while (size) {
    ssize_t n = TEMP_FAILURE_RETRY(write(fd,data,size));
    REQUIRE(n > 0);
    data += n;
    size -= n;
  }
}

// No task channels participate in the membership handshake. Verify the same leaf
// from the child namespace after the parent has checked both controller files.
static void join_leaf(const char *group) {
  char token, line[8192];
  send_all(6,"R",1);
  REQUIRE(TEMP_FAILURE_RETRY(read(6,&token,1)) == 1 && token == 'G');
  REQUIRE(TEMP_FAILURE_RETRY(read(6,&token,1)) == 0 && !close(6));
  FILE *f = fopen("/proc/self/cgroup","r");
  REQUIRE(f);
  int found = 0;
  while (fgets(line,sizeof(line),f)) {
    line[strcspn(line,"\n")] = 0;
    if (!strncmp(line,"0::",3) && !strcmp(line+3,group)) found++;
  }
  REQUIRE(found == 1 && !ferror(f) && !fclose(f));
}

static char control[2048];
static size_t pending;
static int postDonePongSent;

// Control uses the host channel's JSON.stringify order, independently of canonical data frames.
static void pump_control(int done) {
  char buf[1024];
  ssize_t n = TEMP_FAILURE_RETRY(read(3,buf,sizeof(buf)));
  REQUIRE(n >= 0);
  if (!n) _exit(done && postDonePongSent && !pending ? 0 : 129);
  for (ssize_t i = 0; i < n; ++i) {
    REQUIRE(pending < sizeof(control)-1 && buf[i]);
    control[pending++] = buf[i];
    if (buf[i] != '\n') continue;
    control[pending] = 0;
    const char *prefix = "{\"ipcVersion\":\"1.0.0\",\"frameType\":\"control.heartbeat_";
    const char *ping = "ping\",\"channel\":\"control_fd\",";
    if (strncmp(control,prefix,strlen(prefix)) ||
        strncmp(control+strlen(prefix),ping,strlen(ping))) _exit(130);
    control[strlen(prefix)+1] = 'o';
    send_all(4,control,pending);
    if (done) postDonePongSent = 1;
    pending = 0;
  }
}

static size_t receive(int fd, char *dst, size_t max, Sha *hash) {
  size_t size = 0;
  for (;;) {
    struct pollfd fds[] = {{3,POLLIN,0},{fd,POLLIN,0}};
    REQUIRE(TEMP_FAILURE_RETRY(poll(fds,2,-1)) > 0);
    if (fds[0].revents) pump_control(0);
    if (!fds[1].revents) continue;
    ssize_t n = TEMP_FAILURE_RETRY(read(fd,dst+size,max+1-size));
    REQUIRE(n >= 0 && size+(size_t)n <= max);
    if (!n) return size;
    if (hash) update(hash,dst+size,n);
    size += n;
  }
}

static char input[MAX_INPUT+1];
static void exchange(const char *manifest, const char *expected) {
  char authorization[66], actual[65];
  REQUIRE(receive(5,authorization,65,NULL) == 65 && authorization[64] == '\n');
  REQUIRE(!close(5) && strspn(authorization,"0123456789abcdef") == 64);
  Sha hash = initial;
  size_t size = receive(0,input,MAX_INPUT,&hash);
  finish(hash,actual);
  volatile unsigned diff = 0;
  for (int i = 0; i < 64; ++i) diff |= actual[i] ^ authorization[i];
  if (diff) _exit(131);

  cursor = input;
  end = input + size;
  freeNode = nodes;
  freeUnit = units;
  Node *start = parse(0);
  REQUIRE(take() == '\n');
  Node *invoke = parse(0);
  REQUIRE(take() == '\n');
  Node *task = parse(0);
  REQUIRE(task->len < 98304 && take() == '\n' && cursor == end);

  // The final field commits to every canonical start.sandbox byte, including the deny list.
  Node *profile = field(start,"sandbox");
  digest(profile->p,profile->len,actual);
  append("%s,\"%s\"]",manifest,actual);
  digest(output,used,actual);
  REQUIRE(!strcmp(actual,expected));
  Node *payload = validate(start,invoke,task,actual);
  long long version = integer(field(payload,"evidenceVersion"),1,MAX_SAFE);
  Result result = compute(payload,field(payload,"snapshot"),version);
  reply(start,payload,result);
  send_all(1,output,used);
  REQUIRE(!close(1));
  for (;;) pump_control(1);
}

int main(int argc, char **argv) {
  char rules[65];
  if (argc == 2 && !strcmp(argv[1],"--probe")) {
    digest(filter,sizeof(filter),rules);
    printf("[%ld,%llu,%llu,\"%s\",%lld,%lld]\n",landlock_abi(),
      (unsigned long long)landlock_handled,(unsigned long long)landlock_allowed,rules,
      limit(RLIMIT_AS,128*1024*1024,0),limit(RLIMIT_NPROC,32,0));
    return 0;
  }

  // Node has already applied any uid/gid change. Arm only after the final credential change.
  int death = 0;
  REQUIRE(argc == 7 && !prctl(PR_SET_PDEATHSIG,SIGKILL));
  REQUIRE(!prctl(PR_GET_PDEATHSIG,&death) && death == SIGKILL && getppid() == atoi(argv[1]));
  REQUIRE(getuid() && geteuid() == getuid());
  int dir = open(".",O_PATH | O_DIRECTORY | O_CLOEXEC);
  char cwd[4096], scope[65], group[65], kernel[65];
  struct utsname uts;
  REQUIRE(dir >= 0 && getcwd(cwd,sizeof(cwd)) && !uname(&uts));
  digest(cwd,strlen(cwd),scope);
  digest(uts.release,strlen(uts.release),kernel);
  digest(argv[3],strlen(argv[3]),group);
  int sentinel = open(argv[4],O_RDWR | O_NOFOLLOW);
  REQUIRE(sentinel >= 0 && !close(sentinel));
  int grouped = argv[3][0] == '/';
  long long memory = 128*1024*1024, pids = 32;
  if (grouped) {
    REQUIRE(!strcmp(argv[6],"grouped"));
    join_leaf(argv[3]);
  }
  else {
    REQUIRE(!argv[3][0] && !strcmp(argv[6],"unprivileged"));
    memory = limit(RLIMIT_AS,memory,1);
    pids = limit(RLIMIT_NPROC,pids,1);
  }

  long abi = landlock_abi();
  REQUIRE(abi >= 3 && abi == atoi(argv[2]));
  REQUIRE(!prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0) && prctl(PR_GET_NO_NEW_PRIVS,0,0,0,0) == 1);
  int installed = 0;
  REQUIRE(!install_landlock_unprivileged(dir,&installed) && installed == abi);
  struct sock_fprog program = {.len = COUNT(filter), .filter = filter};
  REQUIRE(!prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&program) && prctl(PR_GET_SECCOMP) == SECCOMP_MODE_FILTER);
  REQUIRE(!syscall(__NR_close_range,6,~0U,0));
  REQUIRE(open(argv[4],O_RDONLY) == -1 && errno == EACCES);
  REQUIRE(open(argv[4],O_WRONLY) == -1 && errno == EACCES);
  REQUIRE(truncate(argv[4],0) == -1 && errno == EACCES);
  int writable = open("private",O_CREAT | O_EXCL | O_WRONLY,0600);
  REQUIRE(writable >= 0 && write(writable,"ok",2) == 2 && !close(writable));
  REQUIRE(socket(AF_UNIX,SOCK_STREAM,0) == -1 && errno == EPERM);

  digest(filter,sizeof(filter),rules);
  char manifest[1024];
  int n = snprintf(manifest,sizeof(manifest),
    "[\"linux-controlled-v1\",%d,%llu,%llu,\"%s\",\"%s\",\"%s\",\"%s\",%lld,%lld",
    installed,(unsigned long long)landlock_handled,(unsigned long long)landlock_allowed,
    rules,kernel,scope,group,memory,pids);
  REQUIRE(n > 0 && (size_t)n < sizeof(manifest));
  exchange(manifest,argv[5]);
}
`;
}

const maxRawArgsLength = 8192;
const maxOutputDigests = 64;
const codec = String.raw`#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define REQUIRE(test) do { if (!(test)) _exit(1); } while (0)
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define MAX_SAFE 9007199254740991LL
#define MAX_INPUT 131072
// Even the densest rawArgs array needs two characters per member including separators.
#define MAX_MEMBERS (${maxRawArgsLength} / 2)

// FIPS 180-4, sections 4.2.2, 5 and 6.2. All words and length fields are big endian.
typedef struct {
  uint32_t h[8];
  uint64_t bytes;
  unsigned char block[64];
} Sha;
static const Sha initial = {
  .h = {0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19}
};

static uint32_t rotate(uint32_t x, int bits) {
  return (x >> bits) | (x << (32 - bits));
}

static void compress(Sha *s) {
  static const uint32_t k[] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  };
  uint32_t w[64] = {0};
  for (int i = 0; i < 64; ++i) w[i/4] = w[i/4] << 8 | s->block[i];
  for (int i = 16; i < 64; ++i) {
    uint32_t x = w[i-15], y = w[i-2];
    w[i] = w[i-16] + (rotate(x,7) ^ rotate(x,18) ^ (x>>3))
         + w[i-7] + (rotate(y,17) ^ rotate(y,19) ^ (y>>10));
  }
  uint32_t a=s->h[0], b=s->h[1], c=s->h[2], d=s->h[3];
  uint32_t e=s->h[4], f=s->h[5], g=s->h[6], h=s->h[7];
  for (int i = 0; i < 64; ++i) {
    uint32_t t = h + (rotate(e,6)^rotate(e,11)^rotate(e,25)) + ((e&f)^(~e&g)) + k[i] + w[i];
    uint32_t u = (rotate(a,2)^rotate(a,13)^rotate(a,22)) + ((a&b)^(a&c)^(b&c));
    h=g; g=f; f=e; e=d+t;
    d=c; c=b; b=a; a=t+u;
  }
  uint32_t add[] = {a,b,c,d,e,f,g,h};
  for (int i = 0; i < 8; ++i) s->h[i] += add[i];
}

static void update(Sha *s, const void *data, size_t n) {
  const unsigned char *bytes = data;
  while (n--) {
    s->block[s->bytes++ % 64] = *bytes++;
    if (s->bytes % 64 == 0) compress(s);
  }
}

static void finish(Sha s, char out[65]) {
  uint64_t bits = s.bytes * 8;
  update(&s, "\x80", 1);
  while (s.bytes % 64 != 56) update(&s, "\0", 1);
  for (int shift = 56; shift >= 0; shift -= 8) {
    unsigned char byte = bits >> shift;
    update(&s, &byte, 1);
  }
  for (int i = 0; i < 8; ++i) snprintf(out + 8*i, 9, "%08x", s.h[i]);
}

static void digest(const void *data, size_t n, char out[65]) {
  Sha s = initial;
  update(&s, data, n);
  finish(s, out);
}

// A node covers its original canonical bytes. next skips its entire subtree.
// Keep decoded UTF-16 for the same key ordering and string bounds as the JS host.
typedef struct Node {
  const char *p;
  int len, count;
  long long number;
  uint16_t *text;
  struct Node *next;
} Node;
static Node nodes[16384], *freeNode;
static uint16_t units[MAX_INPUT], *freeUnit;
static const char *cursor, *end;
#define RAW(v) (v)->len, (v)->p
#define EACH(item, container) for (Node *item = (container)+1; item < (container)->next; item = item->next)

static int literal(Node *v, const char *s) {
  return v->len == (int)strlen(s) && !memcmp(v->p, s, v->len);
}
static int string_is(Node *v, const char *s) {
  return *v->p == '"' && v->len == (int)strlen(s)+2 && !memcmp(v->p+1, s, v->len-2);
}
static int same(Node *a, Node *b) {
  return a->len == b->len && !memcmp(a->p, b->p, a->len);
}
static unsigned take(void) {
  REQUIRE(cursor < end);
  return (unsigned char)*cursor++;
}

static unsigned scalar(unsigned c) {
  REQUIRE(c >= 32);
  if (c == '\\') {
    unsigned esc = take();
    const char *shortForms = "\"\\bfnrt";
    const char *match = esc ? strchr(shortForms, esc) : NULL;
    if (match) return "\"\\\b\f\n\r\t"[match-shortForms];
    // JSON.stringify escapes only the remaining C0 controls this way.
    REQUIRE(esc == 'u' && take() == '0' && take() == '0');
    unsigned value = 0;
    for (int i = 0; i < 2; ++i) {
      unsigned digit = take();
      REQUIRE((digit >= '0' && digit <= '9') || (digit >= 'a' && digit <= 'f'));
      value = value*16 + (digit <= '9' ? digit-'0' : digit-'a'+10);
    }
    REQUIRE(value && value < 32 && !strchr("\b\f\n\r\t", value));
    return value;
  }
  if (c < 128) return c;
  REQUIRE(c >= 0xc2 && c <= 0xf4);
  int n = c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
  unsigned value = c & (0x3f >> n);
  for (int i = 0; i < n; ++i) {
    unsigned byte = take();
    REQUIRE((byte & 0xc0) == 0x80);
    value = (value << 6) | (byte & 63);
  }
  REQUIRE((n < 2 || value >= 0x800) && (n < 3 || value >= 0x10000));
  REQUIRE(value <= 0x10ffff && (value < 0xd800 || value > 0xdfff));
  return value;
}

static int before(Node *left, Node *right) {
  for (int i = 0; i < left->count && i < right->count; ++i) {
    if (left->text[i] != right->text[i]) return left->text[i] < right->text[i];
  }
  return left->count < right->count;
}

static Node *parse(int depth) {
  REQUIRE(depth <= 16 && freeNode < nodes + COUNT(nodes));
  Node *v = freeNode++;
  *v = (Node){.p = cursor};
  unsigned c = take();
  if (c == '"') {
    v->text = freeUnit;
    while ((c = take()) != '"') {
      unsigned cp = scalar(c);
      if (cp >= 0x10000) {
        cp -= 0x10000;
        *freeUnit++ = 0xd800 + (cp >> 10);
        cp = 0xdc00 + (cp & 1023);
      }
      *freeUnit++ = cp;
    }
    v->count = freeUnit - v->text;
  } else if (c == '{' || c == '[') {
    char close = c == '{' ? '}' : ']';
    Node *previous = NULL;
    if (cursor < end && *cursor != close) {
      do {
        if (v->count++) REQUIRE(take() == ',');
        REQUIRE(v->count <= MAX_MEMBERS);
        if (c == '{') {
          REQUIRE(cursor < end && *cursor == '"');
          Node *key = parse(depth);
          REQUIRE(!previous || before(previous, key));
          REQUIRE(!string_is(key,"__proto__") && !string_is(key,"prototype") && !string_is(key,"constructor"));
          REQUIRE(take() == ':');
          previous = key;
        }
        parse(depth+1);
      } while (cursor < end && *cursor != close);
    }
    REQUIRE(take() == (unsigned)close);
  } else if (c == 't' || c == 'f' || c == 'n') {
    const char *suffix = c == 't' ? "rue" : c == 'f' ? "alse" : "ull";
    while (*suffix) REQUIRE(take() == (unsigned)*suffix++);
  } else {
    int negative = c == '-';
    if (negative) c = take();
    REQUIRE(c >= '0' && c <= '9' && !(negative && c == '0'));
    v->number = c - '0';
    if (c != '0') {
      while (cursor < end && *cursor >= '0' && *cursor <= '9') {
        v->number = v->number*10 + (*cursor++ - '0');
        REQUIRE(v->number <= MAX_SAFE);
      }
    }
    if (negative) v->number = -v->number;
  }
  v->len = cursor - v->p;
  v->next = freeNode;
  return v;
}

static Node *get(Node *obj, const char *key) {
  REQUIRE(*obj->p == '{');
  for (Node *p = obj+1; p < obj->next; p = (p+1)->next) {
    if (string_is(p, key)) return p+1;
  }
  return NULL;
}
static Node *field(Node *obj, const char *key) {
  Node *v = get(obj, key);
  REQUIRE(v);
  return v;
}
static void keys(Node *obj, const char *names) {
  REQUIRE(*obj->p == '{');
  for (Node *p = obj+1; p < obj->next; p = (p+1)->next) {
    size_t n = strcspn(names, " ");
    REQUIRE(n && n+2 == (size_t)p->len && !memcmp(p->p+1, names, n));
    names += n;
    if (*names) names++;
  }
  REQUIRE(!*names);
}
static long long integer(Node *v, long long min, long long max) {
  REQUIRE(*v->p >= '0' && *v->p <= '9' && v->number >= min && v->number <= max);
  return v->number;
}
static Node *id(Node *v) {
  REQUIRE(*v->p == '"' && v->count >= 1 && v->count <= 128);
  return v;
}
static void hex(Node *v) {
  REQUIRE(*v->p == '"' && v->len == 66 && strspn(v->p+1, "0123456789abcdef") == 64);
}
static void verify_digest(Node *v, Node *expected) {
  char hash[65];
  digest(v->p, v->len, hash);
  REQUIRE(string_is(expected, hash));
}

typedef struct {
  char simple[128];
  Node *values[32];
  int count, truncated;
} Result;

static const char *boolean(int value) {
  return value ? "true" : "false";
}

static Result compute(Node *p, Node *snapshot, long long version) {
  Node *op = field(p,"op"), *args = field(p,"args"), *raw = field(p,"rawArgs");
  Node *rows = field(snapshot,"rows"), *cut = field(snapshot,"truncated");
  REQUIRE(*rows->p == '[' && rows->count <= 32);
  REQUIRE(literal(cut,"true") || literal(cut,"false"));
  Result r = {.truncated = literal(cut,"true")};
  if (string_is(op,"lookup")) {
    keys(args, "id limit");
    Node *key = id(field(args,"id")), *limit = field(args,"limit");
    REQUIRE(same(key, field(raw,"id")));
    Node *signed_limit = get(raw,"limit");
    REQUIRE(signed_limit ? same(limit,signed_limit) : literal(limit,"10"));
    long long cap = integer(limit,1,32);
    EACH(row, rows) {
      keys(row, "id value");
      Node *value = id(field(row,"value"));
      if (!same(id(field(row,"id")),key)) continue;
      if (r.count < cap) r.values[r.count++] = value;
      else r.truncated = 1;
    }
    if (!r.count) strcpy(r.simple, "{\"missing\":true}");
    return r;
  }
  REQUIRE(same(raw,args));
  if (string_is(op,"quote_line_total")) {
    keys(args,"quantity unitFen");
    REQUIRE(!rows->count);
    long long unit = integer(field(args,"unitFen"),0,1000000000);
    long long qty = integer(field(args,"quantity"),1,100000);
    snprintf(r.simple,sizeof(r.simple),"{\"totalFen\":%lld}",unit*qty);
  } else if (string_is(op,"verify_opportunity") || string_is(op,"opportunity_evidence_read")) {
    keys(args,"opportunityId");
    Node *target = field(args,"opportunityId");
    REQUIRE(same(target,field(p,"targetResourceId")) && target->len >= 5 && target->len <= 66);
    REQUIRE(target->p[1] != '-' && target->p[1] != '_');
    REQUIRE(strspn(target->p+1,"abcdefghijklmnopqrstuvwxyz0123456789_-") == (size_t)target->len-2);
    if (string_is(op,"verify_opportunity")) {
      REQUIRE(!rows->count);
      snprintf(r.simple,sizeof(r.simple),"{\"evidenceVersion\":%lld,\"matched\":true}",version);
    } else {
      int count = 0;
      EACH(row, rows) {
        keys(row,"evidenceVersion outputDigests receiptId");
        integer(field(row,"evidenceVersion"),1,version);
        Node *hashes = field(row,"outputDigests"), *receipt = id(field(row,"receiptId"));
        REQUIRE(*hashes->p == '[' && hashes->count >= 1 && hashes->count <= ${maxOutputDigests});
        EACH(hash, hashes) hex(hash);
        Node *prior = rows+1;
        while (prior < row && !same(field(prior,"receiptId"),receipt)) prior = prior->next;
        if (prior == row) count++;
      }
      snprintf(r.simple,sizeof(r.simple),"{\"count\":%d,\"truncated\":%s}",count,boolean(r.truncated));
    }
  } else {
    int price = string_is(op,"fetch_quote");
    REQUIRE(price || string_is(op,"verify_stock"));
    keys(args,price ? "sku" : "qty sku");
    Node *sku = id(field(args,"sku"));
    long long qty = price ? 0 : integer(field(args,"qty"),1,100000);
    strcpy(r.simple,"{\"missing\":true}");
    int found = 0;
    EACH(row, rows) {
      keys(row,price ? "sku unitFen" : "available sku");
      long long n = price ? integer(field(row,"unitFen"),0,1000000000)
                          : integer(field(row,"available"),0,MAX_SAFE);
      if (same(id(field(row,"sku")),sku) && !found) {
        found = 1;
        if (price) snprintf(r.simple,sizeof(r.simple),"{\"unitFen\":%lld}",n);
        else snprintf(r.simple,sizeof(r.simple),"{\"inStock\":%s}",boolean(n >= qty));
      }
    }
  }
  return r;
}

static void validate_nonce(Node *v) {
  REQUIRE(*v->p == '"' && v->len == 38 && v->p[15] == '4' && strchr("89ab",v->p[20]));
  for (int i = 1; i <= 36; ++i) {
    int dash = i == 9 || i == 14 || i == 19 || i == 24;
    REQUIRE(dash ? v->p[i] == '-' : strchr("0123456789abcdef",v->p[i]) != NULL);
  }
}

static Node *validate(Node *start, Node *invoke, Node *task, const char *policy) {
  keys(start,"allowedToolNames channel controlEpoch creditBudget executionId executionMode frameType inputDigest "
             "ipcVersion maxRetries maxSteps policyEpoch recoveryId runId sandbox tenantId timeoutMs toolCallConcurrency");
  keys(invoke,"atomicsEpochCheckedAtEgress callId channel frameType ipcVersion runId ticketId");
  keys(task,"envelopeType ipcVersion payload runId");
  Node *p = field(task,"payload");
  keys(p,"approvalDigest args callId canonicalArgsSha256 controlEpoch destination evidenceVersion executionId "
         "executionMode index kind nonce op operationId policyEpoch purpose rawArgs rawCaptureSha256 recoveryId "
         "runId sandboxProfileDigest snapshot snapshotDigest step targetResourceId tenantId ticketId toolName version");
  REQUIRE(string_is(field(start,"frameType"),"executor.run.start"));
  REQUIRE(string_is(field(invoke,"frameType"),"executor.tool.invoke_ticket"));
  REQUIRE(string_is(field(task,"envelopeType"),"task_payload"));
  REQUIRE(string_is(field(start,"channel"),"data_fd") && string_is(field(invoke,"channel"),"data_fd"));
  REQUIRE(literal(field(invoke,"atomicsEpochCheckedAtEgress"),"true"));
  Node *frames[] = {start,invoke,task};
  for (int i = 0; i < 3; ++i) {
    REQUIRE(string_is(field(frames[i],"ipcVersion"),"1.0.0"));
    REQUIRE(same(field(frames[i],"runId"),field(p,"runId")));
  }
  const char *bound[] = {"executionId","executionMode","tenantId","recoveryId","policyEpoch","controlEpoch"};
  for (size_t i = 0; i < COUNT(bound); ++i) REQUIRE(same(field(start,bound[i]),field(p,bound[i])));
  const char *ids[] = {"executionId","runId","recoveryId","callId","ticketId","operationId","targetResourceId",
                       "tenantId","purpose","destination"};
  for (size_t i = 0; i < COUNT(ids); ++i) id(field(p,ids[i]));
  REQUIRE(same(field(invoke,"callId"),field(p,"callId")) && same(field(invoke,"ticketId"),field(p,"ticketId")));
  REQUIRE(literal(field(start,"maxSteps"),"1") && literal(field(start,"maxRetries"),"0"));
  REQUIRE(literal(field(start,"toolCallConcurrency"),"1") && literal(field(start,"creditBudget"),"1"));
  integer(field(start,"timeoutMs"),1,180000);
  integer(field(p,"step"),0,15);
  integer(field(p,"index"),0,63);
  integer(field(p,"policyEpoch"),0,MAX_SAFE);
  integer(field(p,"controlEpoch"),1,MAX_SAFE);
  hex(field(p,"approvalDigest"));
  hex(field(p,"rawCaptureSha256"));
  validate_nonce(field(p,"nonce"));
  Node *mode = field(p,"executionMode"), *names = field(start,"allowedToolNames");
  REQUIRE(string_is(mode,"byok") || string_is(mode,"n1x_vllm"));
  REQUIRE(literal(field(p,"version"),"1") && string_is(field(p,"kind"),"controlled_tool"));
  REQUIRE(*names->p == '[' && names->count == 1 && same(names+1,field(p,"op")));
  REQUIRE(same(field(p,"op"),field(p,"toolName")) && string_is(field(p,"sandboxProfileDigest"),policy));
  Node *snap = field(p,"snapshot");
  keys(snap,"actorId conversationId evidenceVersion rows targetResourceId tenantId truncated");
  id(field(snap,"actorId"));
  id(field(snap,"conversationId"));
  REQUIRE(same(field(snap,"targetResourceId"),field(p,"targetResourceId")));
  REQUIRE(same(field(snap,"tenantId"),field(p,"tenantId")));
  REQUIRE(same(field(snap,"evidenceVersion"),field(p,"evidenceVersion")));
  verify_digest(field(p,"rawArgs"),field(p,"canonicalArgsSha256"));
  verify_digest(snap,field(p,"snapshotDigest"));
  verify_digest(p,field(start,"inputDigest"));
  return p;
}

static char output[65536];
static size_t used;
static void append(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(output+used, sizeof(output)-used, format, args);
  va_end(args);
  REQUIRE(n >= 0 && (size_t)n < sizeof(output)-used);
  used += n;
}

// Merge canonical binding members with the three new fields, preserving original string bytes.
static void reply(Node *start, Node *p, Result r) {
  struct timespec ts;
  struct tm utc;
  char date[32], hash[65];
  REQUIRE(!clock_gettime(CLOCK_REALTIME,&ts) && gmtime_r(&ts.tv_sec,&utc));
  REQUIRE(strftime(date,sizeof(date),"%Y-%m-%dT%H:%M:%S",&utc));
  for (;;) {
    used = 0;
    append("{\"envelopeType\":\"task_output\",\"ipcVersion\":\"1.0.0\",\"payload\":");
    size_t begin = used;
    append("{");
    for (Node *key = p+1; key < p->next; key = (key+1)->next) {
      if (string_is(key,"args") || string_is(key,"kind") || string_is(key,"op") ||
          string_is(key,"rawArgs") || string_is(key,"snapshot")) continue;
      if (key != p+1) append(",");
      if (string_is(key,"nonce")) append("\"inputDigest\":%.*s,",RAW(field(start,"inputDigest")));
      if (string_is(key,"runId")) {
        append("\"result\":");
        if (r.count) {
          append("{\"truncated\":%s,\"values\":[",boolean(r.truncated));
          for (int i=0; i<r.count; ++i) append("%s%.*s",i ? "," : "",RAW(r.values[i]));
          append("]},");
        } else append("%s,",r.simple);
      }
      if (string_is(key,"version")) append("\"uid\":%u,",(unsigned)getuid());
      append("%.*s:%.*s",RAW(key),RAW((key+1)));
    }
    append("}");
    digest(output+begin,used-begin,hash);
    append(",\"runId\":%.*s}\n",RAW(field(p,"runId")));
    append("{\"channel\":\"data_fd\",\"executionId\":%.*s,\"finishedAt\":\"%s.%03ldZ\","
           "\"frameType\":\"executor.run.finished\",\"ipcVersion\":\"1.0.0\",\"outputDigest\":\"%s\","
           "\"runId\":%.*s,\"stopReason\":\"completed\",\"toolCallsExecuted\":1}\n",
           RAW(field(p,"executionId")),date,ts.tv_nsec/1000000,hash,RAW(field(p,"runId")));
    if (used <= 8192) return;
    REQUIRE(r.count > 1);
    r.count--;
    r.truncated = 1;
  }
}
`;

type Leaf = { dir: string; group: string };
const unsupported = (message: string) => new SandboxUnsupportedError('linux', message);
const read = (file: string) => fs.readFileSync(file, 'utf8').trimEnd();
const membership = (text: string) => text.split('\n').find(line => line.startsWith('0::'))?.slice(3);

function verifyLeaf(leaf: Leaf, pid: number, readFile = read) {
  assert(membership(readFile(`/proc/${pid}/cgroup`)) === leaf.group, 'Wrong cgroup path');
  assert(readFile(path.join(leaf.dir, 'cgroup.procs')) === String(pid), 'Wrong cgroup member');
  assert(readFile(path.join(leaf.dir, 'memory.max')) === String(128 * 1024 * 1024), 'Wrong memory.max');
  assert(readFile(path.join(leaf.dir, 'pids.max')) === '32', 'Wrong pids.max');
}

function configureLeaf(leaf: Leaf, pid: number) {
  const limits = { 'memory.max': 128 * 1024 * 1024, 'pids.max': 32, 'cgroup.procs': pid };
  for (const [name, n] of Object.entries(limits)) fs.writeFileSync(path.join(leaf.dir, name), String(n));
  verifyLeaf(leaf, pid);
}

const execute = promisify(execFile);
const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', NODE_ENV: 'production' };
const measured = z.tuple([
  z.int().min(3), z.int().positive(), z.int().positive(), z.string().regex(/^[0-9a-f]{64}$/),
  z.int().positive().max(128 * 1024 * 1024), z.int().positive().max(32),
]);

// Cache only private executable bytes. Every admission probes the running kernel and
// inherited limits again, and every tool invocation gets a new executable and process.
let compiled: Buffer | undefined;
async function prepareLinuxLaunch(
  launch: string, tmp: string, lowPrivOsUser: string, deadline: number, abortSignal?: AbortSignal,
) {
  if (os.type() !== 'Linux' || !['x64', 'arm64'].includes(process.arch)) {
    throw unsupported('Unsupported kernel or arch');
  }
  const binary = path.join(launch, 'controlled-tool');
  const sentinel = path.join(launch, 'sentinel');
  const options = () => ({
    cwd: launch, env: { ...env, TMPDIR: launch }, signal: abortSignal, killSignal: 'SIGKILL' as const,
    timeout: Math.max(1, Math.ceil(deadline - performance.now())), maxBuffer: 16384,
  });
  let probe;
  let stage = compiled ? 'worker installation' : 'gcc compilation';
  try {
    if (!compiled) {
      const file = binary + '.c';
      const source = buildLinuxControlledTool(process.arch === 'arm64' ? 'aarch64' : 'x86_64');
      fs.writeFileSync(file, source, { mode: 0o400, flag: 'wx' });
      await execute('/usr/bin/gcc', ['-O2', '-Wall', '-Wextra', '-o', binary, file], options());
      compiled = fs.readFileSync(binary);
      fs.unlinkSync(file);
    } else fs.writeFileSync(binary, compiled, { mode: 0o500, flag: 'wx' });
    fs.chmodSync(binary, 0o555);
    stage = 'Landlock probe';
    const { stdout } = await execute(binary, ['--probe'], options());
    probe = measured.parse(JSON.parse(stdout));
  } catch (cause) {
    abortSignal?.throwIfAborted();
    const failure: ExecFileException = cause instanceof Error ? cause : new Error('Unknown launch failure');
    const timedOut = failure.killed && failure.signal === 'SIGKILL' && failure.code === null;
    if (timedOut || performance.now() >= deadline) throw new Error('Controlled tool timeout', { cause });
    const detail = failure.code ?? failure.signal ?? failure.name;
    const error = unsupported(`Linux controlled tools require gcc, UAPI headers and Landlock ABI >= 3 (${stage}, ${detail})`);
    // Retain compiler stderr and paths for local diagnostics without copying them into the public message.
    Object.defineProperty(error, 'cause', { value: cause });
    throw error;
  }

  const [abi, handled, allowed, rules, addressSpace, processes] = probe;
  const uid = process.getuid!();
  if (process.geteuid!() !== uid) throw unsupported('Ambiguous Linux credentials');
  const delegation = linuxDelegation(uid, read('/proc/self/cgroup'), read('/proc/self/mountinfo'));
  const suffix = 'opcorbit-' + randomUUID();
  const leaf = delegation && {
    dir: path.join(delegation.directory, suffix), group: path.join(delegation.group, suffix),
  };
  const profile = OsSandboxProfileSchema.parse({
    platform: 'linux', exclusiveTmpDir: tmp, lowPrivOsUser, prewarmProvenNeverDispatched: false,
    denyAllNetwork: true, denyLoopback: true, denyUnixSockets: true, denyForkExecPostInit: true,
    ipcTransport: 'inherited_anonymous_socketpair', pgAuthMode: 'scram-sha-256',
    executorExcludedFromPgHba: true, hostSensitiveFileReadProbeBlocked: true,
    deniedSyscalls: [...denied, 'clone3'], allowCloneThread: true, prSetPdeathsig: true,
    ...(leaf ? { mechanism: 'seccomp_bpf', cgroupV2Enabled: true, cgroupMaxMemoryMb: 128 } : {
      mechanism: 'landlock_seccomp_bpf', cgroupV2Enabled: false, noNewPrivs: true,
      seccompInstalled: true, landlockTruncateHandled: true, landlockAbi: abi,
      rlimitAsBytes: addressSpace, rlimitNproc: processes,
    }),
  });
  const group = leaf?.group ?? '';
  const digest = sha256Hex(canonicalizeJson([
    'linux-controlled-v1', abi, handled, allowed, rules, sha256Hex(os.release()), sha256Hex(fs.realpathSync(tmp)),
    sha256Hex(group), leaf ? 128 * 1024 * 1024 : addressSpace, leaf ? 32 : processes,
    sha256Hex(canonicalizeJson(profile)),
  ]));
  fs.writeFileSync(sentinel, suffix, { mode: 0o600, flag: 'wx' });
  let created = false;
  return {
    profile, digest, binary, sentinel, env, abi,
    args: [String(process.pid), String(abi), group, sentinel, digest, leaf ? 'grouped' : 'unprivileged'],
    attach: leaf ? async (child: ChildProcess, guard: () => void) => {
      assert(child.pid);
      const gate = await waitForLinuxCgroupReady(child, deadline, abortSignal);
      guard();
      fs.mkdirSync(leaf.dir);
      created = true;
      configureLeaf(leaf, child.pid);
      guard();
      gate.end('G');
    } : undefined,
    cleanup() {
      if (leaf && created) {
        fs.rmdirSync(leaf.dir);
        created = false;
      }
    },
    verify() {
      assert(read(sentinel) === suffix && read(path.join(tmp, 'private')) === 'ok');
    },
  };
}

// Bind the consumed ticket and copy all caller-owned data before asynchronous compilation.
// Only the measured Linux policy and its digest are deferred until the probe has returned.
const id = z.string().min(1).max(128);
const price = z.int().min(0).max(1_000_000_000);
const qty = z.int().min(1).max(100_000);
const missing = z.strictObject({ missing: z.literal(true) });
const opportunity = z.strictObject({ opportunityId: OpportunityIdSchema });
const operations = {
  quote_line_total: {
    args: z.strictObject({ unitFen: price, quantity: qty }), row: z.never(),
    result: z.strictObject({ totalFen: z.int().min(0).max(100_000_000_000_000) }),
  },
  verify_opportunity: {
    args: opportunity, row: z.never(),
    result: z.strictObject({ evidenceVersion: z.int().positive(), matched: z.literal(true) }),
  },
  opportunity_evidence_read: {
    args: opportunity,
    row: z.strictObject({
      receiptId: id, evidenceVersion: z.int().positive(), outputDigests: z.array(Sha256HexSchema).min(1).max(maxOutputDigests),
    }),
    result: z.strictObject({ count: z.int().min(0).max(32), truncated: z.boolean() }),
  },
  fetch_quote: {
    args: z.strictObject({ sku: id }), row: z.strictObject({ sku: id, unitFen: price }),
    result: z.union([missing, z.strictObject({ unitFen: price })]),
  },
  verify_stock: {
    args: z.strictObject({ sku: id, qty }), row: z.strictObject({ sku: id, available: z.int().nonnegative() }),
    result: z.union([missing, z.strictObject({ inStock: z.boolean() })]),
  },
  lookup: {
    args: z.strictObject({ id, limit: z.int().min(1).max(32) }), row: z.strictObject({ id, value: id }),
    result: z.union([missing, z.strictObject({ values: z.array(id).min(1).max(32), truncated: z.boolean() })]),
  },
};

function inspect(value: unknown, depth = 0): void {
  assert(depth <= 16);
  if (typeof value === 'number') assert(Number.isSafeInteger(value));
  if (typeof value === 'string') assert(!/[\0\uD800-\uDFFF]/u.test(value));
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return;
  assert(typeof value === 'object', 'Only JSON data may enter a controlled task');
  assert(!types.isProxy(value) && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value)));
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) assert(keys.pop() === 'length' && keys.length === value.length);
  for (const [i, key] of keys.entries()) {
    if (Array.isArray(value)) assert(key === String(i));
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    assert(typeof key === 'string' && d.enumerable && 'value' in d);
    inspect(d.value, depth + 1);
  }
}

function authorize(options: RunInOsSandboxOptions, timeoutMs: number) {
  const ticket = claimControlledTicket(options);
  const auth = options.authorization;
  const input = options.task;
  assert(auth && input.kind === 'controlled_tool');
  inspect(input);
  const { tickets, actorId, conversationId, targetResourceId, opportunityId, evidenceVersion } = auth;
  const { tenantId, runId, executionId, recoveryId, executionMode, policyEpoch, controlEpoch } = options;
  const { toolName, purpose, destination, approvalRef, rawCapture } = ticket;
  assert(typeof input.op === 'string' && input.op === toolName && Object.hasOwn(operations, input.op));
  const op = input.op;
  const spec = operations[op];
  const task = z.strictObject({
    kind: z.literal('controlled_tool'), op: z.literal(op), args: spec.args, rawArgs: z.string().max(maxRawArgsLength),
    step: z.int().min(0).max(15), index: z.int().min(0).max(63), ticketId: id, callId: id, operationId: id,
    canonicalArgsSha256: Sha256HexSchema,
    snapshot: z.strictObject({
      actorId: ActorIdSchema, conversationId: id, tenantId: TenantIdSchema, targetResourceId: id,
      evidenceVersion: z.int().positive(), rows: z.array(spec.row), truncated: z.boolean(),
    }),
  }).parse(input);
  const { args, step, index, ticketId, callId, operationId, canonicalArgsSha256, snapshot } = task;
  const { rows, truncated, ...scope } = snapshot;
  assert.deepEqual(scope, { tenantId, actorId, conversationId, targetResourceId, evidenceVersion });
  const shared = { tenantId, runId, policyEpoch, controlEpoch, operationId, callId, targetResourceId, evidenceVersion };
  assert(Object.entries(shared).every(([k,v]) => ticket[k as keyof typeof shared] === v));
  assert.deepEqual(options.allowedToolNames, [op]);
  assert(executionMode === 'byok' || executionMode === 'n1x_vllm');
  assert(rawCapture.capturePoint === (executionMode === 'byok' ? 'byok_sse_raw_bytes' : 'n1x_vllm_raw_response'));
  assert(opportunityId === null || OpportunityIdSchema.parse(opportunityId) === targetResourceId);
  if ('opportunityId' in args) assert(args.opportunityId === opportunityId);
  if (op !== 'opportunity_evidence_read') assert(rows.length <= 32);
  else assert(rows.every(row => 'evidenceVersion' in row && row.evidenceVersion <= evidenceVersion));
  const rawArgs = parseStrictJson(task.rawArgs);
  inspect(rawArgs);
  assertNoNestedToolSwap({ toolName, args: rawArgs });
  assert(verifyCanonicalArgsMatch(rawCapture.canonicalArgsSha256, rawArgs) === canonicalArgsSha256);
  const projected = op === 'lookup' ? z.object({ id, limit: z.int().default(10) }).parse(rawArgs) : rawArgs;
  assert(canonicalizeJson(args) === canonicalizeJson(projected));
  const binding = {
    ...shared, executionId, recoveryId, executionMode, toolName, step, index, ticketId, purpose, destination,
    approvalDigest: sha256Hex(approvalRef), rawCaptureSha256: rawCapture.rawPayloadSha256, canonicalArgsSha256,
    nonce: randomUUID(), version: 1,
  };
  const check = () => {
    assert(tickets.getTicket(ticketId) === ticket && !tickets.isOperationExcluded(operationId));
    assert(Date.now() < Date.parse(ticket.expiresAt), 'Expired ticket');
  };
  const envelope = { ipcVersion, runId };
  const line = (value: unknown) => encodeNdjsonFrame(value, canonicalizeJson);
  const digest = (value: unknown) => sha256Hex(canonicalizeJson(value));
  function bind({ profile: sandbox, digest: sandboxProfileDigest }: Awaited<ReturnType<typeof prepareLinuxLaunch>>) {
    const selected = rows.slice(0, 32);
    function encode() {
      const snapshot = { ...scope, rows: selected, truncated: truncated || selected.length < rows.length };
      const receipt = { ...binding, sandboxProfileDigest, snapshotDigest: digest(snapshot) };
      const payload = { ...receipt, kind: task.kind, op, rawArgs, args, snapshot };
      return { receipt, inputDigest: digest(payload), frame: line({ ...envelope, envelopeType: 'task_payload', payload }) };
    }
    let request = encode();
    while (Buffer.byteLength(request.frame) > 96 * 1024) {
      assert(selected.pop());
      request = encode();
    }
    const { inputDigest, receipt, frame } = request;
    const start = ExecutorRunRequestFrameSchema.parse({
      ...binding, ipcVersion, channel: 'data_fd', frameType: 'executor.run.start', allowedToolNames: [op],
      maxSteps: 1, maxRetries: 0, toolCallConcurrency: 1, creditBudget: 1, timeoutMs, sandbox, inputDigest,
    });
    return {
      check,
      async send(fd5: Writable, fd0: Writable, guard: () => void) {
        guard();
        const invoke = ExecutorToolTicketCallFrameSchema.parse({
          ...envelope, channel: 'data_fd', frameType: 'executor.tool.invoke_ticket', callId, ticketId,
          atomicsEpochCheckedAtEgress: true,
        });
        const bytes = Buffer.from(line(start) + line(invoke) + frame);
        assert(bytes.length <= Math.min(MAX_IPC_FRAME_BYTES, 128 * 1024));
        await pipeline([sha256Hex(bytes) + '\n'], fd5);
        guard();
        await pipeline([bytes], fd0);
      },
      async read(stream: Readable) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          assert(size <= 8192);
          chunks.push(chunk);
        }
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
        const [first, last, ...tail] = text.split('\n');
        assert(first && last && tail.length === 1 && !tail[0]);
        const schema = z.object({ uid: z.int().nonnegative(), result: spec.result });
        const { uid, result } = z.object({ payload: schema }).parse(parseStrictJson(first)).payload;
        if ('matched' in result) assert(result.evidenceVersion === evidenceVersion);
        const payload = { ...receipt, inputDigest, uid, result };
        const resultFrame = ExecutorRunResultFrameSchema.strict().parse(parseStrictJson(last));
        assert(resultFrame.executionId === executionId && resultFrame.runId === runId);
        assert(resultFrame.stopReason === 'completed' && resultFrame.toolCallsExecuted === 1);
        assert(resultFrame.outputDigest && timingSafeEqual(Buffer.from(resultFrame.outputDigest), Buffer.from(digest(payload))));
        assert(text === line({ ...envelope, envelopeType: 'task_output', payload }) + line(resultFrame));
        return { resultFrame, taskOutput: result, uid };
      },
    };
  }
  return { check, bind };
}

export const linuxControlledTool = Object.freeze({
  authorize, prepareLinuxLaunch, buildLinuxControlledTool, verifyLeaf,
});

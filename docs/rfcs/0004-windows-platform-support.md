# RFC 0004. Windows platform support, phase 1

- **Status:** Draft
- **Author:** Zhuocheng-Lang
- **Design:** `04-runtime-architecture.md` §2, `05-durability-and-containment.md` §1
- **Spec:** none

## Decisions taken with this draft

Four questions are settled here so that a review can argue about the design
rather than about the menu.

1. **Git Bash is the phase 1 command interpreter on Windows.** PowerShell is a
   second dialect, deferred to phase 2. `docs/rfcs/0002-node-pty-pty-backend.md`
   lists PowerShell in its own phase 2 process model; this RFC takes the same
   boundary and makes the shell choice explicit.
2. **node-pty enters as an optional runtime dependency, in phase 1.** Open
   question 1 of `docs/rfcs/0002-node-pty-pty-backend.md` asked whether the
   project accepts one optional native dependency. This RFC answers yes, scoped
   to `binding: "pty"` only, and supersedes that RFC's "Windows stays out of
   scope" clause. The Windows ConPTY backend and the macOS PTY gap become one
   implementation, not two.
3. **Containment degrades to a ppid closure plus `taskkill /T /F` on Windows.**
   A Job Object helper is phase 2. The degradation is a documented limit, not a
   silent one: `shell_cancel` must never claim a tree is gone that it could not
   observe.
4. **The owner watch moves from fd 3 to stdin, on every platform.** Linux and
   macOS receive the same simplification, so this is not a Windows-only fork.

## Problem

`package.json` declares `"os": ["linux", "darwin"]`, so a Windows user cannot
install the package at all. Removing that line alone makes the failure worse:
`src/core/platform.ts` reports `supported: false` for `win32`, and
`assertSupported()` throws at startup, naming process identity and POSIX
signal control as the missing capabilities.

The user-facing consequence is that a Pi session on Windows loses all seven
tools and falls back to the host's synchronous `bash` tool. That tool blocks
until exit, so the four things this package exists for — waiting for a dev
server's readiness line, searching a large log without context bloat, answering
an interactive prompt, and surviving a Pi restart — are all unavailable on the
platform.

The blockers are the process model, not cosmetics:

1. **fd 3 does not exist on Windows.** `src/core/spawn.ts` passes
   `stdio: ["ignore", "ignore", "ignore", "pipe"]` and reads
   `child.stdio[3]` as the owner watch. On Windows that entry is always
   `undefined`, so a `session` execution never learns that its owner died and
   lives forever.
2. **Negative pids are meaningless.** `src/core/pipe-supervisor.mjs` calls
   `process.kill(-process.pid, "SIGTERM")`, and
   `src/core/containment-core.ts` calls `process.kill(-pgid, signal)`. Windows
   has no process groups; Node maps any signal to `TerminateProcess`, which
   kills exactly one process.
3. **The process table is unreadable.** `src/core/identity.ts` selects its
   implementation with `platform === "darwin" ? darwin : linux`. On `win32`
   that silently selects the Linux module, whose `bootId()` then fails reading
   `/proc/sys/kernel/random/boot_id`. An unsupported platform must not look
   like a broken Linux.
4. **The environment tag cannot be observed.** Linux reads
   `/proc/<pid>/environ`; macOS runs `ps -E`. Neither exists on Windows, so
   `taggedPids()`, the strongest of the three containment channels, returns
   nothing.
5. **The PTY wrapper is a POSIX shell script.** `PTY_WRAPPER` in
   `src/core/spawn.ts` uses `mkfifo`, `script -q -f -e -c`, `stty`, fd 3, fd 4
   and `kill -TERM 0`. Every one of those lines fails on Windows.
6. **Symlinks need privilege.** `src/core/registry.ts` creates the promoted
   workspace link with `symlinkSync(dir, link, "dir")`, which on Windows
   requires an administrator token or Developer Mode.
7. **A FIFO is not a named pipe.** `src/core/records.ts` opens the PTY stdin
   path with `O_WRONLY | O_NONBLOCK` and spins on `EAGAIN`. A Windows named
   pipe has no such open semantics; the open blocks until a reader appears.
8. **The shell paths are hardcoded.** `src/core/shell-policy.ts` falls back to
   `/bin/bash` and then `/bin/sh`. Neither exists.

A concrete call sequence on Windows today, after manually removing the `os`
restriction:

```text
1. shell_start(command: "node server.js", scope: "session")
2. assertSupported() throws: missing process identity and POSIX signal control
3. the extension refuses to load; every tool is gone
```

## Proposal

Phase 1 delivers the full tool surface on Windows: `pipe` and `pty`, both
scopes, readiness waits, log search, promotion, cancellation and adoption. The
command language is Git Bash. The containment guarantee is weaker than on
POSIX, and it says so.

### 1. Capability layer

`src/core/platform.ts` gains capabilities and a `win32` branch. The `pty`
flag now means "a PTY backend exists" rather than "util-linux `script(1)`
exists", because the backend becomes node-pty on every platform.

| Capability | linux | darwin | win32 |
|---|---|---|---|
| `procfs` | yes | no | no |
| `signals` | yes | yes | no |
| `identity` | yes | yes | yes |
| `pty` | yes, node-pty | yes, node-pty | yes, node-pty over ConPTY |
| `supported` | yes | yes | yes |
| `ipc` (named pipe or Unix socket) | yes | yes | yes |
| `jobObjects` | no | no | no in phase 1 |

`src/core/identity.ts` and `src/core/containment.ts` replace the ternary with
an explicit three-way select whose default throws. A future platform must not
inherit the Linux module by falling through.

### 2. Process identity: a new win32 module

`src/core/win32.ts` mirrors `createDarwinIdentity(exec)` in
`src/core/darwin.ts`: an injectable `ExecFile` runner, exported pure parsers,
and a default instance. That shape lets the whole module be tested on Linux
with fixtures, so most of the Windows work is verifiable before a Windows
runner exists.

**Boot id.** Derived once from `os.uptime()` and cached, bucketed to 10 s:

```ts
const bootedAt = Date.now() - uptime() * 1000;
cachedBootId = String(Math.round(bootedAt / 10_000));
```

The C6 contract is `(boot_id, pid, start)`, so that a reused pid is never
adopted as a stranger. A 10-second bucket keeps that property across reboots;
within one boot the creation timestamp does the disambiguation.

**Process table.** One CIM query, cached for 250 ms so that a fence round does
not pay for a PowerShell process per pid:

```powershell
Get-CimInstance Win32_Process |
  Select-Object ProcessId,ParentProcessId,CreationDate |
  ConvertTo-Json -Compress
```

`CreationDate` is a `CIM_DATETIME` string such as
`20260101120000.500000+480`; it parses to epoch milliseconds and serves as
`start`. It is finer-grained than the Linux jiffies value, which helps the
reuse check. `state` is `"?"`, as on macOS.

**Groups and tags.** `pgidOf()` returns `undefined`, `groupMembers()`
returns `[]`, and `taggedPids()` returns `[]`. There is no honest value to
return, and inventing one would make `verifyGone` lie.

### 3. Containment: a narrower union, honestly reported

`createContainment` in `src/core/containment-core.ts` keeps its algorithm. On
Windows the union collapses from tag, descendants and group to descendants
alone, so the fence needs two adjustments:

- **`signalGroup()` returns `false`** when there are no process groups, so
  `graceful()` in `src/core/registry.ts` falls through to the fence instead of
  attempting `kill(-pgid)`.
- **A `postKill` hook** lets the Windows implementation run
  `taskkill /PID <pid> /T /F` once per root instead of `TerminateProcess` per
  pid. `taskkill /T` walks the tree in kernel order and avoids a per-pid loop
  over a PowerShell-fed snapshot.

The cost is real and belongs in `docs/implementation-notes.md` §4: a child
that detaches itself from the tree is invisible to the closure, and there is no
environment tag to catch it afterwards. `shell_cancel` on Windows reports
`verifiedGone` only for the processes it could actually observe, and its
`note` names the weaker guarantee. A result that says no tracked process
survived, without that qualification, is a false claim on Windows.

A Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` is the only way to
recover the POSIX-strength guarantee, and it needs native code because Node
exposes no Win32 bindings. That is phase 2, and it shares its build and signing
cost with the node-pty dependency this RFC already accepts.

### 4. Owner watch: stdin replaces fd 3

`src/core/pipe-supervisor.mjs` spawns the command with
`stdio: ["ignore", "pipe", "pipe"]` and never forwards its own stdin. The
supervisor's stdin is therefore free to carry the owner watch, and a Node stdin
pipe delivers EOF on owner death exactly as fd 3 did.

Changes, on every platform:

- `src/core/spawn.ts` uses `["pipe", "ignore", "ignore"]` for a watched spawn
  and reads `child.stdin` instead of `child.stdio[3]`.
- `src/core/pipe-supervisor.mjs` reads `process.stdin` instead of
  `createReadStream("", { fd: 3 })`. The release line and the EOF path are
  unchanged.
- `src/core/registry.ts` `releaseOwnerWatch()` already writes
  `owner.end("release\n")`, so it needs no change.

The `PTY_WRAPPER` block in `src/core/spawn.ts`, including its fd 3 watcher
subshell and fd 4 FIFO, is deleted rather than ported. Its job moves into the
node-pty supervisor below.

### 5. PTY: one node-pty supervisor for all three platforms

`node-pty` is declared in `optionalDependencies` with a pinned version and
loaded only when `binding: "pty"` is requested. A missing prebuild is a
capability error on that call; `pipe` keeps working without it.

A new `src/core/pty-supervisor.mjs` owns the terminal:

- `pty.spawn(shell, args, { name, cols, rows, cwd, env })`, detached, with the
  same stdin owner watch as the pipe supervisor.
- Output goes through the existing bounded writer, so the cap stays a logging
  policy and never kills the command (C5).
- `pid.json` comes from the shared `processIdentity`, as the pipe supervisor
  already does, and `exit.json` is written on the PTY exit event.
- `pty-size` and the `stty` call disappear. Geometry is a node-pty constructor
  argument and a resize call, recorded the same way for replay.

**stdin becomes a socket, not a FIFO.** Windows uses
`\\.\pipe\pi-async-shell-<id>`; POSIX uses `<dir>/stdin.sock`. Both are
`net.createServer` on the supervisor side and `net.connect` on the writer
side. `writeFifo` in `src/core/records.ts` is replaced by a connect with a
write timeout, and the `O_NONBLOCK` spin loop goes away. This also removes the
`mkfifo` dependency on macOS, which open question 4 of
`docs/rfcs/0002-node-pty-pty-backend.md` anticipated.

`shell_send` key bytes need no change: `src/core/keys.ts` already encodes
Enter as `\r`, which is what ConPTY expects, and the Ctrl+C used by
`graceful()` travels the same channel.

**ConPTY output needs new fixtures.** ConPTY synthesizes and rewrites escape
sequences rather than passing the child's bytes through, so the ECMA-48 subset
in `src/core/screen.ts` must be validated against real Windows recordings
before `ptyView` is trusted there. This is an acceptance gate, not an
assumption.

### 6. Shell policy: Git Bash first

`src/core/shell-policy.ts` resolves in this order on Windows, matching the
host's own `getShellConfig` in
`node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js`, so that a
command behaves the same under both tools:

1. `PI_ASYNC_SHELL`
2. `%ProgramFiles%\Git\bin\bash.exe`
3. `bash.exe` on `PATH`
4. `pwsh.exe`
5. `powershell.exe`
6. `cmd.exe`

Entries 4 to 6 are a last-resort fallback that keeps the package loadable. They
are not the phase 1 dialect, and their limits are stated below.

With Git Bash, `bash -c` semantics, `set -o pipefail` and `shQuote` carry
over unchanged, and `exitSource` keeps its current meaning. A POSIX-syntax
command behaves identically on all three platforms.

The fallback path needs a `dialect` field on `ShellPolicy`
(`"posix" | "powershell" | "cmd"`), because two things break without it.
PowerShell does not turn `$LASTEXITCODE` into a process exit code, so the
supervisor must append `; exit $LASTEXITCODE`; and `exitSource` must be
`"last-command"` there, never `"pipefail"`. Quoting is dialect-specific too,
so `shQuote` applies only to the POSIX dialect.

Path probing uses `accessSync`, not `existsSync`: the host's
`shellPathExists` documents that `existsSync` performs an extra stat which
rejects runnable Microsoft Store aliases (nodejs/node#36790).

### 7. Filesystem

- The promoted workspace link in `src/core/registry.ts` uses `"junction"` on
  Windows, which needs no elevation. `removePromotedLink` in
  `src/core/paths.ts` must strip the Windows namespace prefix (two backslashes,
  a question mark, one backslash) that `readlinkSync` returns for a junction,
  or the target comparison never matches.
- The `stdout.log` and `ptyView.log` symlinks to `combined.log` are removed.
  `src/core/log-manager.ts` maps those stream names to the same file instead.
  Two links per execution directory were never load-bearing.
- `chmodSync(path, 0o700)` in `src/core/paths.ts` is already inside a
  try/catch and stays. The threat-model assumption that another local user
  cannot read a PTY recording does not hold on Windows, where POSIX modes are
  not ACLs. `SECURITY.md` lists that case as in scope, so it and the
  implementation notes must gain a Windows-specific statement.

### 8. Package and documentation

`package.json` adds `win32` to `os`. The README status line, the
requirements paragraph that currently names `script(1)`, `mkfifo(1)` and
`stty(1)`, `docs/design/05-durability-and-containment.md` and
`docs/implementation-notes.md` §4 all drop "Windows is unsupported" and
describe the phase 1 limits instead.
`docs/rfcs/0002-node-pty-pty-backend.md` gets a pointer to this RFC for the
clauses it supersedes.

### 9. Delivery order

Five independently mergeable changes. Each passes the existing Linux and macOS
CI on its own, and Windows CI is switched on last, so a red Windows run never
masks a POSIX regression.

| Step | Change | Where it is verified |
|---|---|---|
| 1 | Capability three-way select, the win32 module, parser fixtures | Linux CI |
| 2 | Owner watch fd 3 to stdin, `PTY_WRAPPER` fd 3 removal | Linux and macOS regression |
| 3 | Stream symlinks removed, junction for promotion, link-target normalization | Linux and macOS regression |
| 4 | The node-pty supervisor, stdin FIFO to socket | Linux, macOS, then Windows |
| 5 | The windows CI job, the `os` field, documentation | Windows CI |

Steps 2 and 3 are net simplifications on POSIX and are worth landing even if
Windows slips.

## Acceptance gates

A gate is a check that must pass before the phase is called done, not a hope.

1. `tests/win32.test.ts` runs on Linux with injected fixtures and covers CIM
   parsing: an empty table, a single object instead of an array, a non-UTC
   offset, and a malformed `CreationDate`.
2. `tests/platform.test.ts` flips: `assertSupported("win32")` no longer throws
   and `capabilitiesFor("win32").supported` is `true`.
3. On a real Windows runner, a `pipe` execution through Git Bash covers start,
   a readiness pattern, a `shell_read` grep, the `shell_cancel` ladder, and
   workspace adoption after a hard Pi kill.
4. A `session` execution dies when its owner Pi process is killed, proving the
   stdin watch works where fd 3 could not.
5. The PTY suite passes on Windows with recordings captured from ConPTY, and
   `ptyView` output is compared against those fixtures rather than against
   Linux ones.
6. `shell_cancel` on Windows prints the weaker containment guarantee in its
   `note`, and a test asserts the wording so a refactor cannot lose it.
7. `pnpm pack --dry-run` shows the optional native dependency and no
   install-time binary download.

## Alternatives

| Alternative | What it costs | Why it is not proposed |
|---|---|---|
| WSL-only Windows support | Almost no code beyond detection, but every command runs in a different filesystem, network namespace and process world from the user's project | The user's dev server, toolchain and files live on the Windows side. An agent that silently operates in WSL answers questions about a machine the user did not ask about. |
| Native PowerShell as the phase 1 dialect | A second quoting, pipeline-status and exit-code model, plus per-dialect fixtures, before any Windows user can run anything | Git Bash gives the POSIX command language for free and matches the host's own resolution order. PowerShell stays valuable and moves to phase 2 rather than being dropped. |
| Git Bash only, no PowerShell or cmd fallback | A hard dependency on Git for Windows | It is already the host's own requirement, so the fallback costs little and keeps the package loadable without it. The fallback is documented as limited, not as a supported dialect. |
| Job Objects in phase 1 | A native helper, per-platform prebuilds and a signing story, all before the first Windows user is served | The ppid closure plus `taskkill /T /F` covers the common cases with no new native surface, and the residual gap is documentable and testable. The Job Object work is better done once node-pty has already forced the prebuild question. |
| Keep `script(1)` and write a Windows-only PTY path | Two PTY backends, two fixture sets, and no answer for macOS | One node-pty supervisor fixes the macOS gap and the Windows gap with the same code, which is what the capability layer exists to make cheap. |
| Keep fd 3 and emulate it on Windows | A helper process or socket pair per execution, reimplementing what a stdin pipe already does | Stdin is free, already supervised, and simplifies the POSIX path too. |
| Keep the FIFO on POSIX and add named pipes only on Windows | Two stdin channels and two writer implementations to test | `net` sockets exist on both, so one channel removes the `mkfifo` dependency everywhere. |

## Cost

- **A native runtime dependency.** `CONTRIBUTING.md` says the package ships no
  runtime dependencies. This RFC and RFC 0002 together make one scoped
  exception. Prebuild trust, Node ABI compatibility, lockfile review and the
  supply-chain policy all become release work.
- **A weaker cancellation guarantee on Windows, permanently visible.** The
  three-channel fence becomes a one-channel fence. Every benchmark claim about
  process-tree containment is POSIX-only until the Job Object phase lands, and
  `bench/REPORT.md` must say so rather than letting its table read as
  cross-platform.
- **Two process models to reason about.** The win32 module is a third identity
  implementation. The parser-fixture pattern keeps it testable on Linux, but a
  bug in the CIM query itself is only visible on Windows.
- **ConPTY fidelity work.** `src/core/screen.ts` was written against
  `script(1)` byte streams. Validating it against ConPTY output may force
  changes to the replay, and those changes must not regress the Linux fixtures.
- **Re-verification of existing evidence.** The durability, log-cap, signal
  disposition and adoption suites must pass again after the stdin and socket
  changes, on all three platforms. Sections 3.2, 3.3, 3.9 and 3.16 of
  `docs/implementation-notes.md` describe `script(1)` behaviour that no longer exists once the
  wrapper is deleted. Each of them needs a rewrite.
- **A third CI platform.** Windows runners are slower, and the CIM query adds
  process-spawn cost to every fence round. The 10-minute job timeout in
  `.github/workflows/ci.yml` may need raising, and the 250 ms snapshot cache
  is a deliberate mitigation rather than an optimization.

## Open questions

1. What is the minimum Windows version? ConPTY requires Windows 10 1809 or
   later, and node-pty falls back to winpty below that. Should the capability
   layer refuse winpty, or accept its different behaviour?
2. Which node-pty distribution is pinned: upstream `node-pty`, or
   `@homebridge/node-pty-prebuilt-multiarch`, which a surveyed competitor
   already uses? The choice determines the prebuild matrix and the offline
   install story.
3. Does `ParentProcessId` on Windows keep its value after the parent exits, as
   the closure-based fence assumes? This is measurable on a runner and should
   be a recorded test result rather than a recollection.
4. What is the measured residual leak rate of the ppid-only fence against the
   adversarial shapes `tests/registry.test.ts` already uses, a detached child
   and an environment-cleared child? That number decides how urgently phase 2
   is needed.
5. How large may the Windows job grow before the full e2e suite moves there
   from the initial smoke allowlist?
6. Does the threat model need a Windows-specific statement about another local
   user reading a recording, given that `chmod` is not an ACL?

## Evidence

- `src/core/spawn.ts` passes a pipe at stdio index 3 and reads
  `child.stdio[3]`; Node documents that Windows supports only stdin, stdout
  and stderr, so the owner watch is absent there.
- `src/core/pipe-supervisor.mjs` calls `process.kill(-process.pid, "SIGTERM")`,
  `src/core/containment-core.ts` calls `process.kill(-pgid, signal)`,
  `src/core/shell-policy.ts` hardcodes `/bin/bash` and `/bin/sh`, and
  `PTY_WRAPPER` in `src/core/spawn.ts` uses `mkfifo`, `script` and `stty`.
- `src/core/identity.ts` and `src/core/containment.ts` select with
  `platform === "darwin" ? darwin : linux`, so an unlisted platform silently
  receives the procfs implementation.
- `src/core/darwin.ts` shows that a second platform can sit behind an
  injectable `ExecFile` and be tested entirely from fixtures;
  `tests/platform.test.ts` exercises it without macOS.
- `src/core/pipe-supervisor.mjs` spawns the command with stdin `"ignore"` and
  never reads its own stdin, which is what makes the fd 3 to stdin move safe.
- `src/core/keys.ts` encodes Enter as `\r`, matching ConPTY input.
- `node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js`
  `getShellConfig` resolves Git Bash from
  `%ProgramFiles%\Git\bin\bash.exe` and then `PATH`, and its
  `shellPathExists` comment records the `existsSync` Store-alias failure
  (nodejs/node#36790). Matching that order keeps both tools consistent on one
  machine.
- `docs/rfcs/0002-node-pty-pty-backend.md` records node-pty prebuilds for
  Linux, macOS and Windows, names the optional-dependency decision, and lists
  the named-pipe question this RFC answers.
- `docs/design/05-durability-and-containment.md` §1 states the current
  position that Windows fails explicitly rather than returning an empty process
  tree. This RFC keeps that principle and replaces the refusal with a real
  implementation.

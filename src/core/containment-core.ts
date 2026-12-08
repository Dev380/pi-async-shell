// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type {
  ProcEntry,
  ProcIdentity,
  ProcStat,
  ProcessGroupRef,
  ProcessIdentity,
} from "./types.ts";

export const EXEC_TAG_ENV = "PI_ASYNC_SHELL_EXEC";

/** The platform-specific process view the fence is built on. */
export interface ContainmentIdentity {
  bootId(): string;
  readProcess(pid: number): ProcStat | undefined;
  processIdentity(pid: number): ProcIdentity | undefined;
  pgidOf(pid: number): number | undefined;
  identityAlive(identity: ProcessIdentity | undefined): boolean;
  listProcesses(): ProcEntry[];
  descendantsOf(roots: readonly ProcessIdentity[]): number[];
  groupMembers(groups: readonly ProcessGroupRef[]): number[];
  taggedPids(tag: string): number[];
}

export interface FenceOptions {
  tag: string;
  identities: readonly ProcessIdentity[];
  /** Process groups the execution owns; catches an env-cleared, reparented child. */
  groups?: readonly ProcessGroupRef[];
  deadlineMs?: number;
  pollMs?: number;
  signal?: NodeJS.Signals;
}

interface ContainmentOptions {
  processGroups?: boolean;
  postKill?: (roots: readonly ProcessIdentity[]) => void;
  verificationNote?: string;
  refresh?: () => void;
}

export interface FenceResult {
  ok: boolean;
  remaining: number[];
  rounds: number;
}

export interface VerifyResult {
  gone: boolean;
  remaining: number[];
  note?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * The fence is the containment guarantee.
 *
 * A process group is escapable: `setsid(2)` puts a child in a new session and a
 * new group, after which `kill(-pgid)` reaches nothing. `nohup ... &` is an
 * ordinary thing for an agent to type. So the group is only the cheap graceful
 * path; the tag is the guarantee. This loop unions tagged processes with the
 * live descendants of every known identity and the live members of every owned
 * process group, re-reads each process start time immediately before signalling
 * so a reused pid is never killed, and repeats until the set is empty or the
 * deadline expires.
 *
 * The platform supplies the process view. Linux reads procfs; macOS reads one
 * `ps` snapshot and `ps -E`. The algorithm is identical.
 */
export function createContainment(identity: ContainmentIdentity, platform: ContainmentOptions = {}): {
  fence(options: FenceOptions): Promise<FenceResult>;
  signalGroup(pgid: number | undefined, signal: NodeJS.Signals): boolean;
  verifyGone(
    tag: string,
    identities: readonly ProcessIdentity[],
    groups?: readonly ProcessGroupRef[],
  ): Promise<VerifyResult>;
} {
  async function fence(options: FenceOptions): Promise<FenceResult> {
    const deadline = Date.now() + (options.deadlineMs ?? 5000);
    const pollMs = options.pollMs ?? 50;
    const signal = options.signal ?? "SIGKILL";
    let rounds = 0;
    let remaining: number[] = [];
    const roots = [...options.identities];

    while (Date.now() < deadline) {
      rounds += 1;
      const candidates = new Map<number, ProcessIdentity | undefined>();
      for (const pid of identity.taggedPids(options.tag)) {
        candidates.set(pid, identity.processIdentity(pid));
      }
      for (const pid of identity.descendantsOf(roots)) {
        if (!candidates.has(pid)) candidates.set(pid, identity.processIdentity(pid));
      }
      // A child that cleared its environment and lost its parent is neither
      // tagged nor a descendant, but it still carries the group id unless it
      // called setsid.
      for (const pid of identity.groupMembers(options.groups ?? [])) {
        if (!candidates.has(pid)) candidates.set(pid, identity.processIdentity(pid));
      }
      // Descendants of tagged processes matter too: a tagged shell may have
      // started a child that cleared its own environment.
      const taggedIdentities = [...candidates.values()].filter(
        (candidate): candidate is ProcessIdentity => Boolean(candidate),
      );
      for (const pid of identity.descendantsOf(taggedIdentities)) {
        if (!candidates.has(pid)) candidates.set(pid, identity.processIdentity(pid));
      }

      remaining = [];
      if (platform.postKill) {
        const live = [...candidates.values()].filter(
          (candidate): candidate is ProcessIdentity => Boolean(candidate && identity.identityAlive(candidate)),
        );
        if (live.length === 0) return { ok: true, remaining: [], rounds };
        // Remember observed descendants in case an ancestor exits first.
        for (const candidate of live) {
          if (!roots.some((root) => root.pid === candidate.pid && root.start === candidate.start)) roots.push(candidate);
        }
        remaining = live.map(({ pid }) => pid);
        platform.postKill(roots);
        await sleep(pollMs);
        continue;
      }
      for (const [pid, captured] of candidates) {
        const current = identity.readProcess(pid);
        if (!current || current.state === "Z" || current.state === "X") continue;
        if (captured && current.start !== captured.start) continue; // pid was reused
        if (captured && captured.bootId !== identity.bootId()) continue;
        try {
          process.kill(pid, signal);
        } catch {
          continue;
        }
        remaining.push(pid);
      }

      if (remaining.length === 0) return { ok: true, remaining: [], rounds };
      await sleep(pollMs);
    }

    return { ok: remaining.length === 0, remaining, rounds };
  }

  /** Signal a process group, refusing the values that would hit our own group. */
  function signalGroup(pgid: number | undefined, signal: NodeJS.Signals): boolean {
    if (platform.processGroups === false || !pgid || pgid <= 1) return false;
    if (pgid === process.pid) return false;
    if (pgid === identity.pgidOf(process.pid)) return false;
    try {
      process.kill(-pgid, signal);
      return true;
    } catch {
      return false;
    }
  }

  /** Prove absence rather than assume it: a signal is not a containment guarantee. */
  async function verifyGone(
    tag: string,
    identities: readonly ProcessIdentity[],
    groups: readonly ProcessGroupRef[] = [],
  ): Promise<VerifyResult> {
    platform.refresh?.();
    const alive = new Set<number>();
    for (const pid of identity.taggedPids(tag)) {
      const stat = identity.readProcess(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const pid of identity.descendantsOf(identities)) {
      const stat = identity.readProcess(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const pid of identity.groupMembers(groups)) {
      const stat = identity.readProcess(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const known of identities) {
      if (identity.identityAlive(known)) alive.add(known.pid);
    }
    return { gone: alive.size === 0, remaining: [...alive], ...(platform.verificationNote ? { note: platform.verificationNote } : {}) };
  }

  return { fence, signalGroup, verifyGone };
}

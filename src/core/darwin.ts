// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import {
  createContainment,
  EXEC_TAG_ENV,
  sleep,
  type ContainmentIdentity,
} from "./containment-core.ts";
import type {
  ProcEntry,
  ProcIdentity,
  ProcStat,
  ProcessGroupRef,
  ProcessIdentity,
} from "./types.ts";

/** Injectable for fixture tests; the default runs the real command. */
export type ExecFile = (file: string, args: readonly string[]) => string;

const nodeExec: ExecFile = (file, args) => {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  // The ps child must not carry the execution tag. Otherwise `ps -E` reports
  // the ps process itself as a tagged member of the execution.
  delete env[EXEC_TAG_ENV];
  return execFileSync(file, [...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    // lstart is parsed with Date.parse; a localized month name would not be.
    env,
  });
};

/**
 * `sysctl -n kern.boottime` prints `{ sec = ..., usec = ... }` followed by a
 * human-readable date. The numeric pair is the stable boot id.
 */
export function parseBootTime(raw: string): string {
  const match = /sec\s*=\s*(\d+)(?:\s*,\s*usec\s*=\s*(\d+))?/.exec(raw);
  if (!match) throw new Error("cannot parse kern.boottime from sysctl output");
  return `${match[1]}.${match[2] ?? "0"}`;
}

/** `lstart` is local time with one-second precision. */
export function parseLstart(raw: string): number | undefined {
  const milliseconds = Date.parse(raw.trim());
  if (!Number.isFinite(milliseconds)) return undefined;
  return Math.floor(milliseconds / 1000);
}

/**
 * Parse one `ps -axo pid=,ppid=,pgid=,lstart=` snapshot.
 *
 * The `lstart` field contains spaces, so the first three numeric fields are
 * parsed positionally and the rest of the line is the timestamp.
 */
export function parsePsList(raw: string): (ProcEntry & { pgid: number })[] {
  const out: (ProcEntry & { pgid: number })[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const start = parseLstart(match[4]);
    if (start === undefined) continue;
    out.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      start,
      // The snapshot has no state column. A process that is still listed is
      // treated as live; the supervisor reaps its own children.
      state: "?",
    });
  }
  return out;
}

/**
 * Parse one `ps -p <pid> -o pid=,ppid=,pgid=,state=,lstart=` row.
 *
 * The state column is requested only for single-process lookups, so a zombie
 * is not mistaken for a live process. The full snapshot keeps the documented
 * `pid=,ppid=,pgid=,lstart=` shape.
 */
export function parsePsStat(raw: string): ProcStat | undefined {
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const start = parseLstart(match[5]);
    if (start === undefined) continue;
    return {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      // ps prints states such as "Ss" or "Z+"; the first character is the
      // BSD state code the fence compares.
      state: match[4].charAt(0),
      start,
    };
  }
  return undefined;
}

/** Parse `ps -Eaxww -o pid=,command=`; the environment follows the arguments. */
export function parseEnvironmentList(raw: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) out.set(Number(match[1]), match[2]);
  }
  return out;
}

export function createDarwinIdentity(exec: ExecFile = nodeExec): ContainmentIdentity {
  let cachedBootId: string | undefined;

  function bootId(): string {
    if (cachedBootId) return cachedBootId;
    cachedBootId = parseBootTime(exec("sysctl", ["-n", "kern.boottime"]));
    return cachedBootId;
  }

  function readProcess(pid: number): ProcStat | undefined {
    // XNU PID_MAX is 99999. An out-of-range PID in a record cannot be live.
    if (!Number.isInteger(pid) || pid < 1 || pid > 99_999) return undefined;
    try {
      return parsePsStat(exec("ps", ["-p", String(pid), "-o", "pid=,ppid=,pgid=,state=,lstart="]));
    } catch (error) {
      // BSD ps exits 1 without output when no process matches the selector.
      // This is expected when a child exits between a snapshot and this probe.
      const failure = error as { status?: number; stdout?: string; stderr?: string } | null;
      if (failure?.status === 1 && failure.stdout?.trim() === "" && failure.stderr?.trim() === "") {
        return undefined;
      }
      throw error;
    }
  }

  function processIdentity(pid: number): ProcIdentity | undefined {
    const stat = readProcess(pid);
    if (!stat) return undefined;
    return { bootId: bootId(), pid, start: stat.start, pgid: stat.pgid };
  }

  function pgidOf(pid: number): number | undefined {
    return readProcess(pid)?.pgid;
  }

  function identityAlive(identity: ProcessIdentity | undefined): boolean {
    if (!identity) return false;
    if (identity.bootId !== bootId()) return false;
    const stat = readProcess(identity.pid);
    if (!stat) return false;
    if (stat.state === "Z" || stat.state === "X") return false;
    return stat.start === identity.start;
  }

  function listProcesses(): (ProcEntry & { pgid: number })[] {
    return parsePsList(exec("ps", ["-axo", "pid=,ppid=,pgid=,lstart="]));
  }

  /** Every live descendant of the given roots, by ppid walk over one snapshot. */
  function descendantsOf(roots: readonly ProcessIdentity[]): number[] {
    const procs = listProcesses();
    const byParent = new Map<number, ProcEntry[]>();
    for (const proc of procs) {
      const list = byParent.get(proc.ppid);
      if (list) list.push(proc);
      else byParent.set(proc.ppid, [proc]);
    }
    const seen = new Set<number>();
    const queue: number[] = [];
    const currentBoot = bootId();
    for (const root of roots) {
      if (root.bootId !== currentBoot) continue;
      const stat = procs.find((candidate) => candidate.pid === root.pid);
      if (!stat || stat.start !== root.start) continue;
      queue.push(root.pid);
    }
    while (queue.length > 0) {
      const pid = queue.shift() as number;
      if (seen.has(pid)) continue;
      seen.add(pid);
      for (const child of byParent.get(pid) ?? []) queue.push(child.pid);
    }
    return [...seen];
  }

  /** Live members of the owned process groups, bounded by the leader's start. */
  function groupMembers(groups: readonly ProcessGroupRef[]): number[] {
    const procs = listProcesses();
    const own = procs.find((candidate) => candidate.pid === process.pid)?.pgid;
    const wanted = new Map<number, number>();
    for (const group of groups) {
      if (!Number.isFinite(group.pgid) || group.pgid <= 1) continue;
      if (own !== undefined && group.pgid === own) continue;
      const seen = wanted.get(group.pgid);
      if (seen === undefined || group.since < seen) wanted.set(group.pgid, group.since);
    }
    if (wanted.size === 0) return [];
    const out: number[] = [];
    for (const proc of procs) {
      if (proc.pid === process.pid) continue;
      const since = wanted.get(proc.pgid);
      if (since === undefined) continue;
      if (proc.start < since) continue;
      out.push(proc.pid);
    }
    return out;
  }

  /**
   * Processes whose environment carries `PI_ASYNC_SHELL_EXEC=<tag>`.
   *
   * macOS has no procfs environ file. `ps -E` appends the environment to the
   * argument list, so the tag is matched as a whole whitespace-delimited token.
   */
  function taggedPids(tag: string): number[] {
    const needle = `${EXEC_TAG_ENV}=${tag}`;
    const out: number[] = [];
    const environments = parseEnvironmentList(exec("ps", ["-Eaxww", "-o", "pid=,command="]));
    for (const [pid, command] of environments) {
      if (command.split(/\s+/).includes(needle)) out.push(pid);
    }
    return out;
  }

  return {
    bootId,
    readProcess,
    processIdentity,
    pgidOf,
    identityAlive,
    listProcesses,
    descendantsOf,
    groupMembers,
    taggedPids,
  };
}

const defaultIdentity = createDarwinIdentity();

export const bootId = defaultIdentity.bootId;
export const readProcess = defaultIdentity.readProcess;
export const processIdentity = defaultIdentity.processIdentity;
export const pgidOf = defaultIdentity.pgidOf;
export const identityAlive = defaultIdentity.identityAlive;
export const listProcesses = defaultIdentity.listProcesses;
export const descendantsOf = defaultIdentity.descendantsOf;
export const groupMembers = defaultIdentity.groupMembers;
export const taggedPids = defaultIdentity.taggedPids;

export const { fence, signalGroup, verifyGone } = createContainment(defaultIdentity);
export { sleep };

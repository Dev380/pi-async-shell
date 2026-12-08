// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFile } from "node:child_process";
import { join } from "node:path";
import { processIdentity } from "./identity.ts";
import { writeJsonAtomicSync } from "./records.ts";

/**
 * Record the supervisor's identity, plus whatever the binding has to publish.
 * @param {string} dir
 * @param {Record<string, unknown>} [extra] fields a later reader cannot derive, such as the input endpoint
 */
export function writeSupervisorIdentity(dir, extra = {}) {
  const own = processIdentity(process.pid);
  if (!own) throw new Error("cannot read own process identity");
  writeJsonAtomicSync(join(dir, "pid.json"), {
    pid: own.pid, pgid: own.pgid, starttime: own.start, bootId: own.bootId, ...extra,
  });
}

/** @param {number} pid @param {NodeJS.Signals} signal */
export function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

/** @param {number} pid */
export function killWindowsTree(pid) {
  execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
}

/**
 * Only a complete release line detaches the execution. Owner loss invokes the
 * cancellation ladder once, even if the pipe emits both error and close.
 * @param {boolean} watch @param {() => void} onLost
 */
export function watchOwner(watch, onLost) {
  if (!watch) return () => {};
  const owner = process.stdin;
  let control = "";
  let done = false;
  const stop = () => { done = true; owner.destroy(); };
  const lost = () => { if (!done) { stop(); onLost(); } };
  owner.setEncoding("utf8");
  owner.on("data", (chunk) => {
    control += chunk;
    const end = control.indexOf("\n");
    if (end >= 0 && control.slice(0, end) === "release") stop();
    else if (control.length >= "release\n".length) lost();
  });
  owner.once("end", lost);
  owner.once("close", lost);
  owner.once("error", lost);
  return stop;
}

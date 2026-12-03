// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Write a pty wrapper's pid.json from the shared platform identity module.
 *
 * The wrapper is a POSIX shell script, and the start time is not portably
 * readable from shell. The wrapper passes its own pid; Node reads the identity
 * (procfs on Linux, sysctl/ps on macOS) and writes the record atomically.
 *
 * Arguments: <execDir> <pid>.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processIdentity } from "./identity.ts";

const [dir, pidArgument] = process.argv.slice(2);
const pid = Number(pidArgument);
if (!dir || !Number.isFinite(pid)) {
  throw new Error("usage: pid-json.mjs <execDir> <pid>");
}

const identity = processIdentity(pid);
if (!identity) {
  throw new Error(`cannot read process identity for pid ${pid}`);
}

const record = {
  pid: identity.pid,
  pgid: identity.pgid,
  starttime: identity.start,
  bootId: identity.bootId,
};
const path = join(dir, "pid.json");
const temporary = `${path}.${process.pid}.tmp`;
writeFileSync(temporary, JSON.stringify(record));
renameSync(temporary, path);

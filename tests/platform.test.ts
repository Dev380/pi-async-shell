import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { processIdentity } from "../src/core/identity.ts";
import {
  capabilitiesFor,
  platform,
  procfs,
  pty,
  signals,
} from "../src/core/platform.ts";
import {
  createDarwinIdentity,
  parseBootTime,
  parsePsList,
} from "../src/core/darwin.ts";

const SYSCTL = "{ sec = 1717000000, usec = 123456 } Sat May 29 12:00:00 2024\n";

const PS = [
  "    1     0     1 Thu Apr  4 12:00:00 2024",
  "  100     1   100 Thu Apr  4 12:34:56 2024",
  "  200   100   100 Thu Apr  4 12:35:00 2024",
  "  300   100   300 Thu Apr  4 12:35:01 2024",
  "  400     1   400 Thu Apr  4 12:36:00 2024",
].join("\n");

const ENV = [
  "  100 /bin/sh -c work PI_ASYNC_SHELL_EXEC=sh_test",
  "  200 sleep 60",
  "  300 /bin/sh -c other PI_ASYNC_SHELL_EXEC=sh_other",
].join("\n");

function fakeExec(file: string, args: readonly string[]): string {
  if (file === "sysctl") return SYSCTL;
  if (file === "ps" && args[0] === "-axo") return PS;
  if (file === "ps" && args[0] === "-Eaxww") return ENV;
  if (file === "ps" && args[0] === "-p") {
    const pid = Number(args[1]);
    return PS.split("\n")
      .filter((line) => Number(line.trim().split(/\s+/)[0]) === pid)
      .map((line) => line.replace(/^(\s*\d+\s+\d+\s+\d+\s+)/, "$1S   "))
      .join("\n");
  }
  throw new Error("unexpected command: " + file + " " + args.join(" "));
}

test("platform capabilities select the supported implementation", () => {
  assert.equal(capabilitiesFor("linux").procfs, true);
  assert.equal(capabilitiesFor("linux").signals, true);
  assert.equal(capabilitiesFor("linux").pty, true);
  assert.equal(capabilitiesFor("darwin").procfs, false);
  assert.equal(capabilitiesFor("darwin").signals, true);
  assert.equal(capabilitiesFor("darwin").pty, false);
  assert.equal(capabilitiesFor("win32").supported, false);
  assert.equal(platform, process.platform);
  assert.equal(procfs, capabilitiesFor(process.platform).procfs);
  assert.equal(signals, capabilitiesFor(process.platform).signals);
  assert.equal(pty, capabilitiesFor(process.platform).pty);
});

test("assertSupported accepts Linux and macOS and refuses Windows", async () => {
  const { assertSupported } = await import("../src/core/platform.ts");
  assert.doesNotThrow(() => assertSupported("linux"));
  assert.doesNotThrow(() => assertSupported("darwin"));
  assert.throws(() => assertSupported("win32"), /does not support win32/);
});

test("darwin boot id parses sysctl kern.boottime", () => {
  assert.equal(parseBootTime(SYSCTL), "1717000000.123456");
  assert.equal(parseBootTime("{ sec = 42 } Thu Jan  1 00:00:42 1970"), "42.0");
  assert.throws(() => parseBootTime("not a boottime"), /kern.boottime/);
});

test("darwin process table parses one ps snapshot", () => {
  const rows = parsePsList(PS);
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((row) => [row.pid, row.ppid, row.pgid]),
    [
      [1, 0, 1],
      [100, 1, 100],
      [200, 100, 100],
      [300, 100, 300],
      [400, 1, 400],
    ],
  );
  assert.equal(rows[1]?.start, Math.floor(Date.parse("Thu Apr  4 12:34:56 2024") / 1000));
  assert.deepEqual(parsePsList(""), []);
  assert.deepEqual(parsePsList("garbage"), []);
});

test("pid-json.mjs writes the shared identity record", () => {
  const dir = mkdtempSync(join(tmpdir(), "pas-pid-json-"));
  try {
    const writer = fileURLToPath(new URL("../src/core/pid-json.mjs", import.meta.url));
    execFileSync(process.execPath, [writer, dir, String(process.pid)], { stdio: "pipe" });
    const record = JSON.parse(readFileSync(join(dir, "pid.json"), "utf8")) as {
      pid: number;
      pgid: number;
      starttime: number;
      bootId: string;
    };
    const own = processIdentity(process.pid);
    assert.ok(own);
    assert.equal(record.pid, process.pid);
    assert.equal(record.pgid, own.pgid);
    assert.equal(record.starttime, own.start);
    assert.equal(record.bootId, own.bootId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("darwin treats a vanished PID as absent but propagates probe errors", () => {
  const identity = createDarwinIdentity((file, args) => {
    if (file === "ps" && args[0] === "-p") {
      throw Object.assign(new Error("ps exited 1"), {
        status: 1,
        stdout: "\n",
        stderr: args[1] === "999" ? "" : "ps: unexpected error",
      });
    }
    return fakeExec(file, args);
  });
  assert.equal(identity.processIdentity(999), undefined);
  assert.equal(identity.identityAlive({ pid: 999, bootId: identity.bootId(), start: 1 }), false);
  assert.throws(() => identity.readProcess(998), /ps exited 1/);
  assert.equal(identity.readProcess(999_999), undefined);
});

test("darwin identity, descendants and groups use the parsed snapshot", () => {
  const identity = createDarwinIdentity(fakeExec);
  const root = identity.processIdentity(100);
  assert.ok(root);
  assert.equal(root.bootId, "1717000000.123456");
  assert.equal(root.pid, 100);
  assert.equal(root.pgid, 100);
  assert.equal(root.start, Math.floor(Date.parse("Thu Apr  4 12:34:56 2024") / 1000));

  assert.deepEqual(identity.descendantsOf([root]), [100, 200, 300]);
  assert.deepEqual(identity.groupMembers([{ pgid: 100, since: 0 }]), [100, 200]);
  assert.deepEqual(identity.taggedPids("sh_test"), [100]);
  assert.deepEqual(identity.taggedPids("sh_missing"), []);
  assert.equal(identity.identityAlive(root), true);
  assert.equal(identity.identityAlive({ ...root, start: root.start + 1 }), false);
});

// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { EXEC_TAG_ENV } from "./containment.ts";
import { assertSupported } from "./platform.ts";
import { clampPtySize, type PtySize } from "./types.ts";

/**
 * The terminal geometry is declared once, in the vocabulary module, because the
 * screen replay needs it too and this module owns a child process.
 */
export type { PtySize } from "./types.ts";

/** Matches the registry's `PI_ASYNC_SHELL_MAX_LOG_BYTES` default. */
const DEFAULT_PTY_LOG_BYTES = 100 * 1024 * 1024;

export function resolvePtySize(env: NodeJS.ProcessEnv = process.env): PtySize {
  const fromTty = process.stdout.isTTY;
  return clampPtySize({
    cols: fromTty ? Number(process.stdout.columns) : Number(env.COLUMNS),
    rows: fromTty ? Number(process.stdout.rows) : Number(env.LINES),
  });
}

/** The file in an execution directory that carries the geometry the child ran at. */
export const PTY_SIZE_FILE = "pty-size";

/** Record the geometry so a replay uses the size the child actually got. */
export function writePtySize(dir: string, size: PtySize): void {
  writeFileSync(join(dir, PTY_SIZE_FILE), `${size.rows} ${size.cols}\n`);
}

/**
 * Read the geometry the child ran at.
 *
 * `undefined` is the honest answer for a missing or unreadable record. A caller
 * that defaults silently presents its own 80x24 as the terminal's size, and the
 * viewport it returns is wrapped at a width the program never saw.
 */
export function readPtySize(dir: string): PtySize | undefined {
  try {
    const [rows, cols] = readFileSync(join(dir, PTY_SIZE_FILE), "utf8").trim().split(/\s+/).map(Number);
    if (!Number.isFinite(rows) || !Number.isFinite(cols)) return undefined;
    return clampPtySize({ cols, rows });
  } catch {
    return undefined;
  }
}

export function ptyInputPath(dir: string, id: string, platform = process.platform): string {
  // Windows IPC names are machine-wide; scope the execution id to its directory.
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 24);
  if (platform === "win32") return "\\\\.\\pipe\\pi-async-shell-" + id + "-" + hash;
  const path = join(dir, "stdin.sock");
  // sockaddr_un has a 104-byte limit on macOS. Workspace paths can exceed it.
  return Buffer.byteLength(path) < 104 ? path : join(tmpdir(), `pas-${hash}.sock`);
}

export interface SpawnContext {
  id: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Explicit tool parameters win over the default credential filter. */
  envOverrides?: NodeJS.ProcessEnv;
  shell: string;
  shellArgs?: readonly string[] | string;
  dir: string;
  maxLogBytes?: number;
}

const SENSITIVE_SUFFIX = /(?:^|_)(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|SESSION_TOKEN|PRIVATE_KEY)$/;
const SENSITIVE_EXACT = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_CLIENT_SECRET",
  "DOCKER_AUTH_CONFIG",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "HF_TOKEN",
  "NPM_TOKEN",
]);

export function isSensitiveEnvironmentKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return SENSITIVE_SUFFIX.test(normalized) || SENSITIVE_EXACT.has(normalized);
}

/** Keep ordinary development configuration, drop credentials by default. */
export function filterEnvironment(
  env: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !isSensitiveEnvironmentKey(key)) filtered[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete filtered[key];
    else filtered[key] = value;
  }
  return filtered;
}

function childEnv(ctx: SpawnContext): NodeJS.ProcessEnv {
  return {
    ...filterEnvironment(ctx.env, ctx.envOverrides),
    [EXEC_TAG_ENV]: ctx.id,
    PI_ASYNC_SHELL_EXEC_DIR: ctx.dir,
  };
}

export interface SpawnedPipe {
  child: ChildProcess;
  owner?: Writable;
}

function spawnSupervisor(ctx: SpawnContext, entry: string, watch: boolean, args: string[]): SpawnedPipe {
  const supervisor = fileURLToPath(new URL(entry, import.meta.url));
  const shellArgs = ctx.shellArgs ?? ["-c", ctx.command];
  const child = spawn(process.execPath, [supervisor, ctx.dir, ctx.shell, JSON.stringify(shellArgs), watch ? "1" : "0", ...args], {
    cwd: ctx.cwd,
    env: childEnv(ctx),
    detached: true,
    stdio: [watch ? "pipe" : "ignore", "ignore", "ignore"],
    windowsHide: true,
  });
  child.unref();
  const owner = child.stdin ?? undefined;
  owner?.on("error", () => undefined);
  return { child, owner };
}

export function spawnPipe(ctx: SpawnContext, durable: boolean): SpawnedPipe {
  assertSupported();
  return spawnSupervisor(ctx, "./pipe-supervisor.mjs", !durable, [String(ctx.maxLogBytes ?? 10 * 1024 * 1024)]);
}

/**
 * Start the node-pty supervisor.
 *
 * The native module is loaded inside the supervisor and nowhere else: a PTY
 * backend failure is then one execution's error, reported through the ready
 * handshake, instead of a native load in Pi's own process.
 */
export function spawnPty(ctx: SpawnContext, options: { watch: boolean; size?: PtySize }): SpawnedPipe {
  assertSupported();
  const size = options.size ?? resolvePtySize(ctx.env);
  writePtySize(ctx.dir, size);
  return spawnSupervisor(ctx, "./pty-supervisor.mjs", options.watch, [
    String(ctx.maxLogBytes ?? DEFAULT_PTY_LOG_BYTES), ptyInputPath(ctx.dir, ctx.id), String(size.cols), String(size.rows),
  ]);
}

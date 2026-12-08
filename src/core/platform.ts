// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Platform capabilities, in one place.
 *
 * The runtime used to ask "is this Linux?". It now asks for the capability it
 * needs: procfs for the Linux identity implementation, POSIX signals for the
 * containment ladder, and node-pty for terminal support.
 * A platform can therefore gain one capability without being treated as Linux.
 *
 * Windows has no POSIX signals and no Job Objects in phase 1, so `signals` is
 * false there and containment is the observation-limited one in `win32.ts`.
 */
export interface PlatformCapabilities {
  platform: NodeJS.Platform;
  /** A readable procfs is the process table and identity source. */
  procfs: boolean;
  /** POSIX signals, process groups and detached sessions are available. */
  signals: boolean;
  /** A PTY backend is available. */
  pty: boolean;
  /** Process identity and containment are implemented. */
  identity: boolean;
  /** The extension may run at all. */
  supported: boolean;
}

export function capabilitiesFor(platform: NodeJS.Platform): PlatformCapabilities {
  const linux = platform === "linux";
  const darwin = platform === "darwin";
  const win32 = platform === "win32";
  return {
    platform,
    procfs: linux,
    signals: linux || darwin,
    pty: linux || darwin || win32,
    identity: linux || darwin || win32,
    supported: linux || darwin || win32,
  };
}

export const platform: NodeJS.Platform = process.platform;
export const capabilities: PlatformCapabilities = capabilitiesFor(platform);
export const procfs: boolean = capabilities.procfs;
export const signals: boolean = capabilities.signals;
export const pty: boolean = capabilities.pty;

/**
 * Refuse a platform the runtime cannot supervise honestly.
 *
 * The message names the missing capabilities rather than a version string, so a
 * platform that gains one capability later does not need a new error path.
 */
export function assertSupported(candidate: NodeJS.Platform = process.platform): void {
  const caps = capabilitiesFor(candidate);
  if (caps.supported) return;
  const missing = [
    caps.identity ? undefined : "process identity",
    caps.signals ? undefined : "POSIX signal and process-group control",
  ].filter((value): value is string => Boolean(value));
  throw new Error(
    `pi-async-shell does not support ${candidate}: missing ${missing.join(" and ")}. ` +
      "Supported platforms: linux, darwin, win32.",
  );
}

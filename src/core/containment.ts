// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Portable containment.
 *
 * The fence algorithm is shared. The process view is selected from the
 * capability layer: procfs on Linux, `sysctl` and `ps` on macOS.
 */
import { platform } from "./platform.ts";
import * as darwin from "./darwin.ts";
import * as linux from "./linux.ts";

const impl = platform === "darwin" ? darwin : linux;

export const fence = impl.fence;
export const signalGroup = impl.signalGroup;
export const verifyGone = impl.verifyGone;

export { EXEC_TAG_ENV } from "./containment-core.ts";
export type { FenceOptions, FenceResult, VerifyResult } from "./containment-core.ts";

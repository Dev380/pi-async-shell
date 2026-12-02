// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The wiring between Pi's lifecycle and the feedback policy.
 *
 * This file is the whole surface: four hooks, one command, and the binding of
 * the live `ctx` to the controller before each call that can open a dialog. It
 * holds no policy of its own, which is what lets `controller.ts` be tested
 * without a Pi session.
 *
 * Hook choices:
 *
 * - `agent_start` opens a turn. A turn is one agent run, the same unit
 *   `agent_settled` closes, so "within one turn" needs no extra bookkeeping.
 * - `tool_call` sees the decision (a bash call, an await, a cancel) while the
 *   input is still in hand; `tool_result` sees the outcome and the trace enums.
 * - `agent_settled` is the only entry point that can prompt, and only when
 *   `ctx.hasUI` is true. It does not read the context: a host that gives up on
 *   a session invalidates it while a run is still in flight, and every getter
 *   then throws. `session_start` and the command handler bind instead, and a
 *   dialog that cannot be shown is treated as a dismissal.
 * - `session_shutdown` drops the controller, so in-memory state never crosses a
 *   session.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FeedbackController } from "./controller.ts";

export interface FeedbackMountOptions {
  /** `<agent dir>/pi-async-shell`. */
  dir: string;
  extensionVersion: string;
  piVersion: string;
  /** Injected by tests; the default builds a controller per session. */
  create?: () => FeedbackController;
}

/** What the two hooks need from `event.input`, narrowed to what the observer reads. */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Most error text read for a classification. The message is matched and dropped. */
export const MAX_ERROR_TEXT = 4_096;

/**
 * The text blocks of a failed result, joined in order.
 *
 * A failed tool puts its message in a text block, not always the first one: a
 * result may carry an image or a thinking block ahead of it. Reading only the
 * first block made those failures classify as `internal`. The text is matched
 * into a closed-set kind and then dropped, so no message outlives this call.
 */
function errorTextOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "text" || typeof record.text !== "string") continue;
    if (record.text === "") continue;
    text = text === "" ? record.text : `${text}\n${record.text}`;
    if (text.length >= MAX_ERROR_TEXT) break;
  }
  return text === "" ? undefined : text.slice(0, MAX_ERROR_TEXT);
}

export function mountFeedback(pi: ExtensionAPI, options: FeedbackMountOptions): void {
  const create =
    options.create ??
    (() =>
      new FeedbackController({
        dir: options.dir,
        extensionVersion: options.extensionVersion,
        piVersion: options.piVersion,
      }));
  let controller: FeedbackController | undefined;

  const bind = (ctx: ExtensionContext): void => {
    controller?.bind({
      ui: ctx.ui,
      hasUI: ctx.hasUI,
      sessionId: ctx.sessionManager.getSessionId(),
    });
  };

  pi.on("session_start", (event, ctx) => {
    // A reload keeps the activation and its in-memory trace; a new session
    // starts from nothing, which is also what a fresh controller means.
    if (!controller || event.reason !== "reload") controller = create();
    bind(ctx);
  });

  pi.on("agent_start", () => {
    controller?.onTurnStart();
  });

  pi.on("tool_call", (event) => {
    controller?.onToolCall({
      tool: event.toolName,
      toolCallId: event.toolCallId,
      input: asRecord(event.input),
    });
  });

  pi.on("tool_result", (event) => {
    controller?.onToolResult({
      tool: event.toolName,
      toolCallId: event.toolCallId,
      input: asRecord(event.input),
      isError: event.isError,
      structuredContent: event.structuredContent,
      errorText: event.isError ? errorTextOf(event.content) : undefined,
    });
  });

  pi.on("agent_settled", async (event) => {
    // No `bind(ctx)` here. The context this handler receives is the one a host
    // may have invalidated, and reading it after a disposal is an error the
    // host reports. The binding from `session_start` is the live one.
    if (!controller) return;
    await controller.onSettled({ aborted: event.aborted });
  });

  pi.on("session_shutdown", (event) => {
    // A reload is followed by session_start on this same activation. Preserve
    // its pending observations just as session_start's reload branch does.
    if (event.reason !== "reload") controller = undefined;
  });

  pi.registerCommand("async-shell-feedback", {
    description: "File a friction report for pi-async-shell, or show and change the preference",
    handler: async (args, ctx) => {
      // A command can arrive before the first session_start only in a host that
      // does not emit one; creating lazily keeps that path working.
      if (!controller) controller = create();
      bind(ctx);
      await controller.runSlashCommand(args);
    },
  });
}

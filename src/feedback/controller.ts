// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The principal side of the feedback mechanism.
 *
 * The observer decides what friction happened; this module decides whether a
 * person is asked about it, and is the only place that opens a dialog. Three
 * rules shape it:
 *
 * - **Deferred.** Nothing is asked during a turn. `onSettled` is the only entry
 *   point that can prompt, and it is the last event of an agent run.
 * - **Silent when the agent already fixed it.** A signal the agent answered with
 *   a successful retry stays for a manual report and opens no dialog.
 * - **Interactive only.** `ctx.hasUI === false` means a headless run: the signal
 *   goes to a bounded local spool and the turn ends. No dialog, no block.
 * - **Principal-gated.** A proactive prompt asks once, records its own cooldown
 *   before it is shown, and hands the card to `ctx.ui.editor()`. The bytes that
 *   leave are the bytes the person submitted.
 *
 * The Pi runtime is not imported here. A narrow UI port keeps the policy a unit
 * test: `select`, `confirm`, `editor` and `notify` are the whole surface.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frictionIssueLabels, frictionTitle, MAX_SIGNAL_ROWS, renderFeedbackCard, signalSummary, feedbackIssueUrl } from "./card.ts";
import { deliverFeedback, type DeliveryOptions, type DeliveryResult } from "./delivery.ts";
import {
  FrictionObserver,
  type ToolCallObservation,
  type ToolResultObservation,
} from "./observer.ts";
import {
  appendSpool,
  clearSpool,
  describeMode,
  loadPreferences,
  loadSpool,
  mergeIncidents,
  PROMPT_COOLDOWN_MS,
  promptAllowed,
  recordPrompt,
  savePreferences,
  SPOOL_CAPACITY,
  type FeedbackMode,
  type FeedbackPreferences,
} from "./preferences.ts";
import { FEEDBACK_REPOSITORY, type FeedbackEnvironment, type FrictionEvent } from "./types.ts";

/** The four dialogs this policy needs. `ExtensionUIContext` satisfies it structurally. */
export interface FeedbackUiPort {
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** What a handler knows about the session it is running in. */
export interface FeedbackContextPort {
  ui: FeedbackUiPort;
  hasUI: boolean;
  sessionId: string;
}

/** The deferred opt-in, in the order the RFC states it. */
export const OPT_IN_CHOICES = [
  "Enable friction prompts",
  "Manual only (/async-shell-feedback)",
  "Disable permanently",
] as const;

export interface FeedbackControllerOptions {
  /** `<agent dir>/pi-async-shell`: the preference file, the spool, and the last report. */
  dir: string;
  extensionVersion: string;
  piVersion: string;
  /** Injected by tests. */
  now?: () => number;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  observer?: FrictionObserver;
  delivery?: DeliveryOptions;
  spoolCapacity?: number;
  cooldownMs?: number;
}

export class FeedbackController {
  private readonly dir: string;
  private readonly extensionVersion: string;
  private readonly piVersion: string;
  private readonly now: () => number;
  private readonly nodeVersion: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly delivery: DeliveryOptions;
  private readonly spoolCapacity: number;
  private readonly cooldownMs: number;
  private readonly frictionObserver: FrictionObserver;
  private ui?: FeedbackUiPort;
  private hasUI = false;
  // A spool entry names the session it came from, so one process needs an id
  // even when the host has not reported one yet: without it, two snapshots of
  // the same run would render as two runs.
  private sessionId = "local-" + Math.random().toString(36).slice(2, 10);
  private askedThisSession = false;

  constructor(options: FeedbackControllerOptions) {
    this.dir = options.dir;
    this.extensionVersion = options.extensionVersion;
    this.piVersion = options.piVersion;
    this.now = options.now ?? Date.now;
    this.nodeVersion = options.nodeVersion ?? process.version;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.delivery = options.delivery ?? {};
    this.spoolCapacity = options.spoolCapacity ?? SPOOL_CAPACITY;
    this.cooldownMs = options.cooldownMs ?? PROMPT_COOLDOWN_MS;
    this.frictionObserver = options.observer ?? new FrictionObserver({ now: this.now });
  }

  get observer(): FrictionObserver {
    return this.frictionObserver;
  }

  get preferencesPath(): string {
    return join(this.dir, "preferences.json");
  }

  get spoolPath(): string {
    return join(this.dir, "pending-feedback.json");
  }

  get reportPath(): string {
    return join(this.dir, "last-report.md");
  }

  /**
   * Take the UI and the session identity from the live context.
   *
   * Every handler binds before it acts, so a host that hands a new context to
   * the same activation cannot leave a stale `hasUI` behind. A different
   * session id means a different session, and in-memory state starts over.
   */
  bind(context: FeedbackContextPort): void {
    this.ui = context.ui;
    this.hasUI = context.hasUI;
    if (context.sessionId !== this.sessionId) {
      this.sessionId = context.sessionId;
      this.frictionObserver.reset();
      this.askedThisSession = false;
    }
  }

  onToolCall(call: ToolCallObservation): void {
    this.frictionObserver.observeCall(call);
  }

  onToolResult(result: ToolResultObservation): void {
    this.frictionObserver.observeResult(result);
  }

  onTurnStart(): void {
    this.frictionObserver.beginTurn();
  }

  /**
   * The one place a proactive prompt can happen.
   *
   * Order matters: an aborted run is dropped first, a headless run spools
   * before any preference is read, and the opt-in is asked before the cooldown
   * is consulted, because a person who has never answered has no cooldown yet.
   */
  async onSettled(event: { aborted: boolean }): Promise<void> {
    if (event.aborted) {
      this.frictionObserver.discardTurn();
      return;
    }
    const pending = this.frictionObserver.takePending();
    if (!this.frictionObserver.usedShellTools && pending.length === 0) return;

    if (!this.hasUI || !this.ui) {
      this.spool(pending);
      return;
    }

    // A failure the agent retried successfully is history, not an interruption.
    // It stays pending, so a manual report still carries it.
    const promptable = pending.filter((event) => event.resolved !== true);
    const preferences = this.loadPreferences();
    if (!preferences) {
      await this.askOptIn();
      return;
    }
    if (preferences.mode !== "prompt" || promptable.length === 0) return;
    if (!promptAllowed(preferences, this.sessionId, this.now(), this.cooldownMs)) return;
    await this.promptForFeedback(promptable);
  }

  /** `/async-shell-feedback`: on demand, in any mode, for anyone who noticed. */
  async runSlashCommand(args: string): Promise<void> {
    const command = args.trim().toLowerCase();
    if (command === "" || command === "help") return this.menu();
    if (command === "file" || command === "send") {
      await this.fileFeedback();
      return;
    }
    if (command === "prefs" || command === "preferences") return this.managePreferences();
    if (command === "on" || command === "prompt") return this.setMode("prompt");
    if (command === "manual") return this.setMode("manual");
    if (command === "off") return this.setMode("off");
    if (command === "show" || command === "status") return this.showStatus();
    this.notify(
      'async-shell feedback: unknown argument "' + args.trim() + '". Use file, prefs, on, manual, or off.',
      "warning",
    );
  }

  /**
   * Build a card from everything captured, then let the person edit it.
   *
   * Without an editor there is no consent, so the card is written to the local
   * report path and nothing leaves the machine.
   */
  async fileFeedback(): Promise<DeliveryResult | undefined> {
    const pending = this.frictionObserver.takePending();
    const spooled = loadSpool(this.spoolPath);
    // A signal and the trace it points at travel together, so a card never
    // joins one run's signals to another run's rows.
    const merged = mergeIncidents([
      ...spooled,
      {
        recordedAt: this.now(),
        session: this.sessionId,
        signals: pending,
        trace: this.frictionObserver.trace(),
      },
    ]);
    const signals = merged.signals.slice(-MAX_SIGNAL_ROWS);
    // The card's Source row is the reader's only cue about provenance, so it
    // says which of the two stacks contributed instead of naming the spool
    // whenever any stored entry happens to hold a signal.
    const live = pending.length;
    const earlier = spooled.reduce((total, entry) => total + entry.signals.length, 0);
    const card = renderFeedbackCard({
      frictions: signals,
      trace: merged.trace,
      environment: this.environment(),
      now: this.now(),
      source: live > 0 && earlier > 0 ? "mixed" : earlier > 0 ? "spool" : "session",
    });
    const ui = this.ui;
    if (!ui) return undefined;

    if (!this.hasUI) {
      const path = this.writeLocalReport(card);
      ui.notify(
        "async-shell feedback: no interactive UI, so the card was written to " +
          path +
          ". Review and submit it from a Pi UI.",
        "info",
      );
      return {
        kind: "fallback",
        url: feedbackIssueUrl(card, { repository: FEEDBACK_REPOSITORY, labels: frictionIssueLabels(signals) }),
        path,
      };
    }

    const reviewed = await this.askEditor("Review the friction report before it is sent", card);
    if (reviewed === undefined || reviewed.trim() === "") {
      ui.notify("async-shell feedback: nothing was sent", "info");
      return undefined;
    }
    return this.deliver(reviewed, signals);
  }

  // ------------------------------------------------------------------ prompting

  private async askOptIn(): Promise<void> {
    if (!this.ui || !this.hasUI || this.askedThisSession) return;
    this.askedThisSession = true;
    const choice = await this.askSelect("pi-async-shell can report tool friction", [...OPT_IN_CHOICES]);
    // A dismissed dialog is not a decision: persist nothing, and ask again in
    // the next session rather than on the next turn.
    if (choice === undefined) return;
    const mode = modeForChoice(choice);
    this.setMode(mode);
    if (mode !== "prompt") return;
    const pending = this.frictionObserver.takePending().filter((event) => event.resolved !== true);
    if (pending.length === 0) return;
    await this.promptForFeedback(pending);
  }

  private async promptForFeedback(pending: FrictionEvent[]): Promise<void> {
    const ui = this.ui;
    const preferences = this.loadPreferences();
    if (!ui || !this.hasUI || !preferences || preferences.mode !== "prompt") return;
    if (!promptAllowed(preferences, this.sessionId, this.now(), this.cooldownMs)) return;
    // The cooldown starts when the prompt is shown, not when it is accepted: a
    // dialog dismissed with Escape has already cost the person an interruption.
    if (!this.persist(recordPrompt(preferences, this.now(), this.sessionId))) return;

    const accepted = await this.askConfirm("pi-async-shell observed tool friction", signalSummary(pending));
    if (!accepted) {
      this.frictionObserver.markPrompted(pending.map((event) => event.id));
      return;
    }
    const card = renderFeedbackCard({
      frictions: pending,
      trace: this.frictionObserver.trace(),
      environment: this.environment(),
      now: this.now(),
    });
    const reviewed = await this.askEditor("Review the friction report before it is sent", card);
    if (reviewed === undefined || reviewed.trim() === "") {
      ui.notify("async-shell feedback: nothing was sent", "info");
      return;
    }
    await this.deliver(reviewed, pending);
  }

  private async deliver(approved: string, signals: FrictionEvent[]): Promise<DeliveryResult | undefined> {
    const ui = this.ui;
    if (!ui) return undefined;
    let result: DeliveryResult;
    try {
      result = await deliverFeedback(approved, {
        repository: FEEDBACK_REPOSITORY,
        title: frictionTitle(signals),
        reportPath: this.reportPath,
        ...this.delivery,
        labels: this.delivery.labels ?? frictionIssueLabels(signals),
      });
    } catch (error) {
      ui.notify("async-shell feedback: delivery failed: " + message(error), "error");
      return undefined;
    }
    this.frictionObserver.markPrompted(signals.map((event) => event.id));
    if (result.kind === "issue") {
      clearSpool(this.spoolPath);
      if (result.closed) {
        ui.notify(`async-shell feedback: filed ${result.url} (closed)`, "info");
      } else {
        ui.notify(
          `async-shell feedback: filed ${result.url}, but it remains open because it could not be closed safely. Close it manually to keep it out of the open backlog.`,
          "warning",
        );
      }
      return result;
    }
    ui.notify(
      "async-shell feedback: gh could not file an issue." +
        (result.path ? " The card is at " + result.path + "." : "") +
        " Open " +
        result.url,
      "warning",
    );
    return result;
  }

  /**
   * A headless run leaves its slot on disk.
   *
   * The spool is local, bounded, and holds the same zero-payload trace a card
   * would. A disabled preference writes nothing, which is what "disabled"
   * means: no capture, not merely no prompt.
   */
  private spool(pending: FrictionEvent[]): void {
    if (pending.length === 0) return;
    const preferences = this.loadPreferences();
    if (preferences?.mode === "off") {
      this.frictionObserver.markPrompted(pending.map((event) => event.id));
      return;
    }
    try {
      appendSpool(
        this.spoolPath,
        {
          recordedAt: this.now(),
          session: this.sessionId,
          signals: pending,
          trace: this.frictionObserver.trace(),
        },
        this.spoolCapacity,
      );
    } catch {
      // A read-only home must not turn a finished turn into a failed one.
    }
    this.frictionObserver.markPrompted(pending.map((event) => event.id));
  }

  // ------------------------------------------------------------------ commands

  private async menu(): Promise<void> {
    const ui = this.ui;
    if (!ui || !this.hasUI) {
      this.showStatus();
      return;
    }
    const choice = await this.askSelect("async-shell feedback", [
      "File feedback now",
      "Show status and captured signals",
      "Change preference",
    ]);
    if (choice === undefined) return;
    if (choice === "File feedback now") {
      await this.fileFeedback();
      return;
    }
    if (choice === "Show status and captured signals") {
      this.showStatus();
      return;
    }
    await this.managePreferences();
  }

  private async managePreferences(): Promise<void> {
    const ui = this.ui;
    if (!ui || !this.hasUI) {
      this.showStatus();
      return;
    }
    const preferences = this.loadPreferences();
    const current = preferences ? describeMode(preferences.mode) : "not set";
    const choice = await this.askSelect("async-shell feedback preference (now: " + current + ")", [
      ...OPT_IN_CHOICES,
    ]);
    if (choice === undefined) return;
    this.setMode(modeForChoice(choice));
  }

  private setMode(mode: FeedbackMode): void {
    const preferences = this.loadPreferences() ?? { version: 1, mode };
    // A preference that could not be written is reported by persist(), and a
    // second message claiming the new mode would be a lie.
    if (!this.persist({ ...preferences, mode })) return;
    // A person who turned capture off asked for it to stop, so the traces a
    // headless run left behind are dropped with it.
    if (mode === "off") clearSpool(this.spoolPath);
    this.notify("async-shell feedback: " + describeMode(mode), "info");
  }

  private showStatus(): void {
    const preferences = this.loadPreferences();
    const spooled = loadSpool(this.spoolPath);
    const pending = this.frictionObserver.takePending();
    const lines = [
      "async-shell feedback: " +
        (preferences ? describeMode(preferences.mode) : "not set (asked once after the first shell tool call)"),
      "preference file: " + this.preferencesPath,
      "signals in this session: " +
        this.frictionObserver.signals().length +
        (pending.length > 0 ? " (" + pending.length + " not asked about yet)" : ""),
      "signals saved by earlier sessions: " + spooled.reduce((total, entry) => total + entry.signals.length, 0),
      "capture: " +
        (preferences?.mode === "off"
          ? "off"
          : "in memory only; a headless run also writes a bounded local spool"),
    ];
    this.notify(lines.join("\n"), "info");
  }

  // -------------------------------------------------------------------- support

  /**
   * A dialog, or the dismissal it degrades to.
   *
   * A host that invalidated its context while a run was in flight throws from
   * every UI method. A prompt that cannot be drawn is not a reason to fail the
   * turn, and "no answer" is the safe reading of it: nothing is assumed on the
   * person's behalf, and nothing is sent.
   */
  private async askSelect(title: string, choices: string[]): Promise<string | undefined> {
    try {
      return await this.ui?.select(title, choices);
    } catch {
      return undefined;
    }
  }

  private async askConfirm(title: string, message: string): Promise<boolean> {
    try {
      return (await this.ui?.confirm(title, message)) ?? false;
    } catch {
      return false;
    }
  }

  private async askEditor(title: string, prefill: string): Promise<string | undefined> {
    try {
      return await this.ui?.editor(title, prefill);
    } catch {
      return undefined;
    }
  }

  private environment(): FeedbackEnvironment {
    return {
      extensionVersion: this.extensionVersion,
      piVersion: this.piVersion,
      node: this.nodeVersion,
      platform: this.platform,
      arch: this.arch,
    };
  }

  private loadPreferences(): FeedbackPreferences | undefined {
    return loadPreferences(this.preferencesPath);
  }

  private persist(preferences: FeedbackPreferences): boolean {
    try {
      savePreferences(this.preferencesPath, preferences);
      return true;
    } catch (error) {
      this.notify("async-shell feedback: the preference could not be saved: " + message(error), "warning");
      return false;
    }
  }

  private writeLocalReport(card: string): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      /* a filesystem without POSIX modes still holds the file */
    }
    writeFileSync(this.reportPath, card.endsWith("\n") ? card : card + "\n", { mode: 0o600 });
    return this.reportPath;
  }

  private notify(message: string, type: "info" | "warning" | "error"): void {
    try {
      this.ui?.notify(message, type);
    } catch {
      /* a host that cannot draw a notification still gets the file and the URL */
    }
  }
}

function modeForChoice(choice: string): FeedbackMode {
  if (choice === OPT_IN_CHOICES[1]) return "manual";
  if (choice === OPT_IN_CHOICES[2]) return "off";
  return "prompt";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

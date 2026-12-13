// pi-async-shell-lean: one provider-facing facade over the full pi-async-shell runtime.
// Per-operation schemas and guidelines stay local until asked for through op=help.
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import asyncShell from "./extension.ts";

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;
type FacadeArgs = Record<string, unknown>;

/** The facade tool name the model sees. */
export const FACADE_NAME = "shell";

/** Every runtime tool, and the operation that reaches it. */
const OPERATION_TOOLS = {
  start: "shell_start",
  await: "shell_await",
  read: "shell_read",
  promote: "shell_promote",
  send: "shell_send",
  cancel: "shell_cancel",
  status: "shell_status",
} as const;
type Operation = keyof typeof OPERATION_TOOLS;
type FacadeOperation = Operation | "help";
const OPERATION_NAMES = [...Object.keys(OPERATION_TOOLS), "help"] as const;

/** The runtime tool an operation routes to, or undefined for an unknown operation. */
function toolNameFor(operation: unknown): string | undefined {
  return typeof operation === "string" && Object.hasOwn(OPERATION_TOOLS, operation)
    ? OPERATION_TOOLS[operation as Operation]
    : undefined;
}

const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: [...OPERATION_NAMES],
    description:
      "start runs a command; await waits on a handle; read pages a log or PTY view; send writes to a PTY; promote, cancel and status control a handle; help shows an operation's full parameters.",
  }),
  id: Type.Optional(
    Type.Unsafe<string | string[]>({
      anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      description: "Handle id, or a list of them for await and cancel.",
    }),
  ),
  command: Type.Optional(Type.String({ description: "start: the command to run." })),
  text: Type.Optional(Type.String({ description: "send: literal input for a pty execution." })),
  input: Type.Optional(
    Type.String({ description: "JSON object string for other parameters; explicit fields win." }),
  ),
});

/** Field names models reach for from similar tools. */
const ALIASES = {
  id: ["ids", "handle"],
  command: ["cmd"],
  text: ["stdin", "message"],
} as const;

/**
 * Capture the runtime's tool registrations instead of letting them reach the
 * model. When the runtime registers a tool inactive, leave it alone: inactive
 * costs nothing and some settings activate tools by name.
 */
function capturePi(pi: ExtensionAPI, tools: Map<string, CapturedTool>): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          if (tool.defaultActive === false) target.registerTool(tool);
          else if (isRuntimeTool(tool.name)) tools.set(tool.name, tool);
          else target.registerTool(tool);
        };
      }
      // The runtime's friction observer keys off its own tool names. Translate a
      // facade call back to them so its trace, polling detector and completion
      // reports keep seeing the same calls they were written for.
      if (property === "on") {
        return (event: string, handler: (payload: any, ctx: any) => unknown) =>
          (target.on as any)(event, (payload: any, ctx: any) =>
            handler(runtimeEvent(event, payload), ctx),
          );
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The advanced bag may hold the fields the observer inspects; surface them. */
function advancedFields(input: unknown): FacadeArgs {
  if (typeof input !== "string" || !input) return {};
  try {
    const parsed: unknown = JSON.parse(input);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FacadeArgs) : {};
  } catch {
    // Invalid JSON is reported by execute; the observer still gets the facade fields.
    return {};
  }
}

function runtimeEvent(event: string, payload: any): any {
  if ((event !== "tool_call" && event !== "tool_result") || !payload || typeof payload !== "object")
    return payload;
  if (payload.toolName !== FACADE_NAME) return payload;
  const input = { ...advancedFields(payload.input?.input), ...(payload.input ?? {}) } as FacadeArgs;
  const target = toolNameFor(input.op);
  return target ? { ...payload, toolName: target, input } : payload;
}

/** Whether a registered tool name is one of the runtime's own shell tools. */
function isRuntimeTool(name: string): boolean {
  return Object.values(OPERATION_TOOLS).some((toolName) => toolName === name);
}

function firstDefined(fields: FacadeArgs, names: readonly string[]): unknown {
  for (const name of names) if (fields[name] !== undefined) return fields[name];
  return undefined;
}

/**
 * The operation a call means when it omits `op`. Only shapes that cannot mean
 * anything else are inferred; a bare handle could be read, status, cancel, send
 * or promote, so it is left for validation to report.
 */
function inferOperation(fields: FacadeArgs): Operation | undefined {
  if (fields.command !== undefined || fields.cmd !== undefined) return "start";
  if (fields.text !== undefined || fields.keys !== undefined || fields.settleMs !== undefined) return "send";
  if (fields.pattern !== undefined || fields.lines !== undefined || fields.byteOffset !== undefined)
    return "read";
  if (fields.until !== undefined || fields.waitMs !== undefined) return "await";
  if (fields.ladder !== undefined || fields.graceMs !== undefined) return "cancel";
  return undefined;
}

// Models primed on other shell tools rename or omit fields. Repair only the
// unambiguous cases; anything else goes to schema validation unchanged.
function prepareFacadeArguments(args: unknown): any {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const fields: FacadeArgs = { ...(args as FacadeArgs) };
  if (fields.input !== undefined && typeof fields.input !== "string") {
    const serialized = JSON.stringify(fields.input);
    if (serialized === undefined) delete fields.input;
    else fields.input = serialized;
  }
  if (fields.op === undefined) {
    const inferred = inferOperation(fields);
    if (inferred) fields.op = inferred;
  }
  for (const [field, names] of Object.entries(ALIASES)) {
    if (fields[field] !== undefined) continue;
    const value = firstDefined(fields, names);
    if (value !== undefined) fields[field] = value;
  }
  return fields;
}

function present(entries: [string, unknown][]): FacadeArgs {
  const out: FacadeArgs = {};
  for (const [key, value] of entries) if (value !== undefined) out[key] = value;
  return out;
}

function parsedInput(input: unknown): FacadeArgs {
  if (typeof input !== "string" || !input) return {};
  const parsed: unknown = JSON.parse(input);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  return parsed as FacadeArgs;
}

/**
 * Translate one facade call into the parameters of the runtime tool it routes
 * to. Explicit facade fields win over the same names inside `input`.
 */
export function targetParams(params: FacadeArgs): FacadeArgs {
  const advanced = parsedInput(params.input);
  const id = present([["id", params.id]]);
  switch (params.op as Operation) {
    case "start":
      return { ...advanced, ...present([["command", params.command]]) };
    case "await":
    case "cancel":
      return { ...advanced, ...present([["ids", params.id]]) };
    case "read":
    case "promote":
    case "status":
      return { ...advanced, ...id };
    case "send":
      return { ...advanced, ...id, ...present([["text", params.text]]) };
    default:
      return advanced;
  }
}

function targetParamsOrEmpty(params: FacadeArgs): FacadeArgs {
  try {
    return targetParams(params);
  } catch {
    return {};
  }
}

/**
 * The runtime's own prose names its tools. Replace those names with the facade
 * operation so `op=help` never points at a tool that does not exist.
 */
const RENAMES: [RegExp, string][] = [
  [/`shell_start`/g, "`shell` (op `start`)"],
  [/\bshell_start\b/g, "shell (op start)"],
  [/`shell_await`/g, "`shell` (op `await`)"],
  [/\bshell_await\b/g, "shell (op await)"],
  [/`shell_read`/g, "`shell` (op `read`)"],
  [/\bshell_read\b/g, "shell (op read)"],
  [/`shell_promote`/g, "`shell` (op `promote`)"],
  [/\bshell_promote\b/g, "shell (op promote)"],
  [/`shell_send`/g, "`shell` (op `send`)"],
  [/\bshell_send\b/g, "shell (op send)"],
  [/`shell_cancel`/g, "`shell` (op `cancel`)"],
  [/\bshell_cancel\b/g, "shell (op cancel)"],
  [/`shell_status`/g, "`shell` (op `status`)"],
  [/\bshell_status\b/g, "shell (op status)"],
];

export function renameTools(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RENAMES) out = out.replace(pattern, replacement);
  return out;
}

/** What `op=help` prints: the runtime's own description, schema and guidelines. */
function formatHelp(requested: string | undefined, tools: Map<string, CapturedTool>): string {
  const operation = requested?.trim();
  const toolName = toolNameFor(operation);
  const tool = toolName ? tools.get(toolName) : undefined;
  if (!tool) {
    return [
      "Async shell operations. Use op=help with input set to one of them for its complete parameters.",
      "",
      ...Object.entries(OPERATION_TOOLS).map(([op, name]) => `- ${op}: ${name}`),
    ].join("\n");
  }
  const guidelines = (tool.promptGuidelines ?? []).map((line) => `- ${line.trim()}`);
  return [
    `${operation}: ${toolName}`,
    "",
    renameTools(
      [
        tool.description ?? "",
        "",
        "Parameters:",
        JSON.stringify(tool.parameters, null, 2),
        ...(guidelines.length > 0 ? ["", "Guidelines:", ...guidelines] : []),
      ].join("\n"),
    ),
  ].join("\n");
}

/** A single output schema so codemode still receives a structured result. */
function combinedOutputSchema(tools: Map<string, CapturedTool>): any {
  const schemas = [...tools.values()].map((tool) => tool.outputSchema).filter((schema) => schema !== undefined);
  if (schemas.length === 0) return undefined;
  return schemas.length === 1 ? schemas[0] : Type.Union(schemas as any[]);
}

export function createShellFacade(upstream: UpstreamExtension = asyncShell): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));
    // The platform guard refuses unsupported hosts before registering anything.
    if (tools.size === 0) return;

    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, any, any> = {
      name: FACADE_NAME,
      label: "Async shell",
      description:
        "Start and supervise asynchronous shell executions: a dev server, slow build, test suite or interactive CLI that outlives the turn. Logs are durable and searchable, op=await waits for readiness without polling, and send drives a pty. Keep bash for commands that finish quickly.",
      promptSnippet: "Run and supervise async shell executions whose output outlives the turn",
      promptGuidelines: [
        "shell: use op=start for slow, parallel or durable work, and keep bash for commands that finish within two seconds.",
        "shell: read the log with op=read (op=help shows its grep mode) instead of piping through tail, head or grep, and use op=await instead of polling op=status.",
        'shell: op=help with input "start" shows every parameter and the current shell policy.',
      ],
      parameters: FACADE_PARAMETERS,
      outputSchema: combinedOutputSchema(tools),
      prepareArguments: prepareFacadeArguments,
      renderCall(args, theme, context) {
        const prepared = prepareFacadeArguments(args) as FacadeArgs;
        const routed = targetParamsOrEmpty(prepared);
        const target = tools.get(toolNameFor(prepared.op) ?? "");
        if (target?.renderCall) return target.renderCall(routed, theme, { ...context, args: routed });
        return new Text(theme.fg("toolTitle", `shell ${String(prepared.op ?? "")}`), 0, 0);
      },
      renderResult(result, options, theme, context) {
        const prepared = prepareFacadeArguments(context.args) as FacadeArgs;
        const routed = targetParamsOrEmpty(prepared);
        const target = tools.get(toolNameFor(prepared.op) ?? "");
        if (target?.renderResult) {
          return target.renderResult(result, options, theme, { ...context, args: routed });
        }
        const text = result.content
          .filter((entry): entry is { type: "text"; text: string } => entry.type === "text")
          .map((entry) => entry.text)
          .join("\n");
        return new Text(text, 0, 0);
      },
      async execute(callId, params, signal, onUpdate, ctx) {
        const call = params as unknown as FacadeArgs;
        if (call.op === "help") {
          const requested = typeof call.input === "string" ? call.input : undefined;
          return { content: [{ type: "text", text: formatHelp(requested, tools) }], details: {} };
        }
        const operation = call.op as Operation;
        const toolName = toolNameFor(operation);
        if (!toolName) {
          throw new Error(`shell op must be one of: ${Object.keys(OPERATION_TOOLS).join(", ")}.`);
        }
        const target = tools.get(toolName);
        if (!target) {
          return {
            content: [{ type: "text", text: `shell ${operation} is unavailable in this session.` }],
            details: { error: "unavailable" },
          };
        }
        let routed: FacadeArgs;
        try {
          routed = targetParams(call);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`shell input is invalid JSON: ${message}`);
        }
        const invalid = [...Value.Errors(target.parameters, routed)];
        if (invalid.length > 0) {
          const summary = invalid
            .map((error) => `${error.instancePath || "/"}: ${error.message}`)
            .join("; ");
          throw new Error(
            `shell ${operation} parameters are invalid: ${summary}. op=help with input "${operation}" lists them.`,
          );
        }
        return target.execute(callId, routed, signal, onUpdate, ctx);
      },
    };
    pi.registerTool(facadeTool);
  };
}

export default createShellFacade();
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const modulePath = fileURLToPath(new URL("../src/lean.ts", import.meta.url));
const { default: shellLean, createShellFacade, FACADE_NAME, renameTools, targetParams } = await jiti.import(modulePath);

const CTX = {
  cwd: process.cwd(),
  mode: "print",
  ui: { notify() {}, setStatus() {}, addAutocompleteProvider() {} },
  modelRegistry: { find() {} },
  sessionManager: {
    getSessionId: () => "test-session",
    getBranch: () => [],
    getEntries: () => [],
  },
};

/** A host that records what an extension registers. */
function fakeHost(settings = {}) {
  const tools = [];
  const commands = [];
  const handlers = new Map();
  const api = new Proxy(
    {
      registerTool(tool) {
        tools.push(tool);
      },
      registerCommand(name, options) {
        commands.push({ name, options });
      },
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      getSettings() {
        return settings;
      },
      getCommands() {
        return commands.map(({ name }) => ({ name }));
      },
      getAllTools() {
        return tools;
      },
      getActiveTools() {
        return tools.filter((tool) => tool.defaultActive !== false).map((tool) => tool.name);
      },
      setActiveTools() {},
      sendMessage() {},
      appendEntry() {},
    },
    {
      get(target, property) {
        if (property in target) return target[property];
        return () => {};
      },
    },
  );
  return { api, tools, commands, handlers };
}

const RUNTIME_TOOL_NAMES = [
  "shell_start",
  "shell_await",
  "shell_read",
  "shell_promote",
  "shell_send",
  "shell_cancel",
  "shell_status",
];

/** A stand-in runtime that records the routed parameters of every call. */
function stubUpstream() {
  const calls = [];
  const upstream = (pi) => {
    const parameters = Type.Object({
      id: Type.Optional(Type.String()),
      ids: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
      command: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
      pattern: Type.Optional(Type.String()),
    });
    for (const name of RUNTIME_TOOL_NAMES) {
      pi.registerTool({
        name,
        label: name,
        description: `${name} description`,
        parameters,
        promptGuidelines: [`${name} guideline`],
        async execute(callId, params) {
          calls.push({ tool: name, callId, params });
          return { content: [{ type: "text", text: JSON.stringify({ tool: name, params }) }], details: {} };
        },
      });
    }
  };
  return { upstream, calls };
}

async function execute(facade, args, ctx = CTX) {
  const prepared = facade.prepareArguments ? facade.prepareArguments(args) : args;
  return facade.execute("call-1", prepared, undefined, undefined, ctx);
}

function textOf(result) {
  return result.content
    .filter((entry) => entry.type === "text")
    .map((entry) => entry.text)
    .join("\n");
}

test("the real runtime registers one shell tool and nothing else", async () => {
  const { api, tools, commands } = fakeHost();
  shellLean(api);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [FACADE_NAME],
  );
  // Slash commands are not part of the model context and stay available.
  assert.deepEqual(
    commands.map((command) => command.name),
    ["async-shell", "async-shell-feedback"],
  );
});

test("the facade schema carries the operations and the advanced bag", () => {
  const { api, tools } = fakeHost();
  shellLean(api);
  const [facade] = tools;
  assert.deepEqual(facade.parameters.properties.op.enum, [
    "start",
    "await",
    "read",
    "promote",
    "send",
    "cancel",
    "status",
    "help",
  ]);
  assert.ok(facade.parameters.properties.id, "id is offered directly");
  assert.ok(facade.parameters.properties.command, "command is offered directly");
  assert.ok(facade.parameters.properties.text, "text is offered directly");
  assert.deepEqual(facade.parameters.required, ["op"]);
  // The runtime's own guidelines never reach the system prompt.
  assert.ok(facade.promptGuidelines.every((line) => !line.includes("shell_start")));
});

test("op=help returns the runtime's own parameter schema and guidelines", async () => {
  const { api, tools } = fakeHost();
  shellLean(api);
  const [facade] = tools;
  const listing = textOf(await execute(facade, { op: "help" }));
  for (const op of ["start", "await", "read", "promote", "send", "cancel", "status"]) {
    assert.match(listing, new RegExp(`- ${op}: shell_`));
  }
  const start = textOf(await execute(facade, { op: "help", input: "start" }));
  assert.match(start, /start: shell_start/);
  for (const field of ["command", "scope", "binding", "timeoutSeconds", "inlineSettleMs"]) {
    assert.match(start, new RegExp(`"${field}"`));
  }
  assert.match(start, /Guidelines:/);
  // The runtime's prose names its own tools; help points at the facade instead.
  const body = start.split("\n").slice(2).join("\n");
  assert.doesNotMatch(body, /shell_(start|await|read|promote|send|cancel|status)/);
  assert.match(body, /shell` \(op `send`\)|shell \(op send\)/);
});

test("each operation routes to its runtime tool with translated parameters", async () => {
  const { upstream, calls } = stubUpstream();
  const { api, tools } = fakeHost();
  createShellFacade(upstream)(api);
  const [facade] = tools;
  assert.equal(tools.length, 1);

  await execute(facade, { op: "start", command: "make -j8" });
  await execute(facade, { op: "await", id: ["a", "b"] });
  await execute(facade, { op: "read", id: "a" });
  await execute(facade, { op: "promote", id: "a" });
  await execute(facade, { op: "send", id: "a", text: "y" });
  await execute(facade, { op: "cancel", id: "b" });
  await execute(facade, { op: "status", id: "a" });

  assert.deepEqual(
    calls.map((call) => [call.tool, call.params]),
    [
      ["shell_start", { command: "make -j8" }],
      ["shell_await", { ids: ["a", "b"] }],
      ["shell_read", { id: "a" }],
      ["shell_promote", { id: "a" }],
      ["shell_send", { id: "a", text: "y" }],
      ["shell_cancel", { ids: "b" }],
      ["shell_status", { id: "a" }],
    ],
  );
});

test("the advanced bag carries rare parameters and explicit fields win", async () => {
  const { upstream, calls } = stubUpstream();
  const { api, tools } = fakeHost();
  createShellFacade(upstream)(api);
  const [facade] = tools;
  await execute(facade, {
    op: "start",
    command: "pytest",
    input: '{"scope":"workspace","binding":"pipe","pattern":"ignored"}',
  });
  assert.deepEqual(calls.at(-1).params, {
    scope: "workspace",
    binding: "pipe",
    pattern: "ignored",
    command: "pytest",
  });
  // An object is accepted where a JSON string is documented.
  await execute(facade, { op: "read", id: "a", input: { mode: "grep", pattern: "error" } });
  assert.deepEqual(calls.at(-1).params, { mode: "grep", pattern: "error", id: "a" });
});

test("an omitted op is inferred only from an unambiguous shape", async () => {
  const { upstream, calls } = stubUpstream();
  const { api, tools } = fakeHost();
  createShellFacade(upstream)(api);
  const [facade] = tools;
  await execute(facade, { command: "true" });
  await execute(facade, { id: "a", text: "enter" });
  await execute(facade, { id: "a", pattern: "boom" });
  assert.deepEqual(
    calls.map((call) => call.tool),
    ["shell_start", "shell_send", "shell_read"],
  );
  // A bare handle could be read, status, cancel, send or promote.
  await assert.rejects(execute(facade, { id: "a" }), /shell op must be one of/);
});

test("alias fields from other tools are renamed", async () => {
  const { upstream, calls } = stubUpstream();
  const { api, tools } = fakeHost();
  createShellFacade(upstream)(api);
  const [facade] = tools;
  await execute(facade, { op: "status", ids: "a" });
  await execute(facade, { op: "start", cmd: "true" });
  await execute(facade, { op: "send", handle: "a", stdin: "y" });
  assert.deepEqual(
    calls.map((call) => call.params),
    [{ id: "a" }, { command: "true" }, { id: "a", text: "y" }],
  );
});

test("invalid parameters name the operation and point at help", async () => {
  const { api, tools } = fakeHost();
  shellLean(api);
  const [facade] = tools;
  await assert.rejects(execute(facade, { op: "start" }), /shell start parameters are invalid.*op=help/);
  await assert.rejects(execute(facade, { op: "start", input: "not json" }), /invalid JSON/);
  await assert.rejects(execute(facade, { op: "nope" }), /shell op must be one of/);
});

test("tool events are translated back to the runtime's tool names", async () => {
  const seen = [];
  const upstream = (pi) => {
    pi.on("tool_call", (event) => {
      seen.push({ event: "call", toolName: event.toolName, input: event.input });
    });
    pi.on("tool_result", (event) => {
      seen.push({ event: "result", toolName: event.toolName, input: event.input });
    });
    pi.registerTool({
      name: "shell_read",
      label: "Read",
      description: "",
      parameters: Type.Object({ id: Type.Optional(Type.String()) }),
      async execute() {
        return { content: [{ type: "text", text: "" }], details: {} };
      },
    });
  };
  const { api, tools, handlers } = fakeHost();
  createShellFacade(upstream)(api);
  assert.equal(tools[0].name, FACADE_NAME);

  const call = { type: "tool_call", toolName: "shell", toolCallId: "1", input: { op: "read", id: "a", input: '{"mode":"grep","pattern":"x"}' } };
  for (const handler of handlers.get("tool_call")) await handler(call, CTX);
  const result = { type: "tool_result", toolName: "shell", toolCallId: "1", input: call.input, content: [], isError: false };
  for (const handler of handlers.get("tool_result")) await handler(result, CTX);
  assert.deepEqual(seen, [
    { event: "call", toolName: "shell_read", input: { op: "read", id: "a", input: '{"mode":"grep","pattern":"x"}', mode: "grep", pattern: "x" } },
    { event: "result", toolName: "shell_read", input: { op: "read", id: "a", input: '{"mode":"grep","pattern":"x"}', mode: "grep", pattern: "x" } },
  ]);
  // Other tools and events are untouched.
  const untouched = { type: "tool_call", toolName: "bash", toolCallId: "2", input: { command: "ls" } };
  for (const handler of handlers.get("tool_call")) await handler(untouched, CTX);
  assert.equal(seen.at(-1).toolName, "bash");
});

test("a runtime tool that is not registered reports availability instead of crashing", async () => {
  const upstream = (pi) => {
    pi.registerTool({
      name: "shell_status",
      label: "Status",
      description: "",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
  };
  const { api, tools } = fakeHost();
  createShellFacade(upstream)(api);
  const [facade] = tools;
  const result = await execute(facade, { op: "start", command: "true" });
  assert.match(textOf(result), /shell start is unavailable/);
});

test("generated help text is renamed to the facade operations", () => {
  assert.equal(renameTools("use `shell_send` for a pty"), "use `shell` (op `send`) for a pty");
  assert.equal(renameTools("shell_read pages the log"), "shell (op read) pages the log");
  const renamed = renameTools("shell_start shell_await shell_promote shell_cancel shell_status");
  assert.doesNotMatch(renamed, /shell_(start|await|promote|cancel|status)/);
});

test("targetParams translates every handle shape the same way", () => {
  assert.deepEqual(targetParams({ op: "read", id: "x" }), { id: "x" });
  assert.deepEqual(targetParams({ op: "await", id: "x" }), { ids: "x" });
  assert.deepEqual(targetParams({ op: "cancel", id: ["x", "y"] }), { ids: ["x", "y"] });
  assert.deepEqual(targetParams({ op: "send", id: "x", text: "y" }), { id: "x", text: "y" });
  assert.deepEqual(targetParams({ op: "read", input: '{"id":"y"}' }), { id: "y" });
});
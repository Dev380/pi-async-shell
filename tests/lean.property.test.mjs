import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
import fc from "fast-check";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const modulePath = fileURLToPath(new URL("../src/lean.ts", import.meta.url));
const { createShellFacade, FACADE_NAME, targetParams } = await jiti.import(modulePath);

const OPS = ["start", "await", "read", "promote", "send", "cancel", "status"];
const MULTI_HANDLE_OPS = new Set(["await", "cancel"]);
const SINGLE_HANDLE_OPS = new Set(["read", "promote", "send", "status"]);
const RUNTIME_TOOL_NAMES = [
  "shell_start",
  "shell_await",
  "shell_read",
  "shell_promote",
  "shell_send",
  "shell_cancel",
  "shell_status",
];

/** A host that captures registrations and handlers. */
function host() {
  const tools = [];
  const handlers = new Map();
  const api = new Proxy(
    {
      registerTool(tool) {
        tools.push(tool);
      },
      registerCommand() {},
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      getSettings() {
        return {};
      },
      getCommands() {
        return [];
      },
      getAllTools() {
        return tools;
      },
      getActiveTools() {
        return tools.map((tool) => tool.name);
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
  return { api, tools, handlers };
}

/** A stand-in runtime; `observe` receives the events its handlers are given. */
function harness(observe) {
  const { api, tools, handlers } = host();
  const upstream = (pi) => {
    for (const name of RUNTIME_TOOL_NAMES) {
      pi.registerTool({
        name,
        label: name,
        description: "",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: "" }], details: {} };
        },
      });
    }
    if (observe) {
      pi.on("tool_call", observe);
      pi.on("tool_result", observe);
    }
  };
  createShellFacade(upstream)(api);
  return { facade: tools[0], handlers };
}

const facadeForPreparation = harness().facade;
const handle = fc.oneof(fc.string(), fc.array(fc.string(), { maxLength: 4 }));

test("property: the handle lands on the key its operation expects", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...OPS),
      handle,
      fc.dictionary(fc.string(), fc.jsonValue()),
      (op, id, advanced) => {
        const routed = targetParams({ op, id, input: JSON.stringify(advanced) });
        if (MULTI_HANDLE_OPS.has(op)) {
          assert.deepEqual(routed.ids, id);
          assert.equal(routed.id, advanced.id);
        } else if (SINGLE_HANDLE_OPS.has(op)) {
          assert.deepEqual(routed.id, id);
          assert.equal(routed.ids, advanced.ids);
        } else {
          // start carries no handle of its own; a handle in the bag is untouched.
          assert.equal(JSON.stringify(routed.id), JSON.stringify(advanced.id));
          assert.equal(JSON.stringify(routed.ids), JSON.stringify(advanced.ids));
        }
        // Every other advanced field survives unchanged.
        for (const [key, value] of Object.entries(advanced)) {
          if (key === "id" || key === "ids") continue;
          assert.equal(JSON.stringify(routed[key]), JSON.stringify(value));
        }
      },
    ),
    { numRuns: 300 },
  );
});

test("property: an explicit op survives preparation unchanged and stays idempotent", () => {
  fc.assert(
    fc.property(fc.constantFrom(...OPS), fc.dictionary(fc.string(), fc.jsonValue()), (op, fields) => {
      const prepared = facadeForPreparation.prepareArguments({ ...fields, op });
      assert.equal(prepared.op, op);
      assert.deepEqual(facadeForPreparation.prepareArguments(prepared), prepared);
    }),
    { numRuns: 300 },
  );
});

test("property: an object bag is serialized, a string bag is left alone", () => {
  fc.assert(
    fc.property(fc.dictionary(fc.string(), fc.jsonValue()), fc.string(), (input, encoded) => {
      const fromObject = facadeForPreparation.prepareArguments({ op: "read", input });
      assert.equal(typeof fromObject.input, "string");
      assert.deepEqual(JSON.parse(fromObject.input), JSON.parse(JSON.stringify(input)));
      const fromString = facadeForPreparation.prepareArguments({ op: "read", input: encoded });
      assert.equal(fromString.input, encoded);
    }),
    { numRuns: 300 },
  );
});

test("property: every facade event is reported under its runtime tool name", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...OPS), handle, fc.jsonValue(), async (op, id, bag) => {
      const seen = [];
      const { handlers } = harness((event) => seen.push(event));
      const input = { op, id, input: JSON.stringify(bag) };
      const call = { type: "tool_call", toolName: FACADE_NAME, toolCallId: "1", input };
      for (const handler of handlers.get("tool_call")) await handler(call, {});
      assert.equal(seen.length, 1);
      assert.equal(seen[0].toolName, `shell_${op}`);
      // The advanced bag is surfaced for the friction observer's shape fields.
      const expected = {
        ...(bag && typeof bag === "object" && !Array.isArray(bag) ? bag : {}),
        ...input,
      };
      assert.equal(JSON.stringify(seen[0].input), JSON.stringify(expected));
      // A call to any other tool is passed through untouched.
      const other = { type: "tool_call", toolName: "bash", toolCallId: "2", input: { command: "ls" } };
      for (const handler of handlers.get("tool_call")) await handler(other, {});
      assert.equal(seen.at(-1).toolName, "bash");
    }),
    { numRuns: 200 },
  );
});
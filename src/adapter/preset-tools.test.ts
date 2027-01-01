// `presets` and `bridgeTools`: the tools a session's CLI is offered beside its dsh tools follow the
// agent preset the session runs under. A preset with an entry gets that entry's built-ins and the
// bridge's own tools it names, and one left out is neither listed nor run nor named in the
// guidance; a session under any other preset keeps the mount's config object, untouched.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import type { DshToolsRegistry, Session, SessionStore } from "../dsh.js";
import { asSessionId } from "../dsh.js";
import { handleRpc, KEY_HEADER, MCP_PATH, registerMcpBridge } from "../mcp.js";
import type { RpcEnv } from "../mcp.js";
import { OWN_TOOL_NAMES } from "../mcp-config.js";
import {
  fakeAgent,
  fakePluginContext,
  fakeSession,
  fakeSessionController,
  notFaked,
  objectOf,
  parseJson,
  rowsOf,
  rpcFirstText,
  rpcResult,
  rpcToolNames,
  rpcWireResult,
} from "../test-context.js";
import { tempDir } from "../test-tmp.js";
import { buildArgs, dshToolsGuidance } from "./cli.js";
import { ClaudeCodeAdapter } from "./class.js";
import { Config } from "./config.js";
import { bridgeToolsOn, PRESET_TOOL_KEYS, presetOverlay } from "./preset-tools.js";

const SESSION_TOOLS = ["open_session", "prompt_session", "wait_session"];

/** The value after `flag`, or undefined when the flag is absent. */
const valueOf = (args: Array<string>, flag: string) => {
  const i = args.indexOf(flag);

  return i === -1 ? undefined : args[i + 1];
};

// An empty map, no preset, a preset the map does not name, an entry that sets nothing: the very
// same object comes back, so everything that tells a session's own config by identity is unmoved.
const base = new Config({});

assert.deepEqual(base.presets, {}, "no preset has tool settings of its own by default");

assert.deepEqual(base.bridgeTools, ["default"]);

assert.equal(presetOverlay(base, {}, "work-lead"), base);

const mapped = new Config({
  builtinTools: ["ToolSearch"],
  toolLoading: "dsh",
  presets: {
    "work-lead": { bridgeTools: [] },
    "work-worker": { bridgeTools: ["compact_recall"], builtinTools: [], followToolSet: true },
    empty: {},
  },
});

assert.equal(presetOverlay(mapped, mapped.presets, null), mapped, "no preset recorded");

assert.equal(presetOverlay(mapped, mapped.presets, undefined), mapped);

assert.equal(presetOverlay(mapped, mapped.presets, "standard"), mapped, "a preset not in the map");

assert.equal(presetOverlay(mapped, mapped.presets, "empty"), mapped, "an entry that sets nothing");

assert.equal(presetOverlay(mapped, mapped.presets, "toString"), mapped, "not an inherited name");

// A key an entry leaves out keeps the mount's value. The schema must not fill it in: a list
// defaulted to [] would switch every built-in off for a preset that only named its bridge tools.
const lead = presetOverlay(mapped, mapped.presets, "work-lead");

assert.notEqual(lead, mapped);

assert.deepEqual(lead.bridgeTools, []);

assert.deepEqual(lead.builtinTools, ["ToolSearch"], "the mount's built-ins stay");

assert.equal(lead.toolLoading, "dsh");

assert.equal(lead.followToolSet, false);

assert.deepEqual(mapped.bridgeTools, ["default"], "the mount's own config is not written to");

const worker = presetOverlay(mapped, mapped.presets, "work-worker");

assert.deepEqual(
  PRESET_TOOL_KEYS.map((key) => worker[key]),
  [[], ["compact_recall"], "dsh", [], true],
);

assert.throws(
  () => new Config(objectOf(parseJson('{"presets":{"a":{"builtinTools":"Bash"}}}'))),
  "a list given as a word is refused, not read as no list",
);

// Which of the bridge's own tools a list leaves on.
assert.equal(bridgeToolsOn(["default"]), OWN_TOOL_NAMES);

assert.deepEqual([...bridgeToolsOn([])], []);

assert.deepEqual([...bridgeToolsOn(["compact_recall", "bash", "nothing"])], ["compact_recall"]);

// The command line: the preset's built-ins are the `--tools` list.
assert.equal(valueOf(buildArgs({ model: "m", config: lead }), "--tools"), "ToolSearch");

assert.equal(valueOf(buildArgs({ model: "m", config: worker }), "--tools"), "");

const schema = (name: string) => ({
  name,
  description: "",
  parameters: { type: "object", properties: {} },
});

const tools: DshToolsRegistry = {
  getAll: () => [schema("work_report"), schema("work_ask")],
  get: () => undefined,
};

let ran = 0;

/** A bridge's own tool that only counts its runs. */
const own = async () => {
  ran += 1;

  return "ran";
};

/** The env of one request, with the bridge's own tools the host provided. */
const env = (given: Partial<RpcEnv>): RpcEnv => ({
  tools,
  agent: fakeAgent(),
  signal: new AbortController().signal,
  version: "t",
  ...given,
});

/** One tools/call of `name` under `given`. */
const call = (name: string, given: Partial<RpcEnv>) =>
  handleRpc(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } },
    env(given),
  );

// A tool the host does not provide is not listed, and a call that names it anyway runs nothing:
// Claude Code finds tools by search, and a session can also be told a name.
{
  const none = env({});
  const list = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, none);

  assert.deepEqual(rpcToolNames(list), ["work_report", "work_ask"]);

  for (const name of [...SESSION_TOOLS, "compact_recall"]) {
    const reply = await call(name, {});

    assert.equal(rpcResult(reply).isError, true, `${name} is refused`);

    assert.equal(rpcFirstText(reply), `unknown tool ${name}`);
  }

  assert.equal(ran, 0);

  const all = await handleRpc(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    env({ open: own, prompt: own, wait: own, recall: own }),
  );

  assert.deepEqual(rpcToolNames(all), [
    "work_report",
    "work_ask",
    ...SESSION_TOOLS,
    "compact_recall",
  ]);

  assert.equal(rpcFirstText(await call("wait_session", { wait: own })), "ran");

  assert.equal(ran, 1);
}

// The mounted bridge asks per session which of its own tools are on: one session gets none of the
// three that reach other sessions, the next one all four, over the same listener.
{
  const tmp = tempDir("omc-preset-tools-");
  const cleanups: Array<() => void> = [];
  const agent = fakeAgent({ id: asSessionId("lead") });

  const host = fakePluginContext({
    webServer: { port: 43_121, register: () => () => {} },
    tools,
    agents: { get: () => agent },
    sessionController: fakeSessionController(),
    services: { desktopBrowserAccess: { ordinaryBrowserEnabled: false } },
    effect: (fn) => {
      const dispose = fn();

      if (dispose) {
        cleanups.push(dispose);
      }
    },
  });

  const ctx = fakePluginContext({
    inject: (_names, cb) => {
      cb(host);
    },
  });

  const asked: Array<string> = [];

  const bridge = await registerMcpBridge(ctx, {
    log: () => {},
    version: "t",
    keyFile: join(tmp, "mcp.key"),
    recall: async () => "recalled",
    ownTools: (sessionId) => {
      asked.push(sessionId);

      return bridgeToolsOn(
        sessionId === "lead" ? ["compact_recall"] : sessionId === "worker" ? [] : ["default"],
      );
    },
  });

  /** One JSON-RPC request to the bridge as `session`, answered as the wire result. */
  const post = async (session: string, method: string, params?: Record<string, unknown>) => {
    const response = await fetch(`${bridge.base}${MCP_PATH}/${session}`, {
      method: "POST",
      headers: { "content-type": "application/json", [KEY_HEADER]: bridge.key },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

    return rpcWireResult(await response.json());
  };

  /** The tool names the bridge lists for `session`. */
  const names = async (session: string) =>
    rowsOf((await post(session, "tools/list")).tools, { name: "string" }).map((t) => t.name);

  assert.deepEqual(await names("lead"), ["work_report", "work_ask", "compact_recall"]);

  assert.deepEqual(await names("chat"), [
    "work_report",
    "work_ask",
    ...SESSION_TOOLS,
    "compact_recall",
  ]);

  const refused = await post("lead", "tools/call", {
    name: "open_session",
    arguments: { prompt: "do the task for me" },
  });

  assert.equal(refused.isError, true, "a lead that names open_session anyway is refused");

  assert.deepEqual(await names("worker"), ["work_report", "work_ask"], "none of the four");

  const noRecall = await post("worker", "tools/call", { name: "compact_recall", arguments: {} });

  assert.equal(noRecall.isError, true, "the host's recall is not run for a session without it");

  const recalled = await post("lead", "tools/call", { name: "compact_recall", arguments: {} });

  assert.equal(recalled.isError, undefined, "the one own tool its preset keeps still runs");

  assert.ok(asked.includes("lead") && asked.includes("chat"));

  // What the turn's guidance and tool-set digest are built from holds the same tools.
  assert.deepEqual(
    bridge.toolsFor("lead")?.map((t) => t.name),
    ["work_report", "work_ask", "compact_recall"],
  );

  assert.ok(
    !dshToolsGuidance(bridge.toolsFor("lead")).includes("session"),
    "the guidance names no session tool the lead does not have",
  );

  assert.ok(dshToolsGuidance(bridge.toolsFor("chat")).includes("mcp__dsh__open_session"));

  for (const dispose of cleanups) {
    dispose();
  }
}

// The adapter works a session's config out from its preset: before the session's first turn here
// (the bridge can be asked first, by a process that outlived a restart) and at each turn.
{
  const presetOf: Record<string, string | null> = { lead: "work-lead", chat: "standard" };

  const get: SessionStore["get"] = (id) =>
    Object.hasOwn(presetOf, id) ? fakeSession({ id }) : undefined;

  const adapter = new ClaudeCodeAdapter(
    fakePluginContext({
      on() {},
      sessions: { get },
      services: {
        agentPresets: {
          presetForSession: (session: Session) => presetOf[String(session.id)] ?? null,
          list: notFaked("agentPresets.list"),
        },
      },
    }),
    mapped,
  );

  assert.deepEqual(adapter.configFor("lead").bridgeTools, [], "known before any turn");

  assert.equal(
    adapter.configFor("chat"),
    adapter.config,
    "another preset keeps the mount's config",
  );

  assert.equal(adapter.configFor("unknown"), adapter.config, "a session dsh does not hold");

  assert.equal(adapter.configFor(undefined), adapter.config, "a side call");

  const turn = await adapter.sessionConfigOf("lead");

  assert.deepEqual(turn.bridgeTools, []);

  assert.equal(adapter.configFor("lead"), turn, "the turn's config is the one the bridge reads");

  assert.equal(await adapter.sessionConfigOf("chat"), adapter.config);

  assert.equal(adapter.sessionConfigs.has("chat"), false);
}

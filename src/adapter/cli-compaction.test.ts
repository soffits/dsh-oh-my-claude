// dsh's compaction of a Claude session answered by Claude Code's own: the route, the `/compact`
// run on the session's CLI, the reuse of a summary the CLI already made, and the sync after it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeCodeAdapter, Config, registryKey } from "../adapter.js";
import { asSessionId } from "../dsh.js";
import type { JsonValue, ModelRoute, SessionEvent, SessionHeader } from "../dsh.js";
import type { ClaudeEvent, ClaudeProcess, ClaudeProcessSpec, RelayEvent } from "../process.js";
import {
  fakeAgent,
  fakeClaudeProcess,
  fakePluginContext,
  fakeSession,
  fakeSubprocessHandle,
  notFaked,
  objectOf,
  parseJson,
} from "../test-context.js";
import type { PluginContextOverrides } from "../test-context.js";
import { cliMidTurn, compactionRoute } from "./cli-compaction.js";
import type { CompactionFacts } from "./cli-compaction.js";
import { tempDir } from "../test-tmp.js";
import type { FoldedTurn } from "../transcript.js";
import { hub } from "../events.js";
import { setClientLocale } from "../locale.js";
import { setTimeout as sleep } from "node:timers/promises";
import { projectDirName } from "./transcript-watch.js";
import { keepFileOf } from "../self-compact.js";
import type { CompactRequest } from "../self-compact.js";

const facts = (o: Partial<CompactionFacts> = {}): CompactionFacts => ({
  enabled: true,
  pending: undefined,
  provider: "claude-code",
  ownProvider: "claude-code",
  exchange: false,
  stale: false,
  reachable: true,
  midTurn: false,
  subagent: false,
  justCompacted: false,
  switchPending: false,
  ...o,
});

const refusal = (o: Partial<CompactionFacts>) => {
  const route = compactionRoute(facts(o));

  return route.kind === "refuse" ? route : undefined;
};

assert.deepEqual(compactionRoute(facts()), { kind: "cli" });

assert.equal(compactionRoute(facts({ enabled: false, pending: "S" })).kind, "fallback");

assert.deepEqual(
  compactionRoute(
    facts({
      pending: "S",
      provider: "deepseek",
      exchange: true,
      stale: true,
      reachable: false,
      midTurn: true,
      justCompacted: true,
    }),
  ),
  { kind: "reuse", summary: "S" },
  "a pending summary serves any dsh compaction",
);

assert.equal(refusal({ midTurn: true })?.owe, true, "mid-turn: refused, compacted once idle");

assert.match(refusal({ midTurn: true })?.why ?? "", /mid-turn/);

assert.equal(refusal({ midTurn: true })?.say, "compactAfterTurn");

{
  const child = refusal({ midTurn: true, subagent: true });

  assert.equal(child?.owe, false, "a child agent is settled when idle: nothing is owed");
  assert.equal(child?.say, "compactNextTurn", "and its refusal names the turn that compacts it");
  assert.match(child?.why ?? "", /mid-turn.*next turn starts/);
}

assert.deepEqual(
  refusal({ justCompacted: true, midTurn: true, subagent: true }),
  refusal({ justCompacted: true, midTurn: true }),
  "a compaction the CLI already made reads the same for a child agent",
);

assert.deepEqual(compactionRoute(facts({ subagent: true })), { kind: "cli" }, "idle: compacted");

assert.deepEqual(
  compactionRoute(facts({ subagent: true, midTurn: true, pending: "S" })),
  { kind: "reuse", summary: "S" },
  "a pending summary serves a child agent mid-turn",
);

assert.deepEqual(compactionRoute(facts({ subagent: true, midTurn: true, switchPending: true })), {
  kind: "fallback",
  why: "model switch pending",
});

assert.equal(refusal({ justCompacted: true })?.owe, false, "already compacted: nothing is owed");

assert.equal(refusal({ justCompacted: true, midTurn: true })?.owe, false);

assert.deepEqual(
  compactionRoute(facts({ midTurn: true, switchPending: true })),
  { kind: "fallback", why: "model switch pending" },
  "a failed compaction ahead of a switch fails the switch",
);

assert.equal(compactionRoute(facts({ justCompacted: true, switchPending: true })).kind, "fallback");

assert.deepEqual(
  compactionRoute(facts({ switchPending: true })),
  { kind: "cli" },
  "an idle CLI compacts ahead of a switch between Claude models",
);

assert.deepEqual(compactionRoute(facts({ provider: "deepseek", midTurn: true })), {
  kind: "fallback",
  why: "switching to deepseek",
});

assert.deepEqual(
  compactionRoute(facts({ provider: undefined })),
  { kind: "cli" },
  "an unreadable provider is not a switch",
);

assert.deepEqual(compactionRoute(facts({ exchange: true })), {
  kind: "fallback",
  why: "a terminal exchange is on its way into dsh",
});

assert.deepEqual(compactionRoute(facts({ stale: true })), {
  kind: "fallback",
  why: "the live process is due to be replaced",
});

// Both outlast the dsh turn they land in, so mid-turn they must not bring the one-shot back.
for (const terminal of [{ exchange: true }, { stale: true }]) {
  assert.equal(refusal({ ...terminal, midTurn: true })?.owe, true, "refused and owed");
  assert.equal(refusal({ ...terminal, justCompacted: true })?.say, "compactAlreadyDone");
}

assert.equal(compactionRoute(facts({ reachable: false })).kind, "fallback");

const idleCli = { busy: false, relays: { size: 0 }, parked: undefined, steerPending: false };

assert.equal(cliMidTurn(idleCli), false);

assert.equal(cliMidTurn({ ...idleCli, busy: true }), true);

assert.equal(cliMidTurn({ ...idleCli, relays: { size: 1 } }), true);

assert.equal(cliMidTurn({ ...idleCli, parked: "steer" }), true);

// A steer on stdin that no tool result took: the CLI runs it as its own turn next (#411).
assert.equal(cliMidTurn({ ...idleCli, steerPending: true }), true);

const stateDir = tempDir("omc-cli-compaction-");
const resumeLog = () => readFile(join(stateDir, "resume.log"), "utf8").catch(() => "");

/** The last resume.log line matching `pattern`, waiting for a write still on its way. */
const logLine = async (pattern: RegExp) => {
  for (let i = 0; i < 200; i++) {
    const found = (await resumeLog()).split("\n").findLast((l) => pattern.test(l));

    if (found !== undefined) {
      return found;
    }

    await sleep(5);
  }

  return undefined;
};

/** An adapter over a fake context carrying `ctx`, with `config`, writing its log under the suite's
 *  state dir. */
const adapterWith = (
  ctx: PluginContextOverrides = {},
  config: Parameters<typeof Config>[0] = {},
) => {
  const a = new ClaudeCodeAdapter(
    // No agent is registered unless a block hands one in.
    fakePluginContext({
      on() {},
      logger: { info() {}, warn() {} },
      agents: { get: () => undefined },
      ...ctx,
    }),
    Config(config),
  );

  a.stateDir = stateDir;

  return a;
};

/** A session store answering one session: its header and its log's events. */
const sessionsWith = (
  header: Partial<SessionHeader>,
  events: Array<SessionEvent> = [],
  ran: Partial<ModelRoute> = { provider: "claude-code", model: "claude-opus-5-5" },
) => ({
  get: () =>
    fakeSession({
      header,
      snapshotEvents: () => events,
      requestHeader: () => ({ version: 1, config: ran }),
    }),
});

/** A live, idle CLI that answers `/compact` with `events`, then a result. `killed()` says whether
 *  it was killed. */
const cliAnswering = (
  events: Array<ClaudeEvent>,
  o: Partial<Omit<ClaudeProcess, "spec">> & { spec?: Partial<ClaudeProcessSpec> } = {},
) => {
  const written: Array<string> = [];
  let queue: Array<ClaudeEvent> = [];
  let killed = false;

  const proc = fakeClaudeProcess({
    busy: false,
    resuming: true,
    parked: undefined,
    hasTurnOutput: () => false,
    lastUsed: 0,
    kill() {
      killed = true;
    },
    write(line: string) {
      written.push(line);

      if (line.includes("/compact")) {
        queue = [...events, { type: "result", subtype: "success" }];
      }

      return true;
    },
    async nextEvent(): Promise<ClaudeEvent | null> {
      return queue.shift() ?? null;
    },
    ...o,
    spec: { cwd: "/work", sessionId: "claude-1", ...o.spec },
  });

  // compactOnCli reads only the fields above.
  return { proc, written, killed: () => killed };
};

/** A relay waiting on dsh, which is all a mid-turn check counts. */
const waitingRelay = (id: string): RelayEvent => ({
  type: "dsh_relay",
  id,
  name: "bash",
  args: {},
  resolve: () => {},
  reject: () => {},
});

const boundary: ClaudeEvent = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { pre_tokens: 1234 },
};

const exchange: FoldedTurn = { id: "t1", time: 0, content: [], steps: [] };

/** What the terminal mirror leaves on a session: an exchange shown or waiting, or a process that
 *  has not read one. */
const terminalStates: Array<{
  name: string;
  proc?: Partial<ClaudeProcess>;
  put?: (a: ClaudeCodeAdapter) => void;
}> = [
  { name: "queued", put: (a) => a.mirrors.set("s1", { queue: [exchange] }) },
  {
    name: "in flight",
    put: (a) =>
      a.mirrors.set("s1", { queue: [], inFlight: { id: "m1", turn: exchange, at: Date.now() } }),
  },
  {
    name: "streaming",
    put: (a) =>
      a.streaming.set("s1", {
        id: "m1",
        path: "/t.jsonl",
        box: {},
        start: 0,
        shown: 0,
        done: false,
        startedAt: Date.now(),
      }),
  },
  { name: "stale", proc: { staleContext: true } },
];

// The mirror switch is for the whole box: on, with nothing from a terminal in this session (one
// already shown leaves its empty queue behind), the CLI compacts.
{
  const a = adapterWith();
  const { proc, written } = cliAnswering([boundary]);
  a.terminalSync = true;
  a.mirrors.set("s1", { queue: [] });
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.compactSummary = async () => "fresh summary";
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.match(written[0] ?? "", /"\/compact /);
}

for (const { name, proc: state, put } of terminalStates) {
  // Idle: `/compact` would fork the transcript, so the one-shot answers and stdin stays quiet.
  const idle = adapterWith();
  const quiet = cliAnswering([boundary], state);
  idle.terminalSync = true;
  put?.(idle);
  idle.processes.set(registryKey(idle.providerId, "s1"), quiet.proc);
  idle.compactSummary = async () => "unused";
  assert.equal(await idle.compactionFromCli("s1"), undefined, name);
  assert.deepEqual(quiet.written, [], name);

  // Mid-turn: refused and owed, or dsh would run the one-shot before every step.
  const running = adapterWith();
  const busy = cliAnswering([boundary], { ...state, busy: true });
  running.terminalSync = true;
  put?.(running);
  running.processes.set(registryKey(running.providerId, "s1"), busy.proc);
  await assert.rejects(running.compactionFromCli("s1"), /mid-turn/, name);
  assert.equal(running.owedCompactions.has("s1"), true, name);
  assert.deepEqual(busy.written, [], name);
}

// A pending summary is handed over and taken; the CLI is not touched.
{
  const a = adapterWith();
  a.pendingCompactions.set("s1", "CLI summary");
  assert.equal(await a.compactionFromCli("s1"), "CLI summary");
  assert.equal(a.pendingCompactions.has("s1"), false, "taken once");
}

// Switched off: the one-shot summarizer answers, even with a summary pending.
{
  const a = adapterWith({}, { cliCompaction: false });
  a.pendingCompactions.set("s1", "CLI summary");
  assert.equal(await a.compactionFromCli("s1"), undefined);
}

// `/compact` on the live CLI: the boundary's preTokens pick the summary; the process ends idle.
{
  const a = adapterWith();

  const { proc, written, killed } = cliAnswering([
    { type: "system", subtype: "status", status: "compacting" },
    { type: "control_request", request_id: "r1", request: { subtype: "hook_callback" } },
    boundary,
  ]);

  a.processes.set(registryKey(a.providerId, "s1"), proc);
  const asked: Array<unknown> = [];
  a.compactSummary = async (...args) => {
    asked.push(args);

    return "fresh summary";
  };

  const publish = hub.publish.bind(hub);
  const told: Array<string | null> = [];

  hub.publish = (e) => {
    if (e.kind === "compacted") {
      told.push(e.session);
    }
  };

  try {
    assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  } finally {
    hub.publish = publish;
  }

  // dsh runs this inside the turn its check precedes; the context nudge drops its old figure.
  assert.deepEqual(told, ["s1"], "the session's tabs hear the compaction ended");
  assert.match(
    written[0]!,
    /"\/compact Open the summary with a short section on the people/,
    "the prompt is the CLI's own command, with the people section asked for",
  );
  assert.match(written[1]!, /not supported while compacting/, "a control request is refused");
  assert.deepEqual(asked, [["/work", "claude-1", 1234]]);
  assert.equal(proc.busy, false);
  assert.equal(killed(), false, "the session's process stays for its next turn");

  // dsh still prices the prompt the last request reported, so it asks again in the same check:
  // refused until the next request reports the compacted one, and nothing is owed.
  await assert.rejects(a.compactionFromCli("s1"), /already compacted this session/);
  assert.equal(written.filter((l) => l.includes("/compact")).length, 1, "one /compact, not two");
  assert.equal(a.owedCompactions.has("s1"), false);
}

// A message dsh splices while its `/compact` runs stays in dsh's inbox: written to stdin, the CLI
// would run it as a turn of its own after the compaction, with nobody reading.
{
  const handlers: Record<string, (session: unknown, event: unknown) => void> = {};

  const a = adapterWith({
    on(name: string, fn: (session: unknown, event: unknown) => void) {
      handlers[name] = fn;
    },
  });

  const { proc, written } = cliAnswering([boundary], { sent: new Set<string>() });
  const next = proc.nextEvent.bind(proc);
  let compactingSeen = false;
  proc.nextEvent = async () => {
    compactingSeen ||= proc.compacting;
    handlers["session/event"]?.(
      { id: "s1" },
      {
        type: "agent/inbox/spliced",
        data: {
          target: "next-step",
          inserted: [
            {
              role: "user",
              source: { kind: "user", rpcId: "r1" },
              content: [{ type: "text", text: "and the docs" }],
            },
          ],
        },
      },
    );

    return next();
  };

  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.compactSummary = async () => "fresh summary";
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.equal(compactingSeen, true);
  assert.equal(written.length, 1, "only /compact went to stdin");
  assert.equal(proc.compacting, false);
}

// A compaction the CLI reports failed, or one that never reached a boundary, is no summary.
const unfinished: Array<[Array<ClaudeEvent>, string]> = [
  [
    [{ type: "system", subtype: "status", status: null, compact_result: "failed" }],
    "Claude Code reported the compaction failed",
  ],
  [
    [{ type: "assistant", message: { content: [] } }],
    "Claude Code ended the command without a compaction",
  ],
];

for (const [events, why] of unfinished) {
  const a = adapterWith();
  const { proc } = cliAnswering(events);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.compactSummary = async () => "unused";
  const publish = hub.publish.bind(hub);
  const told: Array<string> = [];

  hub.publish = (e) => {
    told.push(e.kind);
  };

  try {
    assert.equal(await a.compactionFromCli("s1"), undefined);
  } finally {
    hub.publish = publish;
  }

  assert.equal(proc.busy, false);
  assert.ok(!told.includes("compacted"), "no compaction, no word to the tabs");

  assert.match(
    (await logLine(/compaction s1: one-shot, no summary from \/compact on the CLI: Claude Code/)) ??
      "",
    new RegExp(`: ${why}$`),
    "the log says what happened, not only that there is no summary",
  );
}

// The boundary came but the summary is not in the transcript.
{
  const a = adapterWith();
  const { proc } = cliAnswering([boundary]);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.compactSummary = async () => undefined;
  a.retainTail = async () => {};

  assert.equal(await a.compactionFromCli("s1"), undefined);

  assert.match(
    (await logLine(
      /compaction s1: one-shot, no summary .*its summary is not in the transcript$/,
    )) ?? "",
    /Claude Code compacted, but/,
  );
}

// A CLI that is gone, or takes no input, is no summary either, and says so.
{
  const a = adapterWith();
  a.revive = async () => undefined;
  assert.deepEqual(await a.compactOnCli("s1"), { why: "no live Claude Code to run it on" });

  const closed = adapterWith();
  const { proc } = cliAnswering([boundary], { write: () => false });
  closed.processes.set(registryKey(closed.providerId, "s1"), proc);
  assert.deepEqual(await closed.compactOnCli("s1"), { why: "Claude Code took no input" });
  assert.equal(proc.busy, false);
}

// A CLI mid-turn is left alone: the request is refused and owed until the session is idle.
const midTurn: Array<Partial<ClaudeProcess>> = [
  { busy: true },
  { relays: new Map([["t1", waitingRelay("t1")]]) },
  { parked: "steer" },
  // The turn ended with a steer still queued in the CLI: `/compact` would wait behind the turn the
  // CLI runs for it, and a dsh tool called there would wait on this compaction (#411).
  { steerPending: true },
];

for (const state of midTurn) {
  const a = adapterWith();
  const { proc, written } = cliAnswering([boundary], state);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  await assert.rejects(a.compactionFromCli("s1"), /mid-turn/);
  assert.deepEqual(written, []);
  assert.equal(a.owedCompactions.has("s1"), true);
}

assert.match(await resumeLog(), /compaction s1: refused, owed until idle: Claude Code is mid-turn/);

// The row dsh draws reads the person's language; the log keeps its English.
{
  setClientLocale("zh");

  try {
    const a = adapterWith();
    const { proc } = cliAnswering([boundary], { busy: true });
    a.processes.set(registryKey(a.providerId, "s1"), proc);
    await assert.rejects(a.compactionFromCli("s1"), /这一轮结束后/);
  } finally {
    setClientLocale(undefined);
  }
}

// The refusal reaches dsh as a failed stream, so its compaction fails at once and the step goes on.
{
  const a = adapterWith();
  const { proc } = cliAnswering([boundary], { busy: true });
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  const chunks: Array<unknown> = [];

  const run = async () => {
    for await (const c of a.stream({
      provider: "claude-code",
      model: "m",
      messages: [],
      sessionId: asSessionId("s1"),
      purpose: "compaction",
    })) {
      chunks.push(c);
    }
  };

  await assert.rejects(run, /mid-turn/);
  assert.deepEqual(chunks, []);
}

// A model picked mid-turn: dsh may be compacting ahead of the switch, which a refusal would fail,
// so the one-shot summarizer answers. A pick that only changes the effort is no switch.
{
  const pick = (model: string): Array<SessionEvent> => [
    { type: "request/header", seq: 0, time: 0, data: {} },
    { type: "model/selection", seq: 1, time: 0, data: { provider: "claude-code", model } },
  ];

  const a = adapterWith({ sessions: sessionsWith({}, pick("claude-sonnet-5-5")) });
  const { proc, written } = cliAnswering([boundary], { busy: true });
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.equal(await a.compactionFromCli("s1"), undefined);
  assert.deepEqual(written, []);
  assert.equal(a.owedCompactions.has("s1"), false);

  const same = adapterWith({ sessions: sessionsWith({}, pick("claude-opus-5-5")) });
  same.processes.set(registryKey(same.providerId, "s1"), proc);
  await assert.rejects(same.compactionFromCli("s1"), /mid-turn/);
}

// A subagent or team member is refused mid-turn too, but owes nothing: dsh settles it as soon as it
// is idle, so its next turn's start compacts instead.
{
  const a = adapterWith({ sessions: sessionsWith({ origin: "subagent" }) });
  const { proc } = cliAnswering([boundary], { busy: true });
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  await assert.rejects(a.compactionFromCli("s1"), /mid-turn/);
  assert.equal(a.owedCompactions.has("s1"), false);
}

// What a child agent is told names the turn that compacts it and says to carry on, in the person's
// language, and says it the same way every time dsh asks again while the turn runs on: the log
// never reads as owed, nothing is scheduled, and no ask changes the answer.
{
  const a = adapterWith({ sessions: sessionsWith({ origin: "subagent" }) });
  const { proc, written } = cliAnswering([boundary], { busy: true });
  a.processes.set(registryKey(a.providerId, "s1"), proc);

  for (let ask = 0; ask < 31; ask++) {
    await assert.rejects(
      a.compactionFromCli("s1"),
      /mid-turn, so nothing can be compacted now\. Carry on with the turn: .* its next turn starts\./,
    );
  }

  assert.deepEqual(written, [], "the CLI is left alone");
  assert.equal(a.owedCompactions.size, 0);
  assert.equal(a.syncingCompactions.size, 0);

  assert.doesNotMatch(
    await resumeLog(),
    /compaction s1: refused, owed until idle: Claude Code is mid-turn; this subagent/,
  );

  assert.match(
    (await logLine(/compaction s1: refused: Claude Code is mid-turn; this subagent/)) ?? "",
    /refused: Claude Code is mid-turn; this subagent's session compacts with Claude Code's own \/compact when its next turn starts$/,
  );

  setClientLocale("zh");

  try {
    await assert.rejects(a.compactionFromCli("s1"), /请继续这一轮：下一轮开始时/);
  } finally {
    setClientLocale(undefined);
  }
}

// A Claude session that never finished a turn has nothing to compact and gets no prompt.
{
  const a = adapterWith();
  a.claudeHome = stateDir;

  const { proc, written, killed } = cliAnswering([boundary], {
    resuming: false,
    spec: { cwd: "/work", sessionId: "never-started" },
  });

  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.equal(await a.compactionFromCli("s1"), undefined);
  assert.deepEqual(written, []);
  assert.equal(killed(), false, "a process that was already running is not this call's to end");

  assert.match(
    (await logLine(/compaction s1: one-shot, no summary .*has not finished a turn yet$/)) ?? "",
    /\/compact on the CLI: the Claude session has not finished a turn yet$/,
  );
}

// stream(): a compaction request answered from the pending summary, as plain text.
{
  const a = adapterWith();
  a.pendingCompactions.set("s1", "CLI summary");
  const chunks = [];

  for await (const c of a.stream({
    provider: "claude-code",
    model: "m",
    messages: [],
    sessionId: asSessionId("s1"),
    purpose: "compaction",
  })) {
    chunks.push(c);
  }

  assert.ok(JSON.stringify(chunks).includes("CLI summary"), "the summary is the answer");
  assert.deepEqual(chunks.at(-1), { type: "finish", reason: { kind: "stop" } });
}

// Each request clears the just-compacted mark, since its usage is what dsh prices next. A new
// Claude turn also drops a pending summary and an owed compaction; a relay or steer step, still
// inside the turn they belong to, keeps them.
for (const mode of ["relay", "steer", "prompt"] as const) {
  const a = adapterWith();

  for (const id of ["s1", "s2"]) {
    a.pendingCompactions.set(id, "CLI summary");
    a.owedCompactions.add(id);
    a.compactedSinceRequest.add(id);
  }

  const { proc } = cliAnswering([]);

  const options = {
    provider: "claude-code",
    model: "m",
    messages: [],
    sessionId: asSessionId("s1"),
  };

  // The fields turn() reads before it stops on the stand-in process.
  a.continuationFor = () =>
    mode === "relay"
      ? { mode, proc, options, results: [] }
      : mode === "steer"
        ? { mode, proc, options }
        : { mode, options };
  a.acquire = async () => {
    throw new Error("stop here");
  };

  const settled: Array<string> = [];
  a.settleRetention = async (id) => {
    settled.push(id);
  };

  await assert.rejects(a.turn(options).next(), /stop here|lost its turn state/);
  assert.deepEqual(
    settled,
    ["s1"],
    "an owed verbatim tail is settled before the CLI is written to",
  );
  const newTurn = mode === "prompt";
  assert.equal(a.compactedSinceRequest.has("s1"), false, mode);
  assert.equal(a.pendingCompactions.has("s1"), !newTurn, mode);
  assert.equal(a.owedCompactions.has("s1"), !newTurn, mode);
  assert.equal(a.pendingCompactions.get("s2"), "CLI summary", "another session's is kept");
  assert.equal(a.compactedSinceRequest.has("s2"), true);
}

// syncCompaction: once idle, dsh compacts its copy; nothing left to shadow drops the summary,
// `busy` waits for the next idle, any other failure drops it.
{
  type Compacted = { shadowedSeqs: Array<number>; shadowedTokenCount: number } | null;

  const calls: Array<string> = [];
  let answer: () => Promise<Compacted> = async () => ({ shadowedSeqs: [1], shadowedTokenCount: 9 });
  const agent = fakeAgent({ whenIdle: async () => {} });

  const compaction = {
    compactNow: async () => {
      calls.push("compactNow");

      return answer();
    },
  };

  const a = adapterWith({
    agents: { get: () => agent },
    services: { compaction },
  });

  const busy = Object.assign(new Error("busy"), { code: "busy" });

  /** Waits for the retry a `busy` answer starts in the background. The retry marks the session as
   *  syncing before its first await and holds it until its log line is written, so it is done
   *  once the mark is gone. A fixed sleep lost that race under the parallel suite: a retry still
   *  writing its log line made the next block's sync return at once (a slow `whenIdle` would miss
   *  the retry's own call instead). */
  const retried = async () => {
    for (let i = 0; i < 1000 && a.syncingCompactions.has("s1"); i++) {
      await sleep(5);
    }

    assert.equal(a.syncingCompactions.has("s1"), false, "the retry finished");
  };

  await a.syncCompaction("s1");
  assert.deepEqual(calls, [], "nothing pending, nothing to sync");

  a.pendingCompactions.set("s1", "S");
  answer = async () => {
    a.pendingCompactions.delete("s1"); // compactionFromCli takes it during compactNow

    return { shadowedSeqs: [1], shadowedTokenCount: 9 };
  };

  await a.syncCompaction("s1");
  assert.deepEqual(calls, ["compactNow"]);

  a.pendingCompactions.set("s1", "S");
  answer = async () => null;
  await a.syncCompaction("s1");
  assert.equal(a.pendingCompactions.has("s1"), false, "dsh had nothing to compact");

  a.pendingCompactions.set("s1", "S");
  let first = true;
  answer = async () => {
    if (first) {
      first = false;
      throw busy;
    }

    a.pendingCompactions.delete("s1");

    return { shadowedSeqs: [1], shadowedTokenCount: 9 };
  };

  calls.length = 0;
  await a.syncCompaction("s1");
  await retried();
  assert.deepEqual(calls, ["compactNow", "compactNow"], "busy retries after the next idle");

  // An agent that stays busy is retried once, not spun on; the summary waits for dsh's own trigger.
  a.pendingCompactions.set("s1", "S");
  answer = async () => {
    throw busy;
  };

  calls.length = 0;
  await a.syncCompaction("s1");
  await retried();
  assert.deepEqual(calls, ["compactNow", "compactNow"]);
  assert.equal(a.pendingCompactions.get("s1"), "S");

  answer = async () => {
    throw new Error("summary rejected");
  };

  await a.syncCompaction("s1");
  assert.equal(a.pendingCompactions.has("s1"), false, "a failure drops the summary");

  // A compaction refused mid-turn is run once idle, then forgotten whatever its outcome.
  a.owedCompactions.add("s1");
  answer = async () => ({ shadowedSeqs: [1], shadowedTokenCount: 9 });
  calls.length = 0;
  await a.syncCompaction("s1");
  assert.deepEqual(calls, ["compactNow"]);
  assert.equal(a.owedCompactions.has("s1"), false);

  a.owedCompactions.add("s1");
  answer = async () => {
    throw new Error("summary rejected");
  };

  await a.syncCompaction("s1");
  assert.equal(a.owedCompactions.has("s1"), false, "a failure drops what was owed");
}

// Nothing runs on an idle subagent or team member: dsh is settling it, and its parent waits on that.
{
  const calls: Array<string> = [];

  const a = adapterWith({
    agents: { get: () => fakeAgent({ whenIdle: async () => {} }) },
    sessions: sessionsWith({ origin: "subagent" }),
    services: {
      compaction: {
        compactNow: async () => {
          calls.push("compactNow");

          return null;
        },
      },
    },
  });

  a.pendingCompactions.set("s1", "S");
  a.owedCompactions.add("s1");
  await a.syncCompaction("s1");
  assert.deepEqual(calls, []);
  assert.equal(a.pendingCompactions.get("s1"), "S", "kept for its next turn's start");
}

// dsh's web and desktop profiles mount compaction inside the agent's preset and disable the root
// seam: syncCompaction asks the preset first, and still logs why when there is neither.
{
  const calls: Array<string> = [];
  const agent = fakeAgent({ whenIdle: async () => {} });

  const compaction = {
    compactNow: async () => {
      calls.push("preset compactNow");

      return { shadowedSeqs: [1], shadowedTokenCount: 9 };
    },
  };

  const a = adapterWith({
    agents: { get: () => agent },
    services: {
      agentPresets: {
        serviceFor: () => compaction,
        list: notFaked("agentPresets.list"),
        presetForSession: notFaked("agentPresets.presetForSession"),
      },
    },
  });

  a.owedCompactions.add("s1");
  await a.syncCompaction("s1");
  assert.deepEqual(calls, ["preset compactNow"], "the preset's compaction runs the owed one");

  const none = adapterWith({ agents: { get: () => agent } });
  none.owedCompactions.add("s2");
  await none.syncCompaction("s2");
  const log = await readFile(join(stateDir, "resume.log"), "utf8");
  assert.match(log, /compaction s2: sync skipped, no compaction service/);
}

// A typed /compact on its way to the CLI: dsh's check before that turn's step is refused, so the
// CLI compacts once, and the turn's start clears the mark.
{
  const a = adapterWith();
  a.compactQueued.add("s1");
  await assert.rejects(a.compactionFromCli("s1"), /\/compact you typed/);
}

// A turn the CLI started on its own (output queued, no dsh turn reading): /compact is not written
// behind it.
{
  const a = adapterWith();
  let wrote = 0;

  // compactOnCli reads alive, busy, the queue and spec before it writes.
  const proc = fakeClaudeProcess({
    busy: false,
    hasTurnOutput: () => true,
    spec: { cwd: "/tmp", sessionId: "c1" },
    write: () => {
      wrote++;

      return true;
    },
  });

  a.revive = async () => proc;
  assert.deepEqual(await a.compactOnCli("s1"), {
    why: "Claude Code holds output of a turn it started itself, unread",
  });

  assert.equal(wrote, 0, "nothing written behind the CLI's own turn");
}

// The newest rows kept verbatim: `/compact` is told what to leave out of the summary, the
// compaction's kept rows are widened in the transcript once the CLI has exited, and the next turn
// starts it again with `--resume`.
const row = (
  uuid: string,
  parentUuid: string | null,
  type: string,
  extra: { [key: string]: JsonValue },
) => JSON.stringify({ parentUuid, isSidechain: false, uuid, type, ...extra });

const said = (role: string, text: string, id = "") => ({
  message: { role, id, content: [{ type: "text", text: `${text} ${"words ".repeat(40)}` }] },
});

const conversation = [
  row("u1", null, "user", said("user", "first question")),
  row("a1", "u1", "assistant", said("assistant", "first answer", "m1")),
  row("u2", "a1", "user", said("user", "second question")),
  row("a2", "u2", "assistant", said("assistant", "second answer", "m2")),
  row("u3", "a2", "user", said("user", "third question")),
  row("a3", "u3", "assistant", said("assistant", "third answer", "m3")),
].join("\n");

const compaction = [
  row("b1", null, "system", {
    subtype: "compact_boundary",
    logicalParentUuid: "a3",
    compactMetadata: {
      trigger: "manual",
      preTokens: 1234,
      preservedMessages: { anchorUuid: "s1", uuids: ["a3"], allUuids: ["a3"] },
    },
  }),
  row("s1", "b1", "user", {
    isCompactSummary: true,
    message: { role: "user", content: "summary" },
  }),
].join("\n");

const keptRows = async (path: string) => {
  const text = await readFile(path, "utf8");
  const line = text.split("\n").find((l) => l.includes('"compact_boundary"')) ?? "{}";

  const meta = objectOf(parseJson(line)).compactMetadata;
  const kept = meta === undefined ? undefined : objectOf(meta).preservedMessages;

  return kept === undefined ? undefined : objectOf(kept).uuids;
};

/** An adapter whose session runs haiku, with dsh's retention and a transcript at `/work`. */
const retaining = async (retainTokens: number, config: Parameters<typeof Config>[0] = {}) => {
  const a = adapterWith(
    {
      sessions: sessionsWith({}, [], { provider: "claude-code", model: "claude-haiku-4-5" }),
      services: {
        compaction: { config: { retainTokens }, compactNow: notFaked("compaction.compactNow") },
      },
    },
    config,
  );

  a.claudeHome = tempDir("omc-retain-home-");
  const path = join(a.claudeHome, "projects", projectDirName("/work"), "claude-1.jsonl");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${conversation}\n`);
  a.compactSummary = async () => "fresh summary";
  a.restartBlocked = async () => undefined;

  return { a, path };
};

/** A CLI that compacts into the transcript at `path` and can be ended. */
const compactingCli = (path: string, rows = compaction) => {
  let killed = false;

  const cli = cliAnswering([boundary], {
    child: { ...fakeSubprocessHandle(), done: Promise.resolve({ exitCode: 0, signal: null }) },
  });

  cli.proc.kill = () => {
    killed = true;
    cli.proc.exitCode = 0;
  };

  const write = cli.proc.write.bind(cli.proc);
  cli.proc.write = (line: string) => {
    if (line.includes("/compact")) {
      void appendFile(path, `${rows}\n`);
    }

    return write(line);
  };

  return { ...cli, killed: () => killed };
};

{
  const { a, path } = await retaining(150);
  const { proc, written, killed } = compactingCli(path);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.match(
    written[0]!,
    /\/compact Open the summary [^"]*? The newest part of this conversation, from the user message that begins \\"third question/,
  );
  assert.equal(killed(), true, "the CLI ends, so the next turn loads the kept rows");
  assert.equal(a.processFor("s1"), undefined);
  assert.deepEqual(await keptRows(path), ["u3", "a3"]);
  assert.match(await resumeLog(), /compaction s1: verbatim tail kept the newest 2 rows/);
}

// The closest cut lies under the amount, by more than a tenth of it: the tail is in place, and there is
// nothing to tell.
for (const [budget, rows] of [
  [170, ["u3", "a3"]],
  [90, ["a3"]],
] as const) {
  const { a, path } = await retaining(budget);
  const { proc } = compactingCli(path);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  await a.compactionFromCli("s1");
  assert.deepEqual(await keptRows(path), rows);
  assert.equal(a.tailNotes.has("s1"), false, `${budget} tokens`);
}

// In a subagent's turn the process is busy by design: the tail is put back at once all the same, and
// what dsh sends until the turn has its new process waits in dsh's inbox.
{
  const { a, path } = await retaining(1_000_000, { compactTailShort: 150 });
  const { proc, killed } = compactingCli(path);
  proc.busy = true;
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.requestedCompactions.set("s1", { keep: "", tail: "short" });
  assert.deepEqual(await a.compactOnCli("s1", undefined, true), { summary: "fresh summary" });
  a.clearIdle("s1"); // the turn's own, left running for it
  assert.equal(killed(), true);
  assert.equal(proc.compacting, true);
  assert.equal(a.owedRetention.has("s1"), false);
  assert.deepEqual(await keptRows(path), ["u3", "a3"]);
}

// A line the CLI still holds would go down with it, so the tail stays owed.
{
  const { a, path } = await retaining(150);
  const { proc, killed } = compactingCli(path);
  proc.busy = true;
  proc.steerPending = true;
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  await a.compactOnCli("s1", undefined, true);
  a.clearIdle("s1"); // the turn's own, left running for it
  assert.equal(killed(), false);
  assert.equal(a.owedRetention.has("s1"), true);
}

// A budget smaller than the newest round: that round stays whole, which the CLI sees to itself, so
// it keeps its process.
{
  const { a, path } = await retaining(10);
  const { proc, written, killed } = compactingCli(path);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.match(written[0]!, /from your reply that begins \\"third answer/);
  assert.equal(killed(), false);
  assert.deepEqual(await keptRows(path), ["a3"]);
}

// A tool result larger than the cap: its shortened copy goes into the transcript under the same id,
// just before the compaction, and the whole one can be read back.
{
  const { a, path } = await retaining(100, { compactTailCap: 0.01 }); // 2,000 tokens of haiku's 200k
  const log = Array.from({ length: 1000 }, (_, i) => `log line ${i}`).join("\n");
  const call = { type: "tool_use", id: "t1", name: "Read", input: {} };
  const result = { type: "tool_result", tool_use_id: "t1", content: log };
  await appendFile(
    path,
    `${[
      row("a4", "a3", "assistant", { message: { role: "assistant", id: "m4", content: [call] } }),
      row("r4", "a4", "user", { message: { role: "user", content: [result] } }),
    ].join("\n")}\n`,
  );
  const { proc, killed } = compactingCli(path, compaction.replaceAll('"a3"', '"r4"'));
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.equal(killed(), true);
  assert.deepEqual(await keptRows(path), ["a4", "r4"]);
  const rows = (await readFile(path, "utf8")).trim().split("\n");
  const ids = rows.map((l) => objectOf(parseJson(l)).uuid);
  assert.deepEqual(ids.slice(-5), ["a4", "r4", "r4", "b1", "s1"]);
  assert.ok(rows.at(-4)?.includes("log line 500") && !rows.at(-3)?.includes("log line 500"));
  assert.match(await resumeLog(), /kept the newest 2 rows \(about \d+ tokens, 1 trimmed\)/);
  assert.equal(a.tailNotes.has("s1"), false, "the cut itself says where the rest is");
  proc.spec = { ...proc.spec, cwd: "/work", sessionId: "claude-1" };
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  assert.match(
    await a.recallCompacted("s1", { query: "log line 500" }),
    /log line 499\nlog line 500\n/,
  );
}

// A background task would end with the CLI: owed, then kept at a later turn's start once idle.
{
  const { a, path } = await retaining(300);
  const { proc, killed } = compactingCli(path);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  let working = true;
  a.liveTasksFor = () =>
    working
      ? [
          {
            id: "t",
            description: "",
            backgrounded: true,
            status: "running",
            at: 0,
            endedAt: undefined,
          },
        ]
      : [];
  await a.compactionFromCli("s1");
  assert.equal(killed(), false, "the background task keeps running");
  assert.deepEqual(await keptRows(path), ["a3"]);
  assert.equal(a.owedRetention.has("s1"), true);
  assert.match(a.tailNotes.get("s1") ?? "", /did not \(a background task is running/);
  working = false;
  await a.settleRetention("s1");
  assert.equal(a.tailNotes.has("s1"), false, "put back before it was heard: nothing to tell");
  assert.equal(killed(), true);
  assert.equal(a.owedRetention.has("s1"), false);
  assert.deepEqual(await keptRows(path), ["u2", "a2", "u3", "a3"], "all but the first exchange");
}

// A CLI that might not start again is not ended: the session goes on without the tail and is told,
// and what was meant to be kept can be read back.
{
  const { a, path } = await retaining(1_000_000);
  const { proc, killed } = compactingCli(path);
  proc.spec = { ...proc.spec, cwd: "/work", sessionId: "claude-1" };
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.restartBlocked = async () => "there is too little free memory to start Claude Code again";
  assert.equal(await a.compactionFromCli("s1"), "fresh summary", "the compaction itself stands");
  assert.equal(killed(), false);
  assert.equal(a.processFor("s1"), proc);
  assert.deepEqual(await keptRows(path), ["a3"], "nothing is rewritten under a live CLI");
  assert.equal(a.owedRetention.has("s1"), false, "not tried again");
  const page = await a.recallCompacted("s1", { query: "second" });
  assert.match(page, /5 messages .*; 2 from number 1 on contain "second"/);
  assert.match(page, /second question[^]*second answer/);
}

// What could keep it from starting: no `claude` that answers, a login gone since, no free memory.
{
  const { a } = await retaining(150);
  Reflect.deleteProperty(a, "restartBlocked");
  const cli = join(tempDir("omc-status-"), "claude");

  const answer = async (loggedIn: boolean) => {
    // The answer is cached per config dir.
    a.claudeHome = tempDir("omc-status-home-");
    await writeFile(cli, `#!/bin/sh\necho '{"loggedIn":${loggedIn}}'\n`, { mode: 0o755 });
    a.config.command = cli;
  };

  await answer(true);
  assert.equal(await a.restartBlocked("s1", "/work", false), undefined);
  assert.match((await a.restartBlocked("s1", "/work", true)) ?? "", /dsh restarted/);
  a.memoryGate.hasRoom = async () => false;
  assert.match((await a.restartBlocked("s1", "/work", false)) ?? "", /too little free memory/);
  Reflect.deleteProperty(a.memoryGate, "hasRoom");
  await answer(false);
  assert.match((await a.restartBlocked("s1", "/work", false)) ?? "", /logged out/);
  a.setLoggedIn(false);
  assert.equal(await a.restartBlocked("s1", "/work", false), undefined, "never seen logged in");
  a.claudeHome = tempDir("omc-status-home-");
  a.config.command = `${cli}-missing`;
  assert.match((await a.restartBlocked("s1", "/work", false)) ?? "", /would not start again/);
}

// The terminal mirror reads the transcript by offset: nothing is rewritten under it.
{
  const { a, path } = await retaining(1_000_000);
  a.terminalSync = true;
  a.owedRetention.set("s1", { cwd: "/work", claudeId: "claude-1" });
  await appendFile(path, `${compaction}\n`);
  await a.settleRetention("s1");
  assert.deepEqual(await keptRows(path), ["a3"]);
  assert.equal(a.owedRetention.has("s1"), false);
}

// dsh's settings decide the budget: a model policy for the session's route, over its window.
{
  const a = adapterWith({
    sessions: sessionsWith({}, [], { provider: "claude-code", model: "claude-haiku-4-5" }),
    services: {
      compaction: {
        config: {
          retainRatio: 0.16,
          modelPolicies: [{ provider: "claude-code", model: "claude-haiku-4-5", retainRatio: 0.1 }],
        },
        compactNow: notFaked("compaction.compactNow"),
      },
    },
  });

  assert.equal(await a.retentionBudget("s1"), 20_000, "10% of haiku's 200k window");
  assert.equal(await adapterWith().retentionBudget("s1"), 0, "no route on record: nothing kept");
}

/** A `compact` call with the default tail. */
const ask = (keep: string): CompactRequest => ({ keep, tail: "normal" });

// The `compact` tool: the model asks, the compaction runs once the agent is idle, on any route,
// and what it asked to keep is injected after the summary for its next turn.
{
  type Compacted = { shadowedSeqs: Array<number>; shadowedTokenCount: number } | null;

  let answer: () => Promise<Compacted> = async () => ({ shadowedSeqs: [1], shadowedTokenCount: 9 });
  const calls: Array<string> = [];
  const injected: Array<string> = [];

  const agent = fakeAgent({
    id: asSessionId("s1"),
    whenIdle: async () => {},
    inject: (m) => {
      const part = m.content[0];
      injected.push(part?.type === "text" ? part.text : "");
    },
  });

  let used = 490_000;

  const fillCtx = (header: Partial<SessionHeader> = {}): PluginContextOverrides => ({
    agents: { get: () => agent },
    sessions: sessionsWith(header, [], { provider: "deepseek", model: "deepseek-v4" }),
    llm: {
      resolveModelInfo: async () => ({
        provider: "deepseek",
        id: "deepseek-v4",
        name: "deepseek-v4",
        context: { contextWindow: 1_000_000 },
      }),
    },
    services: {
      compaction: {
        config: { thresholdRatio: 0.6 },
        compactNow: async () => {
          calls.push("compactNow");

          return await answer();
        },
      },
      tokenMeter: { measure: () => ({ totalTokens: used }) },
    },
  });

  const a = adapterWith(fillCtx());
  const asAgent = agent;

  const settled = async () => {
    for (let i = 0; i < 1000 && a.syncingCompactions.has("s1"); i++) {
      await sleep(5);
    }
  };

  const reply = await a.requestCompaction(asAgent, ask("next: run the tests\n- keep the tail"));
  assert.match(reply, /runs once this turn ends/);
  assert.match(
    reply,
    /490k of 1M tokens \(49%\); automatic compaction at 60%/,
    "fill on a dsh route",
  );
  await settled();
  assert.deepEqual(calls, ["compactNow"]);
  assert.equal(a.requestedCompactions.has("s1"), false, "done once it ran");
  assert.equal(injected.length, 1);
  assert.ok(injected[0]!.includes("\n\nnext: run the tests\n- keep the tail\n\n"), "word for word");

  // Nothing to condense: nothing changed, so nothing is put back. A failure says why.
  injected.length = 0;
  answer = async () => null;
  await a.requestCompaction(asAgent, ask("x"));
  await settled();
  assert.deepEqual(injected, []);
  answer = async () => {
    throw new Error("summary rejected");
  };

  await a.requestCompaction(asAgent, ask("x"));
  await settled();
  assert.match(injected[0] ?? "", /did not run \(summary rejected\)/);

  // New work keeps beating it to the agent: the request stays and runs at the next idle.
  const busy = Object.assign(new Error("busy"), { code: "busy" });
  answer = async () => {
    throw busy;
  };

  calls.length = 0;
  injected.length = 0;
  await a.requestCompaction(asAgent, ask("later"));
  await settled();
  await settled();
  assert.deepEqual(calls, ["compactNow", "compactNow"]);
  assert.equal(a.requestedCompactions.get("s1")?.keep, "later", "kept across the busy answers");
  answer = async () => ({ shadowedSeqs: [1], shadowedTokenCount: 9 });
  await a.onAgentIdle(asAgent);
  await settled();
  assert.equal(a.requestedCompactions.has("s1"), false);
  assert.match(injected[0] ?? "", /\n\nlater\n\n/);

  // The fill lines: each level once, when a turn end finds the context past it and the last one
  // found it below; again only after the context fell back under it.
  injected.length = 0;
  used = 470_000;
  await a.onAgentIdle(asAgent);
  assert.deepEqual(injected, [], "under the first level");
  used = 490_000;
  await a.onAgentIdle(asAgent);
  await a.onAgentIdle(asAgent);
  assert.equal(injected.length, 1, "said once");
  assert.match(
    injected[0]!,
    /^\[Oh My Claude\] Context in use: 490k .*roughly 5 more turns like the last one\. Keep working/,
  );
  used = 545_000;
  await a.onAgentIdle(asAgent);
  assert.equal(injected.length, 2, "the second level");
  assert.match(injected[1]!, /545k .*before this turn ends\.$/);
  assert.deepEqual(a.noticed.get("s1"), { level: 2, turns: 0 });
  await a.onAgentIdle(asAgent);
  assert.equal(injected.length, 2);
  assert.deepEqual(a.noticed.get("s1"), { level: 2, turns: 1 }, "turns counted for the record");
  used = 100_000;
  await a.onAgentIdle(asAgent);
  used = 500_000;
  await a.onAgentIdle(asAgent);
  assert.equal(injected.length, 3, "re-armed after a compaction");

  // Kept in memory only: after a restart the first turn end past a level hears it once more.
  const restarted = adapterWith(fillCtx());
  injected.length = 0;
  await restarted.onAgentIdle(asAgent);
  await restarted.onAgentIdle(asAgent);
  assert.equal(injected.length, 1);

  const quiet = adapterWith(fillCtx(), { compactNotices: [] });
  injected.length = 0;
  await quiet.onAgentIdle(asAgent);
  assert.deepEqual(injected, [], "off");

  // A subagent cannot pick the moment: its text is stored, not scheduled, and its turn ending
  // drops it.
  const child = adapterWith(fillCtx({ origin: "subagent" }));
  assert.match(await child.requestCompaction(asAgent, ask("x")), /^Stored\./);
  assert.equal(child.requestedCompactions.get("s1")?.keep, "x");
  assert.equal(child.syncingCompactions.size, 0, "nothing runs");
  assert.match(await child.requestCompaction(asAgent, ask("")), /^Nothing stored/);
  assert.equal(child.requestedCompactions.size, 0);
  await child.requestCompaction(asAgent, ask("y"));
  await child.onAgentIdle(asAgent);
  assert.equal(child.requestedCompactions.size, 0, "its turn ended: nothing left to carry it");

  // A worker dsh resumes after a restart: the adapter holds nothing of it (no live agent, no child
  // on record), only the session's header, and that settles the `compact` tool (its text is stored,
  // nothing is scheduled) and dsh's own compaction request (refused, owed nothing, and told so).
  const resumed = adapterWith({
    agents: { get: () => agent },
    sessions: sessionsWith({ origin: "subagent" }),
    services: { compaction: { config: { thresholdRatio: 0.6 }, compactNow: async () => null } },
  });

  const midTurn = cliAnswering([boundary], { busy: true });
  resumed.processes.set(registryKey(resumed.providerId, "s1"), midTurn.proc);
  assert.equal(resumed.childKinds.size, 0);
  assert.equal(resumed.isSubagentSession("s1"), true);
  assert.match(await resumed.requestCompaction(asAgent, ask("next: run the tests")), /^Stored\./);
  assert.equal(resumed.requestedCompactions.get("s1")?.keep, "next: run the tests");
  assert.equal(resumed.syncingCompactions.size, 0, "nothing is scheduled for it");
  await assert.rejects(resumed.compactionFromCli("s1"), /Carry on with the turn/);
  assert.equal(resumed.owedCompactions.has("s1"), false);
  assert.deepEqual(midTurn.written, [], "its CLI is left alone");
  assert.match(
    (await logLine(/compaction s1: keep stored by a subagent/)) ?? "",
    /, 19 chars to keep$/,
  );
}

// On a Claude route the kept text also reaches Claude Code's `/compact` instructions.
{
  const a = adapterWith();
  const { proc, written } = cliAnswering([boundary]);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  a.compactSummary = async () => "fresh summary";
  a.requestedCompactions.set("s1", { keep: "the next step\nis the tests", tail: "normal" });
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.match(
    written[0]!,
    /"\/compact Open the summary .*The assistant wrote what must survive.*The text: the next step is the tests"/,
  );
}

// A compaction the model asks for keeps its own tail: the level's amount, at most a share of the
// window. Haiku's 200k window caps every level at 70k by default; the levels and the cap are
// settings. Off this plugin's routes dsh's own compaction keeps its own share.
{
  const haiku = (config: Parameters<typeof Config>[0] = {}) =>
    adapterWith(
      { sessions: sessionsWith({}, [], { provider: "claude-code", model: "claude-haiku-4-5" }) },
      config,
    );

  assert.equal(await haiku().tailBudget("s1", "short"), 30_000);
  assert.equal(await haiku().tailBudget("s1", "normal"), 70_000);
  assert.equal(await haiku().tailBudget("s1", "full"), 70_000, "35% of 200k");
  assert.equal(await haiku({ compactTailCap: 0.5 }).tailBudget("s1", "full"), 100_000);
  assert.equal(await haiku({ compactTailShort: 5000 }).tailBudget("s1", "short"), 5000);

  const other = adapterWith({
    sessions: sessionsWith({}, [], { provider: "deepseek", model: "v4" }),
  });

  assert.equal(await other.tailBudget("s1", "normal"), undefined);
}

// The text the model stored sits beside the transcript for Claude Code's hooks. The plugin's own
// `/compact` carries it in its argument and puts it back itself, so the file goes first; the tail
// is the level the model asked for, and the compaction's record is written once the next model
// call reports the context it left.
{
  const { a, path } = await retaining(1_000_000, { compactTailShort: 150 });
  const { proc, written } = compactingCli(path);
  a.processes.set(registryKey(a.providerId, "s1"), proc);
  const keepFile = keepFileOf(path);
  const filed = await a.storeKeep("s1", "the next step");
  assert.equal(filed, true);
  assert.equal((await readFile(keepFile, "utf8")).trim(), "the next step");
  a.requestedCompactions.set("s1", { keep: "the next step", tail: "short", asked: 480_000, filed });
  a.noticed.set("s1", { level: 1, turns: 2 });
  assert.equal(await a.compactionFromCli("s1"), "fresh summary");
  assert.equal(existsSync(keepFile), false, "removed before /compact");
  assert.match(written[0]!, /The text: the next step"/);
  assert.deepEqual(await keptRows(path), ["u3", "a3"], "the short tail, not dsh's whole retention");

  assert.equal(a.compactRecords.get("s1")?.trigger, "model");
  a.noteContext("s1", 64_000);
  assert.equal(a.compactRecords.has("s1"), false);
  const line = await logLine(/compaction s1: record .*"after":64000/);
  const record = objectOf(parseJson(line?.slice(line.indexOf("{")) ?? "{}"));
  assert.equal(record.trigger, "model");
  assert.equal(record.asked, 480_000);
  assert.equal(record.pre, 1234);
  assert.equal(record.notice, 1);
  assert.equal(record.turns, 2);
  assert.equal(record.tailLevel, "short");
  assert.ok(Number(record.tail) > 0, "the tail kept");
  assert.ok(Number(record.keep) > 0 && Number(record.summary) > 0);
  assert.equal(record.after, 64_000);
  assert.equal(typeof record.ms, "number");
  assert.equal(a.noticed.has("s1"), false, "a compaction ends the notice");
}

// A compaction the CLI made inside the turn: its hooks put the stored text back, so the
// top-level session's own put-back adds nothing, while the requested compaction is still settled;
// a subagent's text is spent. Each is recorded, and the next model call writes the record.
{
  const injected: Array<string> = [];

  const agent = fakeAgent({
    id: asSessionId("s1"),
    inject: (m) => {
      const part = m.content[0];
      injected.push(part?.type === "text" ? part.text : "");
    },
  });

  const top = adapterWith({ agents: { get: () => agent } });
  top.requestedCompactions.set("s1", { keep: "k", tail: "normal", filed: true });
  top.compactedInTurn("s1", { trigger: "auto", pre_tokens: 600_000, duration_ms: 40_000 }, "S");
  assert.equal(top.requestedCompactions.get("s1")?.putBack, true);
  top.settleRequested(agent, { kind: "compacted" });
  assert.deepEqual(injected, [], "not put back twice");
  assert.equal(top.compactRecords.get("s1")?.trigger, "backstop");
  assert.equal(top.compactRecords.get("s1")?.ms, 40_000);

  // Not filed (no Claude process to hold it): the plugin's own put-back still runs.
  top.requestedCompactions.set("s1", { keep: "k2", tail: "normal" });
  top.compactedInTurn("s1", { trigger: "auto" }, "S");
  top.settleRequested(agent, { kind: "compacted" });
  assert.match(injected[0] ?? "", /\n\nk2\n\n/);

  const child = adapterWith({ sessions: sessionsWith({ origin: "subagent" }) });
  child.requestedCompactions.set("s1", { keep: "k", tail: "normal", filed: true });
  child.compactingSince.set("s1", Date.now() - 5000);
  child.compactedInTurn("s1", { trigger: "auto", pre_tokens: 590_000 }, "S");
  assert.equal(child.requestedCompactions.has("s1"), false, "spent");
  assert.equal(child.compactRecords.get("s1")?.trigger, "worker-auto");
  assert.ok((child.compactRecords.get("s1")?.ms ?? 0) >= 5000, "timed from its compacting frame");
  child.compactedInTurn("s1", { trigger: "manual" }, "S");
  assert.ok(await logLine(/record \{"trigger":"worker-auto".*"after":null\}/), "replaced");
  assert.equal(child.compactRecords.get("s1")?.trigger, "typed");
}

// A subagent hears the first notice level in the middle of its task, once per crossing, unless it
// already stored its text.
{
  const injected: Array<string> = [];

  const agent = fakeAgent({
    id: asSessionId("s1"),
    inject: (m) => {
      const part = m.content[0];
      injected.push(part?.type === "text" ? part.text : "");
    },
  });

  const a = adapterWith({
    agents: { get: () => agent },
    sessions: sessionsWith({ origin: "subagent" }, [], { provider: "deepseek", model: "v4" }),
    llm: {
      resolveModelInfo: async () => ({
        provider: "deepseek",
        id: "v4",
        name: "v4",
        context: { contextWindow: 1_000_000 },
      }),
    },
    services: {
      compaction: { config: { thresholdRatio: 0.6 }, compactNow: notFaked("compactNow") },
    },
  });

  await a.noticeWorker("s1", 400_000);
  await a.noticeWorker("s1", 470_000);
  assert.deepEqual(injected, []);
  await a.noticeWorker("s1", 485_000);
  await a.noticeWorker("s1", 500_000);
  assert.equal(injected.length, 1);
  assert.match(injected[0]!, /485k of 1M .*Call compact with keep now/);
  await a.noticeWorker("s1", 30_000);
  a.requestedCompactions.set("s1", { keep: "k", tail: "normal", filed: true });
  await a.noticeWorker("s1", 490_000);
  assert.equal(injected.length, 1, "it stored its text already");
  a.requestedCompactions.clear();
  await a.noticeWorker("s1", 30_000);
  await a.noticeWorker("s1", 490_000);
  assert.equal(injected.length, 2, "re-armed after its compaction");
}

// A turn that ended with a steer still on the CLI's stdin: the CLI runs the steer next, so the owed
// sync's /compact is not written behind it either (#411).
{
  const a = adapterWith();
  let wrote = 0;

  const proc = fakeClaudeProcess({
    busy: false,
    steerPending: true,
    hasTurnOutput: () => false,
    spec: { cwd: "/tmp", sessionId: "c1" },
    write: () => {
      wrote++;

      return true;
    },
  });

  a.revive = async () => proc;
  assert.deepEqual(await a.compactOnCli("s1"), {
    why: "Claude Code is mid-turn",
  });
  assert.equal(wrote, 0, "nothing written behind the steer the CLI is about to run");
}

// A terminal's turn, or a dsh turn, can reach the process while it is revived and while the
// transcript is looked up. `/compact` is not written then, and the process is left to its turn.
{
  const claudeHome = join(stateDir, "home");
  const project = join(claudeHome, "projects", projectDirName("/work"));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "claude-1.jsonl"), "");

  const arrivals: Array<(proc: ClaudeProcess) => void> = [
    (proc) => {
      proc.staleContext = true;
    },
    (proc) => {
      proc.steerPending = true;
    },
    (proc) => {
      proc.claimed = true;
      proc.claimedAt = Date.now();
    },
  ];

  for (const [i, arrive] of arrivals.entries()) {
    for (const when of ["revive", "lookup"]) {
      const a = adapterWith();
      a.claudeHome = claudeHome;
      a.compactSummary = async () => "unused";
      const { proc, written, killed } = cliAnswering([boundary], { resuming: false });

      a.revive = async () => {
        if (when === "revive") {
          arrive(proc);
        }

        return proc;
      };

      const running = a.compactOnCli("s1");

      if (when === "lookup") {
        // Two turns of the microtask queue settle `revive`; the lookup reads files, so it is
        // still waiting.
        await Promise.resolve();
        await Promise.resolve();
        arrive(proc);
      }

      assert.ok("why" in (await running), `${when} ${i}`);
      assert.deepEqual(written, [], `${when} ${i}`);
      assert.equal(killed(), false, `${when} ${i}`);
    }
  }
}

console.log("cli-compaction ok");

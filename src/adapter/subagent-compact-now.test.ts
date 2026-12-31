// A subagent's own `compact` call compacts at its next step (`subagentCompactNow`): dsh answers the
// call, the CLI is interrupted, its answer makes the turn loop run `/compact` with the kept text,
// and a prompt carries the same turn on from the summary. The loop reads one step to the end.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MessageId } from "@deepseek-ai/dsh-llm";
import { asSessionId, asToolCallId } from "../dsh.js";
import type { SessionEvent } from "../dsh.js";
import { ClaudeProcess } from "../process.js";
import type { ClaudeEvent } from "../process.js";
import {
  fakeAgent,
  fakeClaudeProcess,
  fakePluginContext,
  fakeSession,
  fakeSpec,
  userTurn,
} from "../test-context.js";
import { registryKey } from "../adapter.js";
import { ClaudeCodeAdapter } from "./class.js";
import { buildInput } from "./cli.js";
import { Config } from "./config.js";

const dir = await mkdtemp(join(tmpdir(), "omc-rollover-"));

const say = (text: string): ClaudeEvent => ({
  type: "assistant",
  message: { id: `m-${text}`, role: "assistant", content: [{ type: "text", text }] },
});

const ok: ClaudeEvent = { type: "result", subtype: "success", is_error: false, duration_ms: 1 };

const stopped: ClaudeEvent = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  duration_ms: 1,
};

const requesting: ClaudeEvent = { type: "system", subtype: "status", status: "requesting" };

/** A CLI with the queue of the real one (2.1.355): a line sent mid-turn waits, the next tool result
 *  takes every waiting line in, and an interrupt before that refuses the result and runs each
 *  waiting line as its own turn. */
const scriptedCli = (a: ClaudeCodeAdapter, proc: ClaudeProcess) => {
  const queued: Array<string> = [];
  const log: Array<string> = [];
  let stop: (() => void) | undefined;

  const callTool = (id: string) => {
    proc.inject({
      type: "assistant",
      message: {
        id: `m-${id}`,
        role: "assistant",
        content: [{ type: "tool_use", id, name: "mcp__dsh__bash", input: {} }],
      },
    });

    return a.relay("sub", "bash", {}, new AbortController().signal, id);
  };

  const run = async (text: string) => {
    if (text.startsWith("/compact")) {
      log.push("compact");
      proc.inject({ type: "system", subtype: "compact_boundary", compact_metadata: {} });
      proc.inject(ok);

      return;
    }

    if (/compacted at your request/.test(text)) {
      log.push("prompt: carry on");
      proc.inject(say("carrying on"));
      proc.inject(ok);

      return;
    }

    log.push(`prompt: ${text}`);
    const result = await callTool(`toolu_${log.length}`);
    await sleep(5);

    if (!stop) {
      return;
    }

    log.push(`result: ${result?.text}`, ...queued.splice(0).map((line) => `took: ${line}`));
    proc.inject(requesting);
    await sleep(50);

    if (stop !== undefined) {
      proc.inject(say("done"));
      proc.inject(ok);
    }
  };

  const next = async () => {
    while (queued.length > 0) {
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });

      await Promise.race([run(queued.shift()!), stopped]);
      stop = undefined;
    }
  };

  proc.write = (line: string) => {
    const sent = JSON.parse(line);

    if (sent.request?.subtype === "interrupt") {
      const end = stop;
      stop = undefined;
      proc.inject(stopped);
      end?.();
    } else if (sent.type === "user") {
      queued.push(sent.message.content[0].text);

      if (!stop) {
        void next();
      }
    }

    return true;
  };

  proc.nextEvent = (timeoutMs) => ClaudeProcess.prototype.nextEvent.call(proc, timeoutMs);

  return { queued, log };
};

try {
  const make = (config: Partial<Parameters<typeof Config>[0]>) => {
    const a = new ClaudeCodeAdapter(
      fakePluginContext({
        on() {},
        sessions: {
          get: () =>
            fakeSession({
              header: { origin: "subagent" },
              snapshotEvents: (): Array<SessionEvent> => [
                { type: "turn/start", seq: 0, time: 0, data: { turn: 1 } },
                { type: "step/start", seq: 1, time: 0, data: { step: 1 } },
              ],
              append: (type) => ({ type, seq: 1, time: 0, data: {} }),
            }),
        },
        agents: { get: () => undefined },
      }),
      Config({ resume: true, ...config }),
    );

    a.stateDir = dir;
    const queue: Array<ClaudeEvent> = [];
    const written: Array<string> = [];

    const proc = fakeClaudeProcess({
      busy: false,
      alive: true,
      exitCode: 0,
      staleResults: 0,
      countStaleResults: () => 0,
      spec: { model: "m", sessionId: "c1" },
      resuming: true,
      costSoFar: 0,
      apiMsSoFar: 0,
      promptSentAt: 0,
      write: (line: string) => {
        written.push(line);

        return true;
      },
      nextEvent: async () => queue.shift() ?? null,
      kill: () => {},
    });

    const prep = {
      input: buildInput("go", []),
      spec: fakeSpec({ model: "m" }),
      cwd: "/tmp",
      args: [],
    };

    a.acquire = async () => ({ prep, proc });

    a.reconnectIfStale = async () => {};

    a.watchTranscript = async () => {};

    a.pumpMirror = async () => {};

    a.compactSummary = async () => undefined;

    a.isSubagentSession = () => true;

    return { a, queue, written, proc };
  };

  const drain = async (a: ClaudeCodeAdapter) => {
    const out: Array<string> = [];

    for await (const chunk of a.stream(userTurn("sub"))) {
      out.push(chunk.type === "text-delta" ? chunk.text : chunk.type);
    }

    return out;
  };

  {
    // The interrupted turn's answer opens the compaction; the prompt after it carries the task on
    // and the step goes on to the continued turn's end.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });
    const asked: Array<unknown> = [];

    a.requestedCompactions.set("sub", { keep: "next: run the tests", tail: "normal" });
    proc.rollover = "interrupted";

    a.compactOnCli = async (id, _signal, inTurn) => {
      asked.push([id, inTurn, a.requestedCompactions.get("sub")?.keep]);
      queue.push(say("carrying on"), ok);

      return { summary: "SUMMARY" };
    };

    queue.push(say("before"), stopped);
    const out = await drain(a);

    assert.deepEqual(
      asked,
      [["sub", true, "next: run the tests"]],
      "/compact ran in the turn, with the request still in place",
    );
    assert.equal(proc.rollover, undefined);
    assert.equal(a.requestedCompactions.has("sub"), false, "the request is spent");
    assert.equal(a.pendingCompactions.get("sub"), "SUMMARY", "dsh's copy reuses the summary");
    assert.equal(out.filter((t) => t === "finish").length, 1, "one step, one finish");
    assert.ok(out.join("").includes("before"));
    assert.ok(out.join("").includes("carrying on"), "the continued turn streams in the same step");
    assert.equal(written.length, 2, "the task's prompt, then the carry-on prompt");
    assert.match(written[1]!, /compacted at your request/);
    assert.match(written[1]!, /next: run the tests/, "the kept text follows the summary");
  }

  /** The process a turn goes on with once the first one was ended for its verbatim tail. */
  const successor = (a: ClaudeCodeAdapter) => {
    const written: Array<string> = [];
    const queue: Array<ClaudeEvent> = [say("carrying on"), ok];

    const proc = fakeClaudeProcess({
      alive: true,
      exitCode: 0,
      spec: { model: "m", sessionId: "c1" },
      write: (line: string) => {
        written.push(line);

        return true;
      },
      nextEvent: async () => queue.shift() ?? null,
      kill: () => {},
    });

    a.revive = async () => proc;

    return { proc, written };
  };

  {
    // The tail needs a CLI started again on the transcript: the same step goes on in the new one.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });
    const next = successor(a);
    proc.costSoFar = 3;
    a.requestedCompactions.set("sub", { keep: "next: run the tests", tail: "normal" });
    proc.rollover = "interrupted";

    a.compactOnCli = async () => {
      Object.assign(proc, { alive: false, compacting: true });

      return { summary: "SUMMARY" };
    };

    queue.push(say("before"), stopped);
    const out = await drain(a);

    assert.equal(out.filter((t) => t === "finish").length, 1, "one step, one finish");
    assert.match(out.join(""), /before.*carrying on/s);
    assert.equal(written.length, 1, "nothing more to the ended process");
    assert.match(next.written[0]!, /compacted at your request[^]*next: run the tests/);
    assert.equal(next.proc.relayed, proc.relayed, "the turn's own marks move with it");
    assert.equal(proc.compacting, false);
    assert.equal(next.proc.busy, false, "released at the step's end");
  }

  {
    // Not started again: the turn ends as one that lost its Claude, not as a finished one.
    const { a, queue, proc } = make({ subagentCompactNow: true });
    let tries = 0;
    a.restartWaits = [1, 1];

    a.revive = async () => {
      tries++;

      return undefined;
    };

    a.requestedCompactions.set("sub", { keep: "", tail: "normal" });
    proc.rollover = "interrupted";

    a.compactOnCli = async () => {
      Object.assign(proc, { alive: false });

      return { summary: "SUMMARY" };
    };

    queue.push(say("half way"), stopped);
    const failures: Array<string> = [];
    const reasons: Array<string> = [];

    for await (const chunk of a.stream(userTurn("sub"))) {
      if (chunk.type === "finish") {
        reasons.push(chunk.reason.kind);
        failures.push(chunk.reason.kind === "error" ? chunk.reason.failure.message : "");
      }
    }

    assert.deepEqual(reasons, ["error"]);
    assert.equal(tries, 3);
    assert.match(failures[0]!, /did not start again after its context was compacted/);
  }

  {
    // Claude Code compacted by itself inside the turn: stopped at its next model request, given its
    // tail, and carried on, with no `/compact` of the plugin's on top.
    const { a, queue, proc } = make({ subagentCompactNow: true });
    const next = successor(a);
    const kept: Array<unknown> = [];
    const sent: Array<string> = [];

    a.compactOnCli = async () => {
      throw new Error("must not compact again");
    };

    a.retainTail = async (id, _where, _proc, inTurn) => {
      kept.push([id, inTurn, proc.compacting]);
      a.owedRetention.delete(id);
      Object.assign(proc, { alive: false });
    };

    proc.write = (line: string) => {
      sent.push(line);

      if (JSON.parse(line).request?.subtype === "interrupt") {
        queue.push(stopped);
      }

      return true;
    };

    a.lastTurnOptions.set("sub", { ...userTurn("sub"), sessionId: asSessionId("sub") });
    a.requestedCompactions.set("sub", { keep: "", tail: "normal" });

    const auto: ClaudeEvent = {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto" },
    };

    a.acquire = async () => ({
      prep: {
        input: buildInput("go", []),
        spec: fakeSpec({ model: "m" }),
        cwd: "/tmp",
        args: [],
        session: { id: "c1", resuming: true },
      },
      proc,
    });
    // A CLI that announces its request after the boundary all the same is not stopped twice.
    queue.push(say("before"), auto, requesting);
    const out = await drain(a);

    assert.deepEqual(kept, [["sub", true, true]]);
    assert.equal(a.requestedCompactions.has("sub"), false, "a request it came ahead of is spent");
    assert.equal(sent.length, 2, "the task's prompt and the interrupt");
    assert.match(next.written[0]!, /Your context was compacted, in the middle of your task/);
    assert.ok(out.join("").includes("carrying on"));
  }

  /** Runs one turn of a chat in which the CLI compacts, on its own or for a typed `/compact`. */
  const chatTurn = async (trigger: "auto" | "manual", running = false) => {
    const { a, queue, proc } = make({});
    const next = successor(a);
    const sent: Array<string> = [];
    const heard: Array<string> = [];
    a.isSubagentSession = () => false;
    a.retentionBudget = async () => 1000;
    a.lastTurnOptions.set("sub", { ...userTurn("sub"), sessionId: asSessionId("sub") });
    // The chat's own call, which waits for the turn's end.
    a.requestedCompactions.set("sub", { keep: "later", tail: "normal" });
    a.compactOnCli = async () => ({ why: "must not compact inside a chat's turn" });

    a.retainTail = async (id, where) => {
      if (proc.compacting) {
        a.owedRetention.delete(id);
        a.tailNotes.set(id, "SOME IS MISSING");
        Object.assign(proc, { alive: false });
      } else {
        a.owedRetention.set(id, where);
      }
    };

    if (running) {
      a.liveTasksFor = () => [
        {
          id: "t",
          description: "",
          backgrounded: true,
          status: "running",
          at: 0,
          endedAt: undefined,
        },
      ];

      a.readForRetention = async () => ({ box: {}, path: "", size: 0, text: lostTail });
      Object.assign(a.ctx, {
        agents: {
          get: () =>
            fakeAgent({
              inject: (m) => {
                heard.push(JSON.stringify(m));

                return true;
              },
            }),
        },
      });
    }

    proc.write = (line: string) => {
      sent.push(line);

      if (JSON.parse(line).request?.subtype === "interrupt") {
        queue.push(stopped);
      }

      return true;
    };

    a.acquire = async () => ({
      prep: {
        input: buildInput("go", []),
        spec: fakeSpec({ model: "m" }),
        cwd: "/tmp",
        args: [],
        session: { id: "c1", resuming: true },
      },
      proc,
    });
    queue.push(
      say("before"),
      { type: "system", subtype: "compact_boundary", compact_metadata: { trigger } },
      ...(running ? [requesting, requesting, say("without it")] : []),
      ...(trigger === "manual" || running ? [ok] : []),
    );
    const out = await drain(a);
    await sleep(5);

    return { a, out: out.join(""), sent, next, heard };
  };

  const lostTail = [
    {
      type: "user",
      uuid: "u1",
      parentUuid: null,
      message: { role: "user", content: "words ".repeat(400) },
    },
    { type: "system", subtype: "compact_boundary", uuid: "b1", logicalParentUuid: "u1" },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");

  {
    // A chat's turn goes on with its tail the same way, whatever the subagent setting; its own
    // `compact` call stays for the turn's end, and what is missing is told in the same prompt.
    const { a, out, sent, next } = await chatTurn("auto");
    assert.equal(sent.length, 2, "the prompt and the interrupt");
    assert.match(
      next.written[0]!,
      /Your context was compacted, in the middle of your task[^]*SOME IS MISSING/,
    );
    assert.match(out, /carrying on/);
    assert.equal(a.requestedCompactions.get("sub")?.keep, "later");
    assert.equal(a.tailNotes.has("sub"), false, "told once");
  }

  {
    // A typed `/compact` is the whole turn: left to end, its tail put back when the next one starts.
    const { a, sent } = await chatTurn("manual");
    assert.equal(sent.length, 1, "no interrupt");
    assert.equal(a.owedRetention.has("sub"), true);
  }

  {
    // A background task would end with the CLI: the turn goes on, and hears once what is missing.
    const { a, out, sent, heard } = await chatTurn("auto", true);
    assert.equal(sent.length, 1, "no interrupt");
    assert.match(out, /without it/);
    assert.equal(heard.length, 1);
    assert.match(heard[0]!, /a background task is running/);
    assert.equal(a.owedRetention.has("sub"), true, "still owed once the task is done");
  }

  {
    // A notice left from the last turn goes in with the next prompt, once.
    const { a, queue } = make({});
    const seen: Array<string> = [];
    const acquire = a.acquire;
    a.tailNotes.set("sub", "SOME IS MISSING");

    a.acquire = async (options, fresh) => {
      seen.push(JSON.stringify(options.messages.at(-1)));

      return acquire(options, fresh);
    };

    queue.push(say("hi"), ok);
    await drain(a);
    assert.match(seen[0]!, /SOME IS MISSING/);
    assert.equal(a.tailNotes.has("sub"), false);
  }

  {
    // Owed only a tail, a CLI with a line queued or a task running is not stopped for it yet.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });
    a.lastTurnOptions.set("sub", { ...userTurn("sub"), sessionId: asSessionId("sub") });
    a.owedRetention.set("sub", { cwd: "/tmp", claudeId: "c1" });

    a.settleRetention = async () => {};

    proc.rollover = "armed";
    proc.steerPending = true;
    queue.push(requesting, say("done"), ok);
    await drain(a);
    assert.equal(written.length, 1, "no interrupt");
    assert.equal(a.owedRetention.has("sub"), true);
  }

  {
    // A compaction that could not run still carries the task on, and says so.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });

    a.requestedCompactions.set("sub", { keep: "k", tail: "normal" });
    proc.rollover = "interrupted";

    a.compactOnCli = async () => {
      queue.push(say("still here"), ok);

      return { why: "Claude Code ended the command without a compaction" };
    };

    queue.push(stopped);
    const out = await drain(a);

    assert.ok(out.join("").includes("still here"));
    assert.match(
      written[1]!,
      /could not run \(Claude Code ended the command without a compaction\)/,
    );
    assert.doesNotMatch(
      written[1]!,
      /Here it is, word for word/,
      "no put-back for a compaction not made",
    );
    assert.equal(a.pendingCompactions.has("sub"), false);
  }

  {
    // The turn had already ended on its own before the interrupt landed: that is just its end.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });

    a.requestedCompactions.set("sub", { keep: "k", tail: "normal" });
    proc.rollover = "interrupted";

    a.compactOnCli = async () => {
      throw new Error("must not compact");
    };

    queue.push(say("all done"), ok);
    const out = await drain(a);

    assert.ok(out.join("").includes("all done"));
    assert.equal(written.length, 1, "only the task's own prompt");
    assert.equal(proc.rollover, undefined);
    assert.equal(a.requestedCompactions.has("sub"), false);
  }

  {
    // The arming: only a subagent, only with the setting on, only when a compaction was asked for.
    const { a, proc, written } = make({ subagentCompactNow: true });
    const arm = (m: ClaudeCodeAdapter) => m.armRollover("sub", proc);

    arm(a);
    assert.equal(proc.rollover, undefined, "nothing asked");

    a.requestedCompactions.set("sub", { keep: "", tail: "normal" });
    arm(a);
    assert.equal(proc.rollover, "armed");
    assert.deepEqual(written, [], "no interrupt on top of the results just handed over");

    proc.rollover = "interrupted";
    arm(a);
    assert.equal(proc.rollover, "interrupted", "armed once");

    const off = make({});
    off.a.requestedCompactions.set("sub", { keep: "x", tail: "normal" });
    off.a.armRollover("sub", off.proc);
    assert.equal(off.proc.rollover, undefined, "setting off");
  }

  {
    // The live hang: a prompt the CLI holds queued (a restart notice sent into a turn that outlived
    // dsh) when a subagent's compaction starts. An interrupt on top of a tool result makes the CLI
    // refuse that result and run the queued prompt as a turn of its own, ahead of `/compact`.
    const { a, proc } = make({ subagentCompactNow: true });
    const cli = scriptedCli(a, proc);

    a.revive = async () => proc;

    a.retentionBudget = async () => 0;

    a.tailBudget = async () => 0;

    a.retainTail = async () => {};

    a.compactSummary = async () => "SUMMARY";

    a.processes.set(registryKey(a.providerId, "sub"), proc);

    const first = userTurn("sub");
    const calls: Array<string> = [];

    for await (const chunk of a.stream(first)) {
      if (chunk.type === "tool-call-delta" && chunk.id) {
        calls.push(chunk.id);
      }
    }

    assert.equal(calls.length, 1, "the step ends on the relayed call");
    a.requestedCompactions.set("sub", { keep: "next: run the tests", tail: "normal" });
    cli.queued.push("restart notice");

    const second: typeof first = {
      ...first,
      messages: [
        ...first.messages,
        {
          id: MessageId("a1"),
          role: "assistant",
          source: { kind: "model", provider: "claude-code", model: "m" },
          content: [
            { type: "tool-call", id: asToolCallId(calls[0]!), name: "bash", arguments: "{}" },
          ],
        },
        {
          id: MessageId("t1"),
          role: "tool",
          source: { kind: "tool", callId: asToolCallId(calls[0]!) },
          toolCallId: asToolCallId(calls[0]!),
          content: [{ type: "text", text: "tests pass" }],
        },
      ],
    };

    const read = async () => {
      const out: Array<string> = [];

      for await (const chunk of a.stream(second)) {
        if (chunk.type === "text-delta") {
          out.push(chunk.text);
        }
      }

      return out.join("");
    };

    const text = await Promise.race([read(), sleep(3000, "hung", { ref: false })]);

    assert.match(text, /carrying on/, "the task goes on after the compaction");
    assert.deepEqual(
      cli.log,
      ["prompt: go", "result: tests pass", "took: restart notice", "compact", "prompt: carry on"],
      "the result and the queued prompt are in the conversation before it is compacted",
    );
  }

  {
    // A compaction reads the CLI itself and has no dsh step to run a tool in: the bridge runs it.
    const { a, proc } = make({});
    a.processes.set(registryKey(a.providerId, "sub"), proc);
    proc.busy = true;
    proc.compacting = true;
    assert.equal(a.relay("sub", "bash", {}, new AbortController().signal), undefined);
    proc.compacting = false;
    const taken = a.relay("sub", "bash", {}, new AbortController().signal);
    assert.notEqual(taken, undefined, "a turn that reads the CLI still takes it");
  }

  {
    // What the call answers, and what is left for the automatic compaction without a live CLI.
    const agent = fakeAgent({ id: asSessionId("sub") });
    const on = make({ subagentCompactNow: true });
    on.a.processes.set(registryKey(on.a.providerId, "sub"), on.proc);
    const reply = await on.a.requestCompaction(agent, { keep: "", tail: "normal" });

    assert.match(reply, /^Compacting right after this call/);
    assert.equal(on.a.requestedCompactions.has("sub"), true, "an empty keep still compacts");

    const off = make({});
    off.a.processes.set(registryKey(off.a.providerId, "sub"), off.proc);
    assert.match(await off.a.requestCompaction(agent, { keep: "x", tail: "normal" }), /^Stored\./);

    const dead = make({ subagentCompactNow: true });
    dead.a.processes.delete(registryKey(dead.a.providerId, "sub"));
    assert.match(await dead.a.requestCompaction(agent, { keep: "x", tail: "normal" }), /^Stored\./);
  }

  {
    // The live case: a subagent compacted in its turn, the next prompt turn starts, and later dsh's
    // check finds its own copy over the threshold. The summary must still be there to reuse, or the
    // check is refused at every step and the next turn start compacts the CLI a second time.
    const sub = make({ subagentCompactNow: true });
    sub.a.pendingCompactions.set("sub", "SUMMARY");
    sub.queue.push(say("next turn"), ok);
    await drain(sub.a);
    assert.equal(
      sub.a.pendingCompactions.get("sub"),
      "SUMMARY",
      "kept past a subagent's turn start",
    );
    assert.equal(await sub.a.compactionFromCli("sub"), "SUMMARY", "dsh's check reuses it");
    assert.equal(sub.a.pendingCompactions.has("sub"), false, "and spends it");

    const top = make({ subagentCompactNow: true });
    top.a.isSubagentSession = () => false;
    top.a.pendingCompactions.set("sub", "SUMMARY");
    top.queue.push(say("next turn"), ok);
    await drain(top.a);
    assert.equal(
      top.a.pendingCompactions.has("sub"),
      false,
      "a top-level session's is spent at idle",
    );
  }

  {
    // A refused call is told plainly not to come back until the next notice.
    const on = make({ subagentCompactNow: true });

    on.a.processes.set(registryKey(on.a.providerId, "sub"), on.proc);

    const reply = await on.a.requestCompaction(fakeAgent({ id: asSessionId("sub") }), {
      keep: "x",
      tail: "normal",
    });

    assert.match(reply, /do not call compact again until a new context notice/);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log("subagent compact now ok");

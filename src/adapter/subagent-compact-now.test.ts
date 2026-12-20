// A subagent's own `compact` call compacts at its next step (`subagentCompactNow`): dsh answers the
// call, the CLI is interrupted, its answer makes the turn loop run `/compact` with the kept text,
// and a prompt carries the same turn on from the summary. The loop reads one step to the end.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSessionId } from "../dsh.js";
import type { SessionEvent } from "../dsh.js";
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
      spec: { model: "m" },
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

    const prep = { input: "go", spec: fakeSpec({ model: "m" }), cwd: "/tmp", args: [] };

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
    proc.rolloverCompact = true;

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
    assert.equal(proc.rolloverCompact, false);
    assert.equal(a.requestedCompactions.has("sub"), false, "the request is spent");
    assert.equal(a.pendingCompactions.get("sub"), "SUMMARY", "dsh's copy reuses the summary");
    assert.equal(out.filter((t) => t === "finish").length, 1, "one step, one finish");
    assert.ok(out.join("").includes("before"));
    assert.ok(out.join("").includes("carrying on"), "the continued turn streams in the same step");
    assert.equal(written.length, 2, "the task's prompt, then the carry-on prompt");
    assert.match(written[1]!, /compacted at your request/);
    assert.match(written[1]!, /next: run the tests/, "the kept text follows the summary");
  }

  {
    // A compaction that could not run still carries the task on, and says so.
    const { a, queue, written, proc } = make({ subagentCompactNow: true });

    a.requestedCompactions.set("sub", { keep: "k", tail: "normal" });
    proc.rolloverCompact = true;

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
    proc.rolloverCompact = true;

    a.compactOnCli = async () => {
      throw new Error("must not compact");
    };

    queue.push(say("all done"), ok);
    const out = await drain(a);

    assert.ok(out.join("").includes("all done"));
    assert.equal(written.length, 1, "only the task's own prompt");
    assert.equal(proc.rolloverCompact, false);
    assert.equal(a.requestedCompactions.has("sub"), false);
  }

  {
    // The arming: only a subagent, only with the setting on, only when a compaction was asked for.
    const { a, proc, written } = make({ subagentCompactNow: true });
    const arm = (m: ClaudeCodeAdapter) => m.armRollover("sub", proc);

    arm(a);
    assert.equal(proc.rolloverCompact, false, "nothing asked");
    assert.deepEqual(written, []);

    a.requestedCompactions.set("sub", { keep: "", tail: "normal" });
    arm(a);
    assert.equal(proc.rolloverCompact, true);
    assert.equal(written.length, 1);
    assert.match(written[0]!, /"subtype":"interrupt"/);

    arm(a);
    assert.equal(written.length, 1, "armed once");

    const off = make({});
    off.a.requestedCompactions.set("sub", { keep: "x", tail: "normal" });
    off.a.armRollover("sub", off.proc);
    assert.equal(off.proc.rolloverCompact, false, "setting off");
    assert.deepEqual(off.written, []);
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

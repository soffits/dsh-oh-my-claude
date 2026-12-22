// The open task list after a compaction: what the note holds, when a step owes it, and that Claude
// Code's hook gets it in a turn and while `/compact` runs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter } from "./adapter/class.js";
import { Config } from "./adapter/config.js";
import type { JsonValue, SessionEvent } from "./dsh.js";
import { LIST_HOOK, LIST_NOTE_HEAD, listOwed, openListNote } from "./open-list.js";
import type { ClaudeEvent } from "./process.js";
import {
  fakeAgent,
  fakeClaudeProcess,
  fakePluginContext,
  fakeSession,
  fakeSpec,
} from "./test-context.js";

let seq = 0;

const event = (type: string, data: Record<string, JsonValue> = {}): SessionEvent => ({
  type,
  seq: seq++,
  time: 0,
  data,
});

const list = (...items: Array<[string, string]>) =>
  event("todo/write", { todos: items.map(([content, status]) => ({ content, status })) });

const session = (events: Array<SessionEvent>, origin?: "subagent", ownFrom = 0) =>
  fakeSession({
    header: { origin },
    snapshotEvents: () => events,
    isOwnSeq: (n: number) => n >= ownFrom,
  });

const open = list(
  ['买 oat milk,\n  "two" cartons', "in_progress"],
  ["send the form", "completed"],
  ["water plants", "pending"],
);

{
  const note = openListNote(session([list(["old", "pending"]), open, event("turn/start")])) ?? "";
  assert.ok(note.startsWith(LIST_NOTE_HEAD));
  assert.ok(
    note.includes('- [in_progress] 买 oat milk,\n  "two" cartons\n- [pending] water plants'),
  );
  assert.ok(!note.includes("send the form"), "a finished item is not open");
  assert.ok(!note.includes("old"), "only the newest list counts");
  assert.equal(openListNote(session([open, list(["water plants", "completed"])])), undefined);
  assert.equal(openListNote(session([open, list()])), undefined, "a cleared list stays cleared");
  assert.equal(openListNote(session([])), undefined);
}

{
  const own = list(["own step", "pending"]);
  assert.equal(openListNote(session([open], "subagent", own.seq)), undefined, "a parent's list");
  assert.ok(openListNote(session([open, own], "subagent", own.seq))?.includes("own step"));
  assert.ok(openListNote(session([open], undefined, own.seq)), "a restored or branched session");
}

{
  const claude = new Set(["claude-code"]);
  const by = (provider: string) => event("compaction/summary", { provider });
  const told = event("user/message", { content: [{ type: "text", text: `${LIST_NOTE_HEAD}\n` }] });
  const said = event("user/message", { content: [{ type: "text", text: "hello" }] });
  assert.equal(listOwed([open], "other", claude), false, "nothing was compacted");
  assert.equal(listOwed([open, by("other"), said], "other", claude), true);
  assert.equal(listOwed([open, by("other"), told, said], "other", claude), false, "told once");
  const other = event("todo/write", { todos: [{ content: "new", status: "pending" }] });
  assert.equal(listOwed([open, by("other"), other], "other", claude), false, "written since");
  assert.equal(
    listOwed([open, by("claude-code"), open], "other", claude),
    true,
    "put on the panel",
  );
  assert.equal(listOwed([open, by("other"), other, other], "other", claude), false);
  assert.equal(listOwed([open, by("other"), told, by("other")], "other", claude), true);
  assert.equal(listOwed([open, by("claude-code")], "claude-code", claude), false, "the hook did");
  assert.equal(listOwed([open, by("claude-code")], "other", claude), true, "a switch away");
  assert.equal(listOwed([open, by("other")], "claude-code", claude), true, "a switch to Claude");
}

const dir = await mkdtemp(join(tmpdir(), "omc-open-list-"));

try {
  const events = [open];

  const make = () => {
    const a = new ClaudeCodeAdapter(
      fakePluginContext({
        on() {},
        sessions: { get: () => session(events) },
        agents: { get: () => undefined },
      }),
      Config({}),
    );

    a.stateDir = dir;

    return a;
  };

  const ask = (callback: string, input: Record<string, JsonValue> = {}) =>
    ({
      type: "control_request",
      request_id: "r1",
      request: { subtype: "hook_callback", callback_id: callback, input },
    }) as const;

  const a = make();
  const written: Array<string> = [];
  const proc = fakeClaudeProcess({ alive: true, write: (l: string) => (written.push(l), true) });

  assert.equal(a.answerListHook(ask(LIST_HOOK), "s1", proc), true);
  assert.deepEqual(JSON.parse(written.pop() ?? ""), {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "r1",
      response: {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: openListNote(session(events)),
        },
      },
    },
  });

  assert.equal(a.answerListHook(ask(LIST_HOOK, { agent_id: "x" }), "s1", proc), true);
  assert.deepEqual(JSON.parse(written.pop() ?? "").response.response, {}, "an agent of the CLI's");
  assert.equal(a.answerListHook(ask("another"), "s1", proc), false);
  assert.equal(written.length, 0, "another hook is left to the caller");

  // The plugin's own `/compact` reads the CLI itself: the hook is answered there too.
  const queue: Array<ClaudeEvent> = [
    ask(LIST_HOOK),
    { type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 9 } },
    { type: "result", subtype: "success", is_error: false, duration_ms: 1 },
  ];

  const idle = fakeClaudeProcess({
    alive: true,
    busy: false,
    resuming: true,
    spec: fakeSpec({ cwd: dir, sessionId: "c1" }),
    hasTurnOutput: () => false,
    write: (l: string) => (written.push(l), true),
    nextEvent: async () => queue.shift() ?? null,
  });

  a.processFor = () => idle;
  a.revive = async () => idle;
  a.compactSummary = async () => "the summary";
  assert.deepEqual(await a.compactOnCli("s1"), { summary: "the summary" });
  assert.equal(written.filter((l) => l.includes(LIST_NOTE_HEAD)).length, 1);
  assert.ok(!written.some((l) => l.includes("not supported while compacting")));

  // A step on a route that reads dsh's copy gets the list as a message of the plugin's own.
  const other = [open, event("compaction/summary", { provider: "other" })];
  const message = a.listForStep(fakeAgent({ session: session(other) }), "other");
  assert.ok(JSON.stringify(message?.content).includes("water plants"));
  assert.equal(message?.source.kind, "plugin:dsh-oh-my-claude");
  assert.equal(a.listForStep(fakeAgent({ session: session([open]) }), "other"), undefined);
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log("open-list ok");

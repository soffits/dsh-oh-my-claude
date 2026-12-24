// A prompt written to a Claude Code process that is still inside a turn of its own (an adopted
// keeper that kept working while dsh restarted) is answered only after that turn's result. The
// step has to read past that result to the prompt's own reply. It used to end on it: the reply
// then ran in a Claude turn no dsh turn read, and in a subagent's session, where dsh holds no live
// agent once the turn ends, every dsh tool call in it failed with "no live agent".
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { JsonValue } from "../dsh.js";
import { ClaudeProcess } from "../process.js";
import { fakePluginContext, fakePrep, stepSession, userTurn } from "../test-context.js";
import { ClaudeCodeAdapter } from "./class.js";
import { Config } from "./config.js";

const promptId = "68c06be5-80a9-4409-b3a2-2441dc3bb368";

const stateDir = mkdtempSync(join(tmpdir(), "omc-prompt-behind-turn-"));

const tick = () =>
  new Promise((r) => {
    setTimeout(r, 10);
  });

/** A real process over fake pipes; `onPrompt` runs when a prompt reaches its stdin. */
function liveProc(onPrompt: (out: PassThrough) => void) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  stdin.on("data", () => onPrompt(stdout));

  const proc = new ClaudeProcess({
    args: [],
    cwd: "/tmp",
    command: "claude",
    spec: {
      cwd: "/tmp",
      model: undefined,
      effort: null,
      mode: "default",
      sessionId: null,
      temporary: false,
    },
    spawner: () => ({
      stdin,
      stdout,
      stderr: new PassThrough(),
      done: new Promise(() => {}),
      terminate() {},
    }),
  });

  const print = async (frame: JsonValue) => {
    stdout.write(`${JSON.stringify(frame)}\n`);
    await tick();
  };

  return { proc, print };
}

const say = (id: string, text: string) => ({
  type: "assistant",
  message: { id, role: "assistant", content: [{ type: "text", text }] },
});

const done = (text: string) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: text,
  stop_reason: "end_turn",
});

{
  // What the process knows about the CLI's turn, from the lines it prints.
  const { proc, print } = liveProc(() => {});
  assert.equal(proc.countStaleResults(), 0, "a fresh process owes nothing");
  await print({ type: "system", subtype: "init" });
  await print({ type: "control_request", request_id: "r1", request: { subtype: "x" } });
  assert.equal(proc.countStaleResults(), 0, "notices and host requests open no turn");
  proc.queue.lines.length = 0;
  await print(say("m1", "working"));
  assert.equal(proc.countStaleResults(), 1, "a turn still running owes its result");
  proc.queue.lines.length = 0;
  assert.equal(proc.countStaleResults(), 1, "even once its frames are read");
  await print(done("ok"));
  assert.equal(proc.countStaleResults(), 1, "its result queued: one, counted once");
  await print(say("m2", "a turn of its own after a background task"));
  assert.equal(proc.countStaleResults(), 2, "a queued result and another turn running");
  proc.queue.lines.length = 0;
  await print(done("ok"));
  proc.queue.lines.length = 0;
  assert.equal(proc.countStaleResults(), 0, "every turn ended and read");
}

/** Sends "continue" to a CLI that is mid-turn and answers it with `frames`; returns what the step drew
 *  and the process. */
const promptMidTurn = async (sessionId: string, frames: ReadonlyArray<object>) => {
  const { proc, print } = liveProc((out) => {
    for (const frame of frames) {
      out.write(`${JSON.stringify(frame)}\n`);
    }

    // A step still reading after the last frame ends here instead of hanging the test.
    out.end();
  });

  await print(say("m1", "I've been cut off"));

  // The step reads the session's log and nothing else of the context.
  const session = stepSession();

  const ctx = fakePluginContext({
    on() {},
    sessions: { get: () => session },
    agents: { get: () => undefined },
  });

  const a = new ClaudeCodeAdapter(ctx, Config({ resume: true }));
  a.stateDir = stateDir;

  const input = `${JSON.stringify({ type: "user", uuid: promptId, message: { role: "user", content: "continue" } })}\n`;
  const prep = fakePrep({ input, promptId });

  // These stand in for acquiring the process and its side channels.
  a.acquire = async () => ({ prep, proc });
  a.reconnectIfStale = async () => {};

  a.watchTranscript = async () => {};

  a.pumpMirror = async () => {};

  const drawn: Array<string> = [];

  for await (const chunk of a.stream(userTurn(sessionId, "continue"))) {
    drawn.push(JSON.stringify(chunk));
  }

  return { proc, all: drawn.join("\n") };
};

const life = (state: string) => ({ type: "command_lifecycle", command_uuid: promptId, state });

const own = [say("m2", "picking up where I was"), done("picking up where I was")];

// The restart case end to end: the CLI is mid-turn when the turn's prompt goes out. With the frames
// that say where the prompt stands, and on a CLI that sends none.
for (const [sessionId, frames] of [
  ["child", [done("I've been cut off"), ...own]],
  ["queued", [life("queued"), done("I've been cut off"), life("started"), ...own]],
] as const) {
  const { proc, all } = await promptMidTurn(sessionId, frames);
  assert.ok(all.includes("picking up where I was"), "the step draws the prompt's own reply");
  assert.equal(proc.queue.lines.length, 0, "nothing is left for a turn nobody reads");
  assert.equal(proc.countStaleResults(), 0, "and the CLI owes no result afterwards");
  proc.kill();
}

{
  // Claude took the prompt into the running turn: that turn's one result answers it.
  const later = [say("m3", "a later turn"), done("a later turn")];

  const { proc, all } = await promptMidTurn("folded", [
    life("queued"),
    life("started"),
    ...own,
    ...later,
  ]);

  assert.ok(all.includes("picking up where I was"));
  assert.ok(!all.includes("a later turn"), "the step ends on the running turn's result");
  proc.kill();
}

{
  // A background subagent's frames come after the turn too, and open none.
  const { proc, print } = liveProc(() => {});
  await print({ ...say("m1", "nested"), parent_tool_use_id: "toolu_1" });
  assert.equal(proc.countStaleResults(), 0, "a nested agent's output owes no result");
  proc.kill();
}

rmSync(stateDir, { recursive: true, force: true });

console.log("prompt behind a running turn ok");

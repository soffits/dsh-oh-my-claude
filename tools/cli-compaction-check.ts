#!/usr/bin/env bun
// Live check: dsh's compaction of a Claude session is answered by Claude Code's own `/compact`
// (`cliCompaction`), on a real dsh and a real `claude`.
//
// The offline suite fakes both. This links the checkout into dsh's `acp` profile, where one dsh
// process serves several turns over stdio, so what happens after a turn can be watched. Each
// scenario gets throwaway DSH_HOME, DSH_OMC_STATE_DIR and cwd directories and runs on
// claude-haiku-4-5 with compaction-basic's threshold lowered. A prompt carrying a long log pushes
// the context past it: a user message, which dsh's tool-result pruner leaves alone.
//   s1  crossed in a turn's last step: a later turn's start runs /compact once
//   s2  crossed mid-turn (a dsh tool call splits the turn): refused, compacted once idle
//   s3  Claude Code's own threshold comes first: its summary reaches dsh's copy, no model call
//   s4  a Claude model picked before the turn that compacts: /compact, the switch goes through
//   s5  deepseek-flash picked: dsh's one-shot summarizer, the CLI left alone
//   s6  a Claude model picked whose threshold only the switch itself crosses (dsh 0.2.2 prices a
//       switch): /compact, the switch goes through
//   s7  a forked subagent crosses: nothing runs on it once idle, so it settles at once; woken
//       again, its turn's start runs /compact once
//   s8  the same for a team member, on a dsh with the experimental agent-team bundle
//   s9  a forked subagent inherits a parent past the threshold: one-shot before its CLI starts
//   s10 a typed /compact: the newest turns, under compaction-basic's retainTokens, reach the next
//       request verbatim
//   s11 a forked subagent calls `compact` mid-task with `subagentCompactNow` on: /compact runs in
//       its turn with the kept text, and the same turn finishes the task; its open task list
//       comes back with it
//   s12 Claude Code compacts on its own mid-turn: the open task list is back before the turn goes on
//   s13 the model calls `compact`, first with open items, then with every item done: the list comes
//       back once beside the kept text, then not at all
//   s14 deepseek-flash picked after a list was written: dsh's copy is compacted, and the list is in
//       the switched request, once
//   s15 Claude Code compacts a forked subagent on its own mid-task: it is started again with the
//       verbatim tail inside the turn, which finishes the task
//   s16 the same in a chat's own turn
//   s17 as s16 with no memory left for a new Claude Code: the running one is kept, the turn goes on,
//       is told what is missing and reads it back with `compact_recall`
//   s18 as s17, for a background task that a restart would end
//   s19 as s16 with a cap below one read: the newest one comes back trimmed, and `compact_recall`
//       has it whole
// s2, s7, s8, s9 and s11 to s19 mount a web server, the session controller and what it needs, so the plugin's MCP
// bridge comes up and Claude can call dsh tools. It spends tokens, on haiku and in s4 and s6 on
// sonnet. dsh loads `lib/`, so run `bun run build` first.
//
//   bun tools/cli-compaction-check.ts [--dsh desktop|<bin.js or executable>] [--only s1,s3] [--keep]
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { compactSummaryOf } from "../src/compact-summary.js";
import { claudeSessionId, projectDirName } from "../src/adapter/transcript-watch.js";
import type { JsonValue } from "../src/dsh.js";
import { MEMORY_HINTS } from "../src/memory-hints.js";
import { LIST_NOTE_HEAD } from "../src/open-list.js";
import { readKeeperInfo } from "../src/process.js";

const REPO = resolve(import.meta.dirname, "..");
const DESKTOP_DSH = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
const MODEL = "claude-haiku-4-5";
const SONNET = "claude-sonnet-5-5";
const WINDOW = 200_000;
const TEAM_BUNDLE = "@deepseek-ai/dsh-experimental-agent-team-profile";

const args = process.argv.slice(2);

/** The word after `name` on the command line, or undefined when the flag is not given. */
const flag = (name: string) => {
  const at = args.indexOf(name);

  return at >= 0 ? args[at + 1] : undefined;
};

const dshArg = flag("--dsh") ?? "dsh";
const dshPath = dshArg === "desktop" ? DESKTOP_DSH : dshArg;

const dshCommand: [string, ...Array<string>] = dshPath.endsWith(".js")
  ? ["node", dshPath]
  : [dshPath];

const only = flag("--only")?.split(",");
const keep = args.includes("--keep");

let failed = 0;
let inconclusive = 0;

/** Print one line and count it when the expectation does not hold. */
const check = (label: string, ok: boolean, detail: string) => {
  if (!ok) {
    failed++;
  }

  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  ${detail}`);
};

/** A precondition the run did not reach: no verdict on what depends on it. */
const unmet = (label: string, detail: string) => {
  inconclusive++;
  console.log(`INCONCLUSIVE  ${label}  ${detail}`);
};

/** The launching environment pared down to what dsh and the CLI need. Run from inside a Claude
 *  Code session, the rest (its session id, messaging socket, child-session switches) reaches the
 *  CLI dsh spawns and makes it a child of that session. */
const BASE_ENV: Record<string, string> = Object.fromEntries(
  ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM"]
    .concat(
      ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]),
    )
    .flatMap((k) => {
      const v = process.env[k];

      return v === undefined ? [] : [[k, v]];
    }),
);

/** A JSON object, as opposed to an array, null or a scalar; its fields are still unchecked. */
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const WORDS = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima".split(" ");

/** `count` lines of rotating words, about 25 tokens each. */
function lines(count: number, tag: string): string {
  const out: Array<string> = [];

  for (let i = 1; i <= count; i++) {
    // Line i starts at word i, wrapping round to the front.
    const shift = i % WORDS.length;
    const row = [...WORDS.slice(shift), ...WORDS.slice(0, shift)];

    out.push(`${tag} line ${i}: ${row.join(" ")}`);
  }

  return out.join("\n");
}

/** A prompt of about 80,000 tokens: past the 80,000 threshold with Claude Code's own prompt
 *  added, under the 134,464 a 0.9 ratio leaves on a 200k window. */
const BIG = `Here is a log for reference only; do not summarize it.\n${lines(3200, "log")}\n`;

/** About 25,000 tokens: a parent a forked child inherits from stays under the threshold. */
const MEDIUM = `Here is a log for reference only; do not summarize it.\n${lines(1000, "log")}\n`;

/** Three files of about 20,000 tokens each: under the Read tool's per-file cap. */
function writeReading(cwd: string) {
  for (const part of [1, 2, 3]) {
    writeFileSync(join(cwd, `part${part}.txt`), `${lines(1500, `part ${part}`)}\n`);
  }
}

/** A loopback port free a moment ago, for the web server a scenario mounts. */
const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      // A server listening on a TCP host answers its AddressInfo; a pipe path or null would not.
      const address = server.address();

      if (address === null || typeof address === "string") {
        server.close(() => fail(new Error("the loopback server has no TCP port")));

        return;
      }

      const { port } = address;
      server.close(() => done(port));
    });
  });

/** dsh's `acp` profile under `home`, with this checkout and `bundles` among its bundles. */
function linkProfile(home: string, env: NodeJS.ProcessEnv, bundles: Array<string>) {
  execFileSync(dshCommand[0], [...dshCommand.slice(1), "--profile", "acp", "--dump-config"], {
    env,
    stdio: "ignore",
  });
  const profile = join(home, "profiles", "acp");
  const manifestPath = join(profile, "package.json");

  // The profile manifest dsh just wrote; only `dsh.profile.bundles` is touched.
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const dsh = isRecord(manifest) ? manifest.dsh : undefined;
  const dshProfile = isRecord(dsh) ? dsh.profile : undefined;
  const listed = isRecord(dshProfile) ? dshProfile.bundles : undefined;

  if (!Array.isArray(listed)) {
    throw new TypeError(`${manifestPath} has no dsh.profile.bundles list`);
  }

  listed.push(...bundles, "dsh-oh-my-claude");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  mkdirSync(join(profile, "node_modules"), { recursive: true });
  symlinkSync(REPO, join(profile, "node_modules", "dsh-oh-my-claude"));

  if (bundles.length === 0) {
    return;
  }

  try {
    execFileSync(dshCommand[0], [...dshCommand.slice(1), "--profile", "acp", "--dump-config"], {
      env,
      stdio: "ignore",
    });
  } catch {
    throw new Error(`the acp profile does not load with bundle ${bundles.join(", ")}`);
  }
}

/** A model a scenario switches to, with compaction-basic's threshold ratio for it. */
type Target = { provider: string; model: string; ratio: number };

/** One compaction-basic `modelPolicies` entry, as patch lines. `retainTokens` stays under what
 *  follows the long prompt on dsh's surface: the reply and dsh's session reminder come to about 211
 *  tokens. At 2000 compaction-basic found no range to compact and returned without a word, so dsh
 *  never compacted (2026-12-03, a scratch DSH_HOME that lists 13 skills). */
const policy = (provider: string, model: string, ratio: number, retain?: number) => [
  `      - provider: ${provider}`,
  `        model: ${model}`,
  `        thresholdRatio: ${ratio}`,
  `        retainTokens: ${retain ?? 100}`,
  // dsh 0.4 reads retainTokens only with this.
  ...(retain === undefined ? [] : ["        retainTail: true"]),
];

/** The `--patch` overlay: the model, compaction-basic's threshold for it and for `targets`, and,
 *  with `webPort`, the web server and session controller the plugin's MCP bridge mounts on. */
function patchFile(
  root: string,
  ratio: number,
  targets: Array<Target>,
  webPort?: number,
  disallow: Array<string> = [],
  retain?: number,
  isolate = false,
  plugin: Array<string> = [],
  open = false,
) {
  // The acp entry picks its sessions' model itself, ahead of agent-default-model.
  const out = [
    "- id: acp",
    "  config:",
    "    provider: claude-code",
    `    model: ${MODEL}`,
    "- id: agent-default-model",
    "  config:",
    "    provider: claude-code",
    `    model: ${MODEL}`,
    "- id: compaction-basic",
    "  config:",
    "    modelPolicies:",
    ...policy("claude-code", MODEL, ratio, retain),
    ...targets.flatMap((t) => policy(t.provider, t.model, t.ratio)),
  ];

  if (open) {
    out.push(
      "- id: sandbox-policy",
      "  config:",
      "    mode: danger-full-access",
      "- id: permission",
      "  config:",
      "    defaultPreset: danger-full-access",
    );
  }

  if (disallow.length > 0 || isolate || plugin.length > 0) {
    out.push("- id: oh-my-claude", "  config:");
  }

  for (const line of plugin) {
    out.push(`    ${line}`);
  }

  if (disallow.length > 0) {
    out.push(`    disallowedTools: [${disallow.join(", ")}]`);
  }

  if (isolate) {
    out.push("    isolate: true");
  }

  if (webPort !== undefined) {
    out.push(
      "- insert:",
      "    - id: workspace",
      "      name: '@deepseek-ai/dsh-workspace'",
      "    - id: connection",
      "      name: '@deepseek-ai/dsh-client-connection'",
      "    - id: file-upload",
      "      name: '@deepseek-ai/dsh-client-file-upload'",
      "    - id: session-controller",
      "      name: '@deepseek-ai/dsh-api-session-controller'",
      "    - id: webserver",
      "      name: '@deepseek-ai/dsh-host-webserver'",
      "      config:",
      "        host: 127.0.0.1",
      `        port: ${webPort}`,
    );
  }

  const path = join(root, "patch.yml");
  writeFileSync(path, `${out.join("\n")}\n`);

  return path;
}

/** The fields of an ACP answer this script reads: `session/new`'s id, `session/prompt`'s reason. */
type Answer = { sessionId?: string; stopReason?: string };

/** The fields of a JSON-RPC line from dsh this script reads, each checked as it was decoded. */
type Rpc = {
  id?: number;
  method?: string;
  /** A permission request's options; empty for anything else. */
  options: Array<{ optionId: string; kind?: string }>;
  result?: Answer;
  /** The error dsh answered, as JSON text: it is only ever shown. */
  error?: string;
};

/** A JSON-RPC message this script writes: a request, or an answer to one of dsh's. */
type RpcOut = {
  jsonrpc: "2.0";
  id: number;
  method?: string;
  params?: Params;
  result?: JsonValue;
  error?: { code: number; message: string };
};

/** A request's params, as JSON. */
type Params = Record<string, JsonValue>;

/** One JSON-RPC line decoded, or undefined when it is not JSON or not an object. A field of the
 *  wrong type reads as absent. */
function rpcOf(line: string): Rpc | undefined {
  let raw: unknown;

  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }

  if (!isRecord(raw)) {
    return undefined;
  }

  const { params, result } = raw;

  const options: Array<unknown> =
    isRecord(params) && Array.isArray(params.options) ? params.options : [];

  return {
    id: typeof raw.id === "number" ? raw.id : undefined,
    method: typeof raw.method === "string" ? raw.method : undefined,
    options: options.flatMap((o) =>
      isRecord(o) && typeof o.optionId === "string"
        ? [{ optionId: o.optionId, kind: typeof o.kind === "string" ? o.kind : undefined }]
        : [],
    ),
    result: isRecord(result)
      ? {
          sessionId: typeof result.sessionId === "string" ? result.sessionId : undefined,
          stopReason: typeof result.stopReason === "string" ? result.stopReason : undefined,
        }
      : undefined,
    error: raw.error ? JSON.stringify(raw.error) : undefined,
  };
}

/** A minimal Agent Client Protocol client over the dsh process's stdio. */
class Acp {
  child: ChildProcess;
  next = 1;
  waiting = new Map<number, { done: (r: Answer) => void; fail: (e: Error) => void }>();
  /** Start dsh's `acp` profile with `patch` laid over it; its stderr is kept in `stderrFile`. */
  constructor(env: NodeJS.ProcessEnv, patch: string, stderrFile: string) {
    this.child = spawn(
      dshCommand[0],
      [...dshCommand.slice(1), "--profile", "acp", "--patch", patch],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let errors = "";
    this.child.stderr?.on("data", (chunk: Buffer) => {
      errors += chunk.toString();
      writeFileSync(stderrFile, errors);
    });
    let buffered = "";
    this.child.stdout?.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();

      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);

        if (line.trim()) {
          this.receive(line);
        }
      }
    });
  }

  /** One line from dsh: an answer to a request of ours, or a request of its own. A permission
   *  prompt is allowed, since the scenarios only read; anything else is refused. */
  receive(line: string) {
    const msg = rpcOf(line);

    if (!msg) {
      return;
    }

    if (msg.method === undefined && msg.id !== undefined) {
      const waiter = this.waiting.get(msg.id);
      this.waiting.delete(msg.id);

      if (msg.error) {
        waiter?.fail(new Error(msg.error));
      } else {
        waiter?.done(msg.result ?? {});
      }

      return;
    }

    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const allow = msg.options.find((o) => o.kind?.startsWith("allow"));

      const outcome: JsonValue = allow
        ? { outcome: "selected", optionId: allow.optionId }
        : { outcome: "cancelled" };

      this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
    } else if (msg.id !== undefined) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32_601, message: "not supported" } });
    }
  }

  /** Write one JSON-RPC message as a line on dsh's stdin. */
  send(msg: RpcOut) {
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  /** Send a request and wait for its answer; rejects on an error answer or after `timeoutMs`. */
  request(method: string, params: Params, timeoutMs = 600_000): Promise<Answer> {
    const id = this.next++;

    return new Promise((done, fail) => {
      const timer = setTimeout(
        () => fail(new Error(`${method}: no answer in ${timeoutMs} ms`)),
        timeoutMs,
      );

      this.waiting.set(id, {
        done: (r) => {
          clearTimeout(timer);
          done(r);
        },
        fail: (e) => {
          clearTimeout(timer);
          fail(new Error(`${method}: ${e.message}`));
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Hang up: dsh serves ACP until the client disconnects, then flushes and exits. */
  async close() {
    this.child.stdin?.end();

    const exited = new Promise<void>((done) => {
      this.child.once("exit", () => done());
    });

    const timedOut = sleep(20_000, true);

    if (await Promise.race([exited.then(() => false), timedOut])) {
      this.child.kill();
    }
  }
}

/** One line of a dsh session log; the first one is the header, whose fields are its own. */
type Event = {
  type: string;
  /** NaN on the header, which has no seq or time: it compares as neither before nor after. */
  seq: number;
  time: number;
  /** The payload, its fields checked where they are read; empty on the header. */
  data: Record<string, unknown>;
  origin?: string;
  parentSession?: string;
};

/** One session log line as an Event. Throws on a line that is not JSON, so a log cut mid-line
 *  is left out whole; a field of the wrong type reads as absent. */
function eventOf(line: string): Event {
  const raw: unknown = JSON.parse(line);

  if (!isRecord(raw)) {
    throw new TypeError(`not a session event: ${line.slice(0, 80)}`);
  }

  return {
    type: typeof raw.type === "string" ? raw.type : "",
    seq: typeof raw.seq === "number" ? raw.seq : Number.NaN,
    time: typeof raw.time === "number" ? raw.time : Number.NaN,
    data: isRecord(raw.data) ? raw.data : {},
    origin: typeof raw.origin === "string" ? raw.origin : undefined,
    parentSession: typeof raw.parentSession === "string" ? raw.parentSession : undefined,
  };
}

/** The number at `key` in a usage record, 0 when it is missing or not a number. */
function tokens(usage: Record<string, unknown>, key: string): number {
  const v = usage[key];

  return typeof v === "number" ? v : 0;
}

/** Every session log under `home`, by session id. Read while dsh runs too, so a log it is still
 *  writing reads as far as it got, or not at all. */
function sessionLogs(home: string): Map<string, Array<Event>> {
  const out = new Map<string, Array<Event>>();
  const root = join(home, "sessions");

  for (const group of existsSync(root) ? readdirSync(root) : []) {
    for (const id of readdirSync(join(root, group))) {
      const dir = join(root, group, id);
      const file = readdirSync(dir).find((f) => f.startsWith("session") && f.includes(".jsonl"));

      if (!file) {
        continue;
      }

      const path = join(dir, file);

      try {
        const text = path.endsWith(".zstd")
          ? zstdDecompressSync(readFileSync(path)).toString()
          : readFileSync(path, "utf8");

        // dsh's own session log, one event object per line; the header has no data.
        const events = text
          .split("\n")
          .filter(Boolean)
          .map((l) => eventOf(l));

        out.set(id, events);
      } catch {
        // Not readable whole yet (a line cut mid-write, a frame zstd cannot finish): left out.
      }
    }
  }

  return out;
}

/** The prompt size each step reported, by turn, the way dsh's token meter reads it. */
function promptsByTurn(events: Array<Event>): Map<number, Array<number>> {
  const out = new Map<number, Array<number>>();

  for (const e of events) {
    if (e.type !== "assistant/message") {
      continue;
    }

    // An assistant/message payload; its usage counters are numbers dsh normalized.
    const { message } = e.data;
    const usage = e.data.usage ?? (isRecord(message) ? message.usage : undefined);

    if (!isRecord(usage)) {
      continue;
    }

    const prompt =
      tokens(usage, "inputTokens") +
      tokens(usage, "cacheReadTokens") +
      tokens(usage, "cacheWriteTokens");

    const turn = Number(e.data.turn);
    out.set(turn, [...(out.get(turn) ?? []), prompt]);
  }

  return out;
}

/** The largest prompt `turn` reported, 0 when it reported none. */
const peak = (events: Array<Event>, turn: number | undefined) =>
  Math.max(0, ...(promptsByTurn(events).get(turn ?? -1) ?? []));

type Compaction = {
  turn: number | null;
  seq: number;
  time: number;
  error?: string;
  summary?: string;
};

/** Every compaction dsh opened, with the turn that owned it (null for one run while idle). */
function compactions(events: Array<Event>): Array<Compaction> {
  const byId = new Map<string, Compaction>();

  for (const e of events) {
    const id = typeof e.data.compactionId === "string" ? e.data.compactionId : "";

    if (e.type === "compaction/start") {
      byId.set(id, {
        turn: e.data.turn === null ? null : Number(e.data.turn),
        seq: e.seq,
        time: e.time,
      });
    }

    const c = byId.get(id);

    if (!c) {
      continue;
    }

    if (e.type === "compaction/summary" && Array.isArray(e.data.summary)) {
      // The summary blocks dsh recorded; only their text is joined.
      const blocks: Array<unknown> = e.data.summary;
      c.summary = blocks
        .map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : ""))
        .join("");
    }

    if (e.type === "compaction/end" && e.data.error !== undefined) {
      c.error = JSON.stringify(e.data.error);
    }
  }

  return [...byId.values()];
}

/** Compactions as one line each, for a failure's detail. */
const shown = (all: Array<Compaction>) =>
  JSON.stringify(all.map((c) => ({ turn: c.turn, error: c.error?.slice(0, 80) })));

/** The turn numbers in the order they opened. */
const turnsOf = (events: Array<Event>) =>
  events.flatMap((e) => (e.type === "turn/start" ? [Number(e.data.turn)] : []));

/** When `turn` ended, or undefined while it runs. */
const turnEnd = (events: Array<Event>, turn: number) =>
  events.find((e) => e.type === "turn/end" && Number(e.data.turn) === turn);

/** The models the requests inside `turn` ran on, from the request headers it wrote. */
function modelsIn(events: Array<Event>, turn: number): Array<string> {
  const start = events.find((e) => e.type === "turn/start" && Number(e.data.turn) === turn)?.seq;
  const end = turnEnd(events, turn)?.seq ?? Infinity;

  if (start === undefined) {
    return [];
  }

  return events.flatMap((e) => {
    if (e.type !== "request/header" || !(e.seq > start && e.seq < end)) {
      return [];
    }

    // A request/header payload; the model is read as a string or left out.
    const { header } = e.data;
    const config = isRecord(header) ? header.config : undefined;
    const model = isRecord(config) ? config.model : undefined;

    return [typeof model === "string" ? model : ""];
  });
}

/** The newest summary Claude Code wrote for this dsh session: from its own transcript, else from
 *  any under the cwd, since a compaction can carry a session on in a transcript of its own. */
function cliSummary(cwd: string, sessionId: string): string | undefined {
  const dir = join(homedir(), ".claude", "projects", projectDirName(cwd));

  if (!existsSync(dir)) {
    return undefined;
  }

  const own = join(dir, `${claudeSessionId(sessionId)}.jsonl`);
  let found = existsSync(own) ? compactSummaryOf(readFileSync(own, "utf8")) : undefined;

  if (found !== undefined) {
    return found;
  }

  for (const path of readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(dir, f))
    .toSorted((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)) {
    found = compactSummaryOf(readFileSync(path, "utf8")) ?? found;
  }

  return found;
}

/** The keepers this scenario's plugin started, each with its own and its Claude's pid. */
const keeperPids = (state: string) => {
  const root = join(state, "keepers");
  const dirs = existsSync(root) ? readdirSync(root).map((d) => join(root, d)) : [];

  return dirs.flatMap((d) => {
    const info = readKeeperInfo(d);

    return info ? [info] : [];
  });
};

/** Lines resume.log holds for this session's compactions. */
const routeLog = (state: string, sessionId: string) =>
  (existsSync(join(state, "resume.log")) ? readFileSync(join(state, "resume.log"), "utf8") : "")
    .split("\n")
    .filter((l) => l.includes(`compaction ${sessionId}:`));

/** How many of `log`'s lines mention `what`. */
const count = (log: Array<string>, what: string) => log.filter((l) => l.includes(what)).length;

/** Whether a process with this pid still runs. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** Poll `test` every 2 s for up to `ms`; resolves to its last answer. */
const waitFor = async (test: () => boolean, ms: number) => {
  const end = Date.now() + ms;

  while (!test() && Date.now() < end) {
    await sleep(2000);
  }

  return test();
};

type Run = {
  sessionId: string;
  state: string;
  home: string;
  /** Send a prompt and wait for its turn; resolves to its stop reason or the error dsh answered. */
  prompt: (text: string) => Promise<string>;
  /** Pick another model the way dsh's model picker does, through ACP's config option. */
  switchTo: (provider: string, model: string) => Promise<void>;
};

type Verify = {
  events: Array<Event>;
  logs: Map<string, Array<Event>>;
  log: Array<string>;
  state: string;
  cwd: string;
  sessionId: string;
  threshold: number;
  /** What each prompt ended with, in order. */
  ends: Array<string>;
};

type Scenario = {
  name: string;
  /** compaction-basic's thresholdRatio for haiku on its 200k window, capped at 134,464 by the
   *  65,536-token headroom. 0.4 puts it at 80,000: over what the CLI keeps after a /compact
   *  (about 43,000 on haiku), under a prompt carrying BIG. */
  ratio: number;
  /** compaction-basic's retainTokens for haiku: what a compaction keeps verbatim. */
  retain?: number;
  targets?: Array<Target>;
  /** Mount what the plugin's MCP bridge needs, so Claude can call dsh tools. */
  bridge?: boolean;
  /** Extra profile bundles; a dsh that does not ship one cannot run the scenario. */
  bundles?: Array<string>;
  /** Claude Code tools the plugin keeps from the CLI (its `disallowedTools`). */
  disallow?: Array<string>;
  /** Run the CLI under the plugin's `isolate`: none of this box's Claude Code settings, hooks or
   *  plugins, for a scenario whose token count they would change. */
  isolate?: boolean;
  /** No approvals, in a throwaway home: a child's tool call has nobody to ask. */
  open?: boolean;
  /** Extra `oh-my-claude` settings, one `key: value` per line. */
  plugin?: Array<string>;
  /** Extra environment for dsh and the CLI it spawns. */
  env?: Record<string, string>;
  /** Whether the session keeps one Claude process throughout; a model switch may respawn it. */
  oneProcess?: boolean;
  steps: (run: Run) => Promise<void>;
  verify: (v: Verify) => void;
};

/** The fields of a Claude transcript row s10 reads: messages, the boundary, the request log. */
type CliRow = {
  trimmedCopy?: boolean;
  uuid?: string;
  type?: string;
  subtype?: string;
  hash?: string;
  tail?: Array<string>;
  compactMetadata?: { preservedMessages?: { uuids?: Array<string> } };
  message?: { content?: string | Array<{ type?: string; text?: string }> };
  /** What a hook added to the context, among others. */
  attachment?: { content?: JsonValue };
};

/** The Claude transcript of a dsh session, as rows; empty when there is none. */
function cliRows(cwd: string, sessionId: string): Array<CliRow> {
  const path = join(
    homedir(),
    ".claude",
    "projects",
    projectDirName(cwd),
    `${claudeSessionId(sessionId)}.jsonl`,
  );

  if (!existsSync(path)) {
    return [];
  }

  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        // SAFETY: one transcript row; every field CliRow names is optional
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a row the CLI wrote, read only to report this live check; a row of another shape fails the check it feeds
        return [JSON.parse(l) as CliRow];
      } catch {
        return [];
      }
    });
}

/** The text blocks of a transcript row's message, each whole. */
function textBlocks(row: CliRow | undefined): Array<string> {
  const content = row?.message?.content;

  if (Array.isArray(content)) {
    return content.flatMap((b) => (b.type === "text" && b.text !== undefined ? [b.text] : []));
  }

  return content === undefined ? [] : [content];
}

const READ_ALL =
  "Use your Read tool to read part1.txt, part2.txt and part3.txt in the current directory, each in full.";

const OK = "Reply with exactly: OK";
const POEM = "Remember the codeword VIOLET-STONE. Write a three-line poem about river stones.";
const CODEWORD = "Remember a second codeword, TEAL-RIVER. Reply with exactly: OK";

const RECALL =
  "Without using any tools: quote the poem you wrote word for word, then list every codeword I gave you.";

const BIG_OK = `${BIG}Reply with exactly: OK`;

/** The checks a turn-start /compact must pass in `turn`: one /compact, any second ask refused,
 *  dsh holding the CLI's summary or finding its span smaller, the prompt after it compacted. */
function turnStartCompaction(
  name: string,
  v: Verify,
  session: { id: string; events: Array<Event>; log: Array<string> },
  turn: number,
) {
  const { events, log } = session;
  const all = compactions(events);
  const here = all.filter((c) => c.turn === turn);
  const done = here.filter((c) => c.error === undefined);
  check(`${name} one /compact on the CLI`, count(log, "ran /compact") === 1, log.join(" | "));
  check(`${name} no one-shot`, count(log, "one-shot") === 0, log.join(" | "));
  check(`${name} compacted at turn ${turn}'s start`, here.length > 0, shown(all));
  // After the pruner, the span dsh asks to replace can be smaller than a summary of the whole
  // conversation, and dsh turns the summary down; the CLI is compacted either way.
  check(
    `${name} dsh holds the CLI's summary, or found its span smaller`,
    done.length === 1
      ? done[0]?.summary?.trim() === cliSummary(v.cwd, session.id)?.trim()
      : done.length === 0 && here.some((c) => c.error?.includes("not smaller")),
    shown(all),
  );
  check(
    `${name} asking again in the same check was refused`,
    here.slice(1).every((c) => c.error?.includes("already")),
    shown(all),
  );
  const after = promptsByTurn(events).get(turn) ?? [];
  check(
    `${name} the CLI's prompt is compacted`,
    after.length > 0 && after.every((p) => p < v.threshold),
    after.join(","),
  );
}

/** The child session a parent spawned, with its own id, or undefined when there is none. */
function childOf(logs: Map<string, Array<Event>>, parent: string) {
  return [...logs.entries()].find(
    ([, events]) => events[0]?.origin === "subagent" && events[0]?.parentSession === parent,
  );
}

/** The turns a session ran itself: a forked child's log opens with the parent's turns it
 *  inherited, up to dsh's `session/end-seed` marker. */
function ownTurns(events: Array<Event>): Array<number> {
  const seed = events.find((e) => e.type === "session/end-seed")?.seq ?? -1;

  return events.flatMap((e) =>
    e.type === "turn/start" && e.seq > seed ? [Number(e.data.turn)] : [],
  );
}

/** Two open items and a finished one, in words no summary would keep by chance. */
const LIST =
  'Call the mcp__dsh__todo_write tool exactly once with these todos: content "OPEN-ONE feed the 3rd heron" status in_progress; content "DONE-TWO paint the gate" status completed; content "OPEN-THREE post 冬 card" status pending.';

const LIST_DONE =
  "Call the mcp__dsh__todo_write tool exactly once with the same three todos, every one of them with status completed. Then reply with exactly: OK";

const OPEN_ITEMS = [
  "- [in_progress] OPEN-ONE feed the 3rd heron",
  "- [pending] OPEN-THREE post 冬 card",
].join("\n");

/** For each compaction in a Claude transcript, in order, the task lists that follow it. */
function listsAfter(rows: Array<CliRow>): Array<Array<string>> {
  const out: Array<Array<string>> = [];

  for (const r of rows) {
    if (r.subtype === "compact_boundary") {
      out.push([]);
    }

    const content = r.type === "attachment" ? r.attachment?.content : undefined;

    for (const text of Array.isArray(content) ? content : []) {
      if (typeof text === "string" && text.startsWith(LIST_NOTE_HEAD)) {
        out.at(-1)?.push(text);
      }
    }
  }

  return out;
}

/** Whether a list note holds the open items word for word and not the finished one. */
const holdsOpen = (note: string | undefined) =>
  note?.includes(OPEN_ITEMS) === true && !note.includes("DONE-TWO");

/** For each compaction in a Claude transcript, how often the first request after it
 *  carries the task list, as far as the CLI logs what it sends. */
function listsSent(rows: Array<CliRow>): Array<number> {
  const blobs = new Map(rows.map((r) => [r.hash, r]));

  return rows.flatMap((boundary, at) => {
    if (boundary.subtype !== "compact_boundary") {
      return [];
    }

    const request = rows.find((r, i) => i > at && r.type === "api-request");
    const sent = JSON.stringify((request?.tail ?? []).map((h) => blobs.get(h)));

    return [sent.split(LIST_NOTE_HEAD).length - 1];
  });
}

/** Claude Code's own subagent tools: kept from the CLI so the model spawns dsh's children. */
const OWN_AGENTS = ["Agent", "Task", "SendMessage"];

/** s7 and s8: a forked child (a subagent, or a team member) crosses the threshold in its own turn,
 *  reading two files; `wake` sends it a second one. Its parent holds MEDIUM, under the threshold,
 *  so the child starts below it. */
function childScenario(
  name: string,
  spawnText: string,
  wakeText: string,
  bundles: Array<string> = [],
): Scenario {
  return {
    name,
    ratio: 0.4,
    bridge: true,
    bundles,
    disallow: OWN_AGENTS,
    // The child crosses by reading two files whole; a box's context-mode hook refused a large Read
    // and the child peaked at 62,037 (2026-12-03). Isolate keeps the plugin's own MCP bridge.
    isolate: true,
    oneProcess: false,
    steps: async ({ prompt, home, sessionId }) => {
      await prompt(`${MEDIUM}Reply with exactly: OK`);
      await prompt(spawnText);

      const ownTurnEnded = (n: number) => () => {
        const child = childOf(sessionLogs(home), sessionId)?.[1] ?? [];
        const own = ownTurns(child)[n];

        return own !== undefined && turnEnd(child, own) !== undefined;
      };

      await waitFor(ownTurnEnded(0), 300_000);
      // Give dsh's settlement and the parent's notice a moment to land in the logs.
      await sleep(10_000);

      // dsh's tool-result pruner can meet its stale figure for a turn first (the child crossed by
      // reading files), so a second wake gives the compaction its turn.
      for (const n of [1, 2]) {
        await prompt(wakeText);
        await waitFor(ownTurnEnded(n), 300_000);

        if (compactions(childOf(sessionLogs(home), sessionId)?.[1] ?? []).length > 0) {
          break;
        }
      }
    },
    verify: (v) => {
      const entry = childOf(v.logs, v.sessionId);

      if (!entry) {
        return unmet(`${name} child`, "no child session of the parent");
      }

      const [childId, child] = entry;
      const childLog = routeLog(v.state, childId);
      const [own1, ...woken] = ownTurns(child);

      if (own1 === undefined) {
        return unmet(`${name} child ran`, "the child ran no turn");
      }

      if (peak(child, own1) < v.threshold) {
        return unmet(`${name} child crossing`, `its first turn peaked at ${peak(child, own1)}`);
      }

      const all = compactions(child);
      const end1 = turnEnd(child, own1);
      check(
        `${name} nothing ran on the child in or after its first turn`,
        all.every((c) => c.turn !== null && c.turn !== own1 && c.seq > (end1?.seq ?? 0)),
        shown(all),
      );

      const notice = v.events.find(
        (e) => sourceKind(e) === "subagent-settled" && e.time >= (end1?.time ?? 0),
      );

      const lag = notice ? notice.time - (end1?.time ?? 0) : Infinity;
      check(`${name} the parent heard at once`, lag < 15_000, `${lag} ms after the child's turn`);
      const at = all[0]?.turn;

      if (woken.length === 0) {
        return unmet(
          `${name} child woken`,
          "no message reached the child: this dsh may not load tool-subagent-control's send_message",
        );
      }

      if (at === undefined || at === null) {
        return unmet(`${name} child compacted`, `no compaction in ${woken.length} woken turns`);
      }

      check(
        `${name} compacted at a woken turn's start`,
        woken.slice(0, 2).includes(at),
        shown(all),
      );
      turnStartCompaction(name, v, { id: childId, events: child, log: childLog }, at);

      return undefined;
    },
  };
}

/** The `kind` of a message's source, for a user/message event. */
function sourceKind(e: Event): string | undefined {
  if (e.type !== "user/message") {
    return undefined;
  }

  // A user/message payload; the source kind is read as a string or left out.
  const { message } = e.data;
  const source = e.data.source ?? (isRecord(message) ? message.source : undefined);

  return isRecord(source) && typeof source.kind === "string" ? source.kind : undefined;
}

/** Ten reads in a row, enough for Claude Code to compact on its own on the way. */
const READ_IN_PIECES =
  "Read part1.txt, then part2.txt, in the current directory with your Read tool, 300 lines per call (limit 300, offset 1, 301, 601, 901, 1201), one call at a time, each after the last one answered: ten calls. Do not stop in between.";

/** What a turn whose tail could not be kept does about it, so the check sees the tool used. */
const THEN_RECALL =
  "If at any point a message says that newest messages did not stay word for word, call the mcp__dsh__compact_recall tool exactly once with limit 2000 (load it with ToolSearch first if needed) and then go on. When all ten reads are done, reply with exactly: DONE-AFTER-AUTO";

/** The checks s17 and s18 share: Claude Code compacted in the turn, was left running for `reason`,
 *  the model was told once per compaction and read the missing messages back, and the turn finished. */
function wentOnWithout(name: string, v: Verify, reason: string): void {
  const rows = cliRows(v.cwd, v.sessionId);

  if (!rows.some((r) => r.subtype === "compact_boundary")) {
    return unmet(`${name} Claude Code compacted`, v.log.join(" | ") || "no compaction");
  }

  const text = rows.map((r) => JSON.stringify(r));
  const told = count(v.log, `the model is told: ${reason}`);
  check(`${name} the CLI was kept`, count(v.log, "started again") === 0, v.log.join(" | "));
  check(`${name} the model was told`, told > 0, v.log.join(" | "));
  check(
    `${name} the notice reached Claude`,
    text.some((r) => r.includes("should have stayed word for word") && r.includes(reason)),
    "no row carries it",
  );
  check(
    `${name} the missing messages were read back`,
    text.some((r) => /messages from before the last compaction were not kept/.test(r)),
    "no compact_recall result",
  );
  check(
    `${name} the turn finished its task`,
    v.events.some(
      (e) => e.type === "assistant/message" && JSON.stringify(e.data).includes("DONE-AFTER-AUTO"),
    ),
    "no assistant message says it",
  );

  return undefined;
}

const SCENARIOS: Array<Scenario> = [
  {
    name: "s1",
    ratio: 0.4,
    steps: async ({ prompt }) => {
      await prompt(BIG_OK);

      for (let i = 0; i < 2; i++) {
        await prompt(OK);
      }
    },
    verify: (v) => {
      // A turn that never opened reads as -1, which matches no turn.
      const [t1, t2 = -1] = turnsOf(v.events);

      if (peak(v.events, t1) < v.threshold) {
        return unmet("s1 crossing", `turn 1 peaked at ${peak(v.events, t1)}`);
      }

      turnStartCompaction("s1", v, { id: v.sessionId, events: v.events, log: v.log }, t2);

      return undefined;
    },
  },
  {
    name: "s2",
    ratio: 0.4,
    bridge: true,
    steps: async ({ prompt, state, sessionId }) => {
      await prompt(OK);
      await prompt(
        `${BIG}Call the mcp__dsh__job_list tool exactly once. Then reply with exactly: OK`,
      );
      await waitFor(() => count(routeLog(state, sessionId), "ran /compact") > 0, 300_000);
      await prompt(OK);
    },
    verify: (v) => {
      // A turn that never opened reads as -1, which matches no turn.
      const [t1, t2 = -1, t3 = -1] = turnsOf(v.events);
      const steps2 = promptsByTurn(v.events).get(t2) ?? [];

      if (peak(v.events, t1) >= v.threshold) {
        return unmet("s2 start below", `turn 1 already at ${peak(v.events, t1)}`);
      }

      if (steps2.length < 2 || (steps2[0] ?? 0) < v.threshold) {
        return unmet("s2 mid-turn crossing", `turn 2 steps reported ${steps2.join(",")}`);
      }

      const all = compactions(v.events);
      const end2 = turnEnd(v.events, t2)?.seq ?? Infinity;
      const idle = all.filter((c) => c.turn === null && c.seq > end2);
      check(
        "s2 refused mid-turn and owed",
        all.some((c) => c.turn === t2 && c.error?.includes("mid-turn")) &&
          count(v.log, "owed until idle") > 0,
        v.log.join(" | "),
      );
      check(
        "s2 compacted once idle",
        idle.length === 1 && count(v.log, "ran /compact") === 1,
        shown(all),
      );
      check(
        "s2 dsh holds the CLI's summary",
        idle[0]?.error === undefined &&
          idle[0]?.summary?.trim() === cliSummary(v.cwd, v.sessionId)?.trim(),
        shown(all),
      );
      check("s2 no one-shot", count(v.log, "one-shot") === 0, "");
      check(
        "s2 turn 3 compacts nothing",
        !all.some((c) => c.turn === t3 && c.error === undefined),
        shown(all),
      );
      const after = promptsByTurn(v.events).get(t3) ?? [];
      check(
        "s2 the CLI's prompt is compacted",
        after.every((p) => p < v.threshold),
        after.join(","),
      );

      return undefined;
    },
  },
  {
    name: "s3",
    ratio: 0.4,
    // A 100,000-token auto-compact window puts Claude Code's threshold near 67,000 (the window less
    // its output and summary reserves): under dsh's 80,000, over what it keeps after compacting.
    // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE did not take on 2.1.316 under stream-json.
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    // The files have to reach the context whole. A box's own Claude Code plugin can stop that:
    // context-mode's hook refuses a large Read and the model summarizes through its tool instead,
    // so turn 1 peaked at 43,691 and the CLI never compacted (2026-12-03).
    isolate: true,
    steps: async ({ prompt, state, sessionId }) => {
      await prompt(`${READ_ALL} Then reply with only the last line of part3.txt.`);
      await waitFor(() => count(routeLog(state, sessionId), "reused") > 0, 120_000);
      await prompt(OK);
    },
    verify: (v) => {
      const cli = cliSummary(v.cwd, v.sessionId);

      if (cli === undefined || count(v.log, "ran /compact") > 0) {
        return unmet(
          "s3 Claude Code compacted first",
          `dsh's threshold came first or nothing compacted: ${v.log.join(" | ") || "no compaction"}`,
        );
      }

      const all = compactions(v.events);
      const idle = all.filter((c) => c.turn === null && c.error === undefined);
      check("s3 reused the CLI's own compaction", count(v.log, "reused") > 0, v.log.join(" | "));
      check(
        "s3 dsh holds the CLI's summary",
        idle.length === 1 && idle[0]?.summary?.trim() === cli.trim(),
        shown(all),
      );
      check(
        "s3 dsh's own check never fired",
        all.every((c) => c.turn === null),
        "",
      );
      check("s3 no one-shot", count(v.log, "one-shot") === 0, "");

      return undefined;
    },
  },
  {
    name: "s4",
    ratio: 0.4,
    // Sonnet runs on a 1M window, where 0.4 would be 400,000. A switch is priced from dsh's own
    // estimate of the history (about 72,000 here), not the CLI's reported usage, so 0.05 (50,000)
    // is what puts the switch past Sonnet's threshold, as in s6.
    targets: [{ provider: "claude-code", model: SONNET, ratio: 0.05 }],
    oneProcess: false,
    steps: async ({ prompt, switchTo }) => {
      await prompt(BIG_OK);
      await switchTo("claude-code", SONNET);
      await prompt(OK);
    },
    verify: (v) => {
      // A turn that never opened reads as -1, which matches no turn.
      const [t1, t2 = -1] = turnsOf(v.events);

      if (peak(v.events, t1) < v.threshold) {
        return unmet("s4 crossing", `turn 1 peaked at ${peak(v.events, t1)}`);
      }

      const all = compactions(v.events);
      check("s4 the switched turn completed", v.ends[1] === "end_turn", v.ends.join(" | "));
      check(
        "s4 it ran on sonnet",
        modelsIn(v.events, t2).includes(SONNET),
        modelsIn(v.events, t2).join(","),
      );
      check("s4 one /compact on the CLI", count(v.log, "ran /compact") === 1, v.log.join(" | "));
      // A second ask in the same check meets a pick still pending: the one-shot keeps a switch
      // from failing on a refused compaction.
      check(
        "s4 nothing refused while a pick waits",
        count(v.log, "refused") === 0 &&
          v.log.every((l) => !l.includes("one-shot") || l.includes("model switch pending")),
        v.log.join(" | "),
      );
      check(
        "s4 compacted at turn 2's start",
        all.some((c) => c.turn === t2),
        shown(all),
      );

      return undefined;
    },
  },
  {
    name: "s5",
    ratio: 0.4,
    // deepseek-flash runs on a 1,048,576 window: 0.05 puts its threshold at 52,428, under dsh's
    // estimate of the history, so the switch has a compaction ahead of its request.
    targets: [{ provider: "deepseek-official", model: "deepseek-flash", ratio: 0.05 }],
    // Lists deepseek-flash among the models; its own request then fails on the key, after the
    // compaction this scenario is about.
    env: { DEEPSEEK_API_KEY: "sk-dummy-for-the-live-check" },
    steps: async ({ prompt, switchTo }) => {
      await prompt(BIG_OK);
      await switchTo("deepseek-official", "deepseek-flash");
      await prompt(OK);
    },
    verify: (v) => {
      const [t1] = turnsOf(v.events);

      if (peak(v.events, t1) < v.threshold) {
        return unmet("s5 crossing", `turn 1 peaked at ${peak(v.events, t1)}`);
      }

      if (v.log.length === 0) {
        return unmet("s5 compaction asked for", "dsh asked for none");
      }

      check("s5 nothing refused", count(v.log, "refused") === 0, v.log.join(" | "));
      check("s5 at most one /compact", count(v.log, "ran /compact") <= 1, v.log.join(" | "));
      check(
        "s5 the switch did not fail on compaction",
        !/Cannot switch|compaction failed/.test(v.ends[1] ?? ""),
        v.ends.join(" | "),
      );

      // The plugin sees a switch by the `model/selection` dsh writes for a pick, which DSH Desktop's
      // model picker does. An ACP client's pick lives in the bridge until the next request, so the
      // compaction ahead of it reads as one on Claude.
      if (!v.events.some((e) => e.type === "model/selection")) {
        return unmet(
          "s5 the one-shot summarizer answered",
          `the ACP pick wrote no model/selection, so the switch was not visible: ${v.log.join(" | ")}`,
        );
      }

      check(
        "s5 the one-shot summarizer answered",
        count(v.log, "one-shot, switching to deepseek-official") > 0 &&
          count(v.log, "ran /compact") === 0,
        v.log.join(" | "),
      );

      return undefined;
    },
  },
  {
    name: "s6",
    // 0.9 caps at 134,464: a prompt carrying BIG stays under it, so the turn's own check passes.
    // Sonnet's threshold, 50,000 on its 1M window, is crossed only by pricing the switch.
    ratio: 0.9,
    targets: [{ provider: "claude-code", model: SONNET, ratio: 0.05 }],
    oneProcess: false,
    steps: async ({ prompt, switchTo }) => {
      await prompt(BIG_OK);
      await switchTo("claude-code", SONNET);
      await prompt(OK);
    },
    verify: (v) => {
      // A turn that never opened reads as -1, which matches no turn.
      const [, t2 = -1] = turnsOf(v.events);
      check("s6 the switched turn completed", v.ends[1] === "end_turn", v.ends.join(" | "));
      check(
        "s6 it ran on sonnet",
        modelsIn(v.events, t2).includes(SONNET),
        modelsIn(v.events, t2).join(","),
      );

      if (v.log.length === 0) {
        return unmet("s6 compaction at the switch", "dsh priced no switch: rc.5 has no such hook");
      }

      check("s6 one /compact on the CLI", count(v.log, "ran /compact") === 1, v.log.join(" | "));
      check("s6 nothing refused", count(v.log, "refused") === 0, v.log.join(" | "));

      return undefined;
    },
  },
  childScenario(
    "s7",
    'Call the mcp__dsh__subagent_fork tool exactly once with description "fork check" and prompt "Use your Read tool to read part1.txt and part2.txt in the current directory, each in full. Then reply with exactly: DONE". Do not wait for it and call no other tool. Then reply with exactly: OK',
    'Call the mcp__dsh__send_message tool exactly once: agent_id is the id of the subagent you forked, message is "Reply with exactly: AGAIN". Call no other tool. Then reply with exactly: OK',
  ),
  childScenario(
    "s8",
    'Call the mcp__dsh__spawn_teammate tool exactly once with name "checker", description "compaction check", context "fork" and prompt "Use your Read tool to read part1.txt and part2.txt in the current directory, each in full. Then reply with exactly: DONE". Call no other tool. Then reply with exactly: OK',
    'Call the mcp__dsh__send_message tool exactly once with target "checker" and message "Reply with exactly: AGAIN". Call no other tool. Then reply with exactly: OK',
    [TEAM_BUNDLE],
  ),
  {
    // A forked subagent calls `compact` in the middle of its task, with `subagentCompactNow` on: the
    // CLI is interrupted, runs /compact with the kept text, and the same turn finishes the task.
    name: "s11",
    ratio: 0.9,
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    plugin: ["subagentCompactNow: true"],
    open: true,
    oneProcess: false,
    steps: async ({ prompt, home, sessionId }) => {
      await prompt(`${MEDIUM}Reply with exactly: OK`);
      await prompt(
        'Call the mcp__dsh__subagent_fork tool exactly once with description "compact check" and prompt "First call the mcp__dsh__todo_write tool exactly once with one todo: content OPEN-CHILD count the herons, status in_progress. Then use your Read tool to read part1.txt in the current directory in full. Then call the mcp__dsh__compact tool exactly once with keep set to the exact text KEEP-MARKER-7431 and tail short. After it answers, reply with exactly: DONE-AFTER-COMPACT". Do not wait for it and call no other tool. Then reply with exactly: OK',
      );
      await waitFor(() => {
        const child = childOf(sessionLogs(home), sessionId)?.[1] ?? [];
        const own = ownTurns(child)[0];

        return own !== undefined && turnEnd(child, own) !== undefined;
      }, 300_000);
      await sleep(5000);
    },
    verify: (v) => {
      const entry = childOf(v.logs, v.sessionId);

      if (!entry) {
        return unmet("s11 child", "no child session of the parent");
      }

      const [childId, child] = entry;
      const [own1, ...rest] = ownTurns(child);

      if (own1 === undefined) {
        return unmet("s11 child ran", "the child ran no turn");
      }

      const log = routeLog(v.state, childId);
      const asked = count(log, "compacts at its next step");
      check("s11 the child asked to compact", asked === 1, log.join(" | "));
      const ran = count(log, "ran /compact inside the subagent's turn");
      check("s11 /compact ran inside the child's turn", ran === 1, log.join(" | "));
      check(
        "s11 the request, not the backstop, made it",
        count(log, '"trigger":"model"') === 1,
        log.join(" | "),
      );
      check(
        "s11 the tail was kept before the task went on",
        count(log, "verbatim tail kept") === 1 && count(log, "started again inside the turn") === 1,
        log.join(" | "),
      );
      check(
        "s11 a kept tail brings no notice",
        count(log, "the model is told") === 0,
        log.join(" | "),
      );
      check(
        "s11 the task went on in the same turn",
        rest.length === 0,
        `${rest.length} more turns`,
      );

      const said = child.some(
        (e) =>
          e.type === "assistant/message" && JSON.stringify(e.data).includes("DONE-AFTER-COMPACT"),
      );

      check(
        "s11 the child finished the task after compacting",
        said,
        "no assistant message says it",
      );

      const rows = cliRows(v.cwd, childId);
      const boundaries = rows.filter((r) => r.subtype === "compact_boundary");
      check(
        "s11 the CLI compacted once",
        boundaries.length === 1,
        `${boundaries.length} boundaries`,
      );
      check(
        "s11 the kept text came back after the summary",
        rows.some((r) => JSON.stringify(r).includes("KEEP-MARKER-7431") && r.type === "user"),
        "no user row carries the marker",
      );
      const lists = listsAfter(rows);
      check(
        "s11 the child's open item came back once",
        lists.flat().length === 1 &&
          lists[0]?.[0]?.includes("OPEN-CHILD count the herons") === true,
        JSON.stringify(lists),
      );

      return undefined;
    },
  },
  {
    name: "s15",
    ratio: 0.7,
    retain: 15_000,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    plugin: ["subagentCompactNow: true"],
    open: true,
    oneProcess: false,
    steps: async ({ prompt, home, sessionId }) => {
      await prompt(
        `Call the mcp__dsh__subagent_fork tool exactly once with description "auto compact check" and prompt "Read part1.txt, then part2.txt, in the current directory with your Read tool, 300 lines per call (limit 300, offset 1, 301, 601, 901, 1201), one call at a time, each after the last one answered: ten calls. Do not stop in between. Then reply with exactly: DONE-AFTER-AUTO". Do not wait for it and call no other tool. Then reply with exactly: OK`,
      );
      await waitFor(() => {
        const child = childOf(sessionLogs(home), sessionId)?.[1] ?? [];
        const own = ownTurns(child)[0];

        return own !== undefined && turnEnd(child, own) !== undefined;
      }, 300_000);
      await sleep(5000);
    },
    verify: (v) => {
      const entry = childOf(v.logs, v.sessionId);

      if (!entry) {
        return unmet("s15 child", "no child session of the parent");
      }

      const [childId, child] = entry;
      const log = routeLog(v.state, childId);

      if (count(log, '"trigger":"worker-auto"') === 0) {
        return unmet("s15 Claude Code compacted the child", log.join(" | ") || "no compaction");
      }

      check(
        "s15 the tail was put back inside the turn",
        count(log, "verbatim tail kept") > 0 && count(log, "started again inside the turn") > 0,
        log.join(" | "),
      );
      check(
        "s15 the same turn finished the task",
        ownTurns(child).length === 1 &&
          child.some(
            (e) =>
              e.type === "assistant/message" && JSON.stringify(e.data).includes("DONE-AFTER-AUTO"),
          ),
        `${ownTurns(child).length} turns`,
      );

      return undefined;
    },
  },
  {
    name: "s16",
    ratio: 0.7,
    retain: 15_000,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    open: true,
    oneProcess: false,
    steps: async ({ prompt }) => {
      await prompt(OK);
      await prompt(`${READ_IN_PIECES} Then reply with exactly: DONE-AFTER-AUTO`);
    },
    verify: (v) => {
      const rows = cliRows(v.cwd, v.sessionId);

      if (!rows.some((r) => r.subtype === "compact_boundary")) {
        return unmet("s16 Claude Code compacted", v.log.join(" | ") || "no compaction");
      }

      check(
        "s16 the tail was put back inside the turn",
        count(v.log, "verbatim tail kept") > 0 && count(v.log, "started again inside the turn") > 0,
        v.log.join(" | "),
      );
      check(
        "s16 the same turn finished the task",
        ownTurns(v.events).length === 2 &&
          v.events.some(
            (e) =>
              e.type === "assistant/message" && JSON.stringify(e.data).includes("DONE-AFTER-AUTO"),
          ),
        `${ownTurns(v.events).length} turns`,
      );

      return undefined;
    },
  },
  {
    name: "s17",
    ratio: 0.7,
    retain: 15_000,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    open: true,
    oneProcess: false,
    steps: async ({ prompt, state }) => {
      // The first turns settle the process; then no further one would find room.
      await prompt(OK);
      await prompt(OK);
      writeFileSync(
        join(state, "hints.json"),
        JSON.stringify({ [MEMORY_HINTS.on]: true, [MEMORY_HINTS.childMb]: 100_000_000 }),
      );
      await prompt(`${READ_IN_PIECES} ${THEN_RECALL}`);
    },
    verify: (v) => wentOnWithout("s17", v, "there is too little free memory"),
  },
  {
    name: "s18",
    ratio: 0.7,
    retain: 15_000,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    open: true,
    oneProcess: false,
    steps: async ({ prompt }) => {
      await prompt(OK);
      await prompt(
        `First run the command sleep 900 with your built-in Bash tool (not mcp__dsh__bash) and run_in_background true, once. It is meant to keep running: do not wait for it or stop it. Then: ${READ_IN_PIECES} ${THEN_RECALL}`,
      );
    },
    verify: (v) => wentOnWithout("s18", v, "a background task is running"),
  },
  {
    name: "s19",
    ratio: 0.7,
    retain: 2000,
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    disallow: OWN_AGENTS,
    isolate: true,
    plugin: ["compactTailCap: 0.02"],
    open: true,
    oneProcess: false,
    steps: async ({ prompt }) => {
      await prompt(
        `${READ_IN_PIECES} When all ten are done, call the mcp__dsh__compact_recall tool once with limit 1000. Then reply with exactly: DONE-AFTER-AUTO`,
      );
    },
    verify: (v) => {
      const rows = cliRows(v.cwd, v.sessionId);
      const copies = rows.filter((r) => r.trimmedCopy === true);
      const text = rows.map((r) => JSON.stringify(r));
      check("s19 a result was trimmed", count(v.log, "1 trimmed") > 0, v.log.join(" | "));
      check(
        "s19 beside its whole row",
        copies.length > 0 &&
          copies.every((c) => rows.some((r) => r.uuid === c.uuid && r.trimmedCopy !== true)),
        `${copies.length} copies`,
      );
      check(
        "s19 Claude went on from it",
        count(v.log, "started again inside the turn") > 0 &&
          v.events.some(
            (e) =>
              e.type === "assistant/message" && JSON.stringify(e.data).includes("DONE-AFTER-AUTO"),
          ),
        "no assistant message says it",
      );
      check(
        "s19 the whole result was read back",
        text.some((r) => /messages from before the last compaction were not kept/.test(r)),
        "no compact_recall result",
      );

      return undefined;
    },
  },
  {
    name: "s12",
    ratio: 0.4,
    // As in s3: Claude Code's own threshold comes first, inside the turn that reads the files.
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
    bridge: true,
    isolate: true,
    disallow: OWN_AGENTS,
    open: true,
    // The first turn teaches the plugin the smaller window, which moves the compaction percentage in
    // the CLI's settings, so the second turn starts a new process.
    oneProcess: false,
    steps: async ({ prompt, state, sessionId }) => {
      await prompt(`${LIST} Then reply with exactly: OK`);
      await prompt(`${READ_ALL} Then reply with only the last line of part3.txt.`);
      await waitFor(() => count(routeLog(state, sessionId), "reused") > 0, 120_000);
      await prompt(OK);
    },
    verify: (v) => {
      const rows = cliRows(v.cwd, v.sessionId);
      const lists = listsAfter(rows);

      if (lists.length === 0 || count(v.log, "ran /compact") > 0) {
        return unmet("s12 Claude Code compacted first", v.log.join(" | ") || "no compaction");
      }

      check(
        "s12 every compaction is followed by the open items, once",
        lists.every((l) => l.length === 1 && holdsOpen(l[0])),
        JSON.stringify(lists),
      );
      const at = rows.findIndex((r) => r.subtype === "compact_boundary");
      const next = rows.findIndex((r, i) => i > at && r.type === "assistant");
      const back = rows.findIndex((r) => JSON.stringify(r).includes(LIST_NOTE_HEAD));
      check(
        "s12 before the turn's next reply",
        back > at && (next < 0 || back < next),
        `boundary ${at}, list ${back}, reply ${next}`,
      );
      const sent = listsSent(rows);
      check(
        "s12 the first request after each compaction carries it once",
        sent.every((n) => n === 1),
        sent.join(","),
      );

      return undefined;
    },
  },
  {
    name: "s13",
    ratio: 0.9,
    bridge: true,
    isolate: true,
    disallow: OWN_AGENTS,
    open: true,
    oneProcess: false,
    steps: async ({ prompt, state, sessionId }) => {
      const compact = async (n: number) => {
        await prompt(
          `Call the mcp__dsh__compact tool exactly once with keep set to the exact text KEEP-MARKER-${n} and tail short. Then reply with exactly: OK`,
        );
        await waitFor(() => count(routeLog(state, sessionId), "ran /compact") >= n, 120_000);
        await sleep(5000);
      };

      await prompt(`${LIST} Then reply with exactly: OK`);
      await prompt(`${BIG}Reply with exactly: OK`);
      await compact(1);
      await prompt(LIST_DONE);
      await prompt(`${MEDIUM}Reply with exactly: OK`);
      await compact(2);
      await prompt(OK);
    },
    verify: (v) => {
      const lists = listsAfter(cliRows(v.cwd, v.sessionId));

      if (lists.length !== 2) {
        return unmet("s13 compacted twice", `${lists.length} compactions: ${v.log.join(" | ")}`);
      }

      check(
        "s13 the open items came back once",
        lists[0]?.length === 1 && holdsOpen(lists[0][0]),
        JSON.stringify(lists[0]),
      );
      check(
        "s13 the kept text came back too",
        v.events.some(
          (e) => e.type === "user/message" && JSON.stringify(e.data).includes("KEEP-MARKER-1"),
        ),
        "no user message carries it",
      );
      check("s13 a finished list stays away", lists[1]?.length === 0, JSON.stringify(lists[1]));

      return undefined;
    },
  },
  {
    // The request on the other route fails on its key, after dsh logged what it was to carry.
    name: "s14",
    ratio: 0.4,
    targets: [{ provider: "deepseek-official", model: "deepseek-flash", ratio: 0.05 }],
    env: { DEEPSEEK_API_KEY: "sk-dummy-for-the-live-check" },
    bridge: true,
    isolate: true,
    disallow: OWN_AGENTS,
    open: true,
    steps: async ({ prompt, switchTo }) => {
      // The log goes in the older turn: a kept newest turn that alone passes the threshold leaves
      // the compaction nothing it can shrink, and dsh refuses the switch.
      await prompt(`${BIG}${LIST} Then reply with exactly: OK`);
      await prompt(OK);
      await switchTo("deepseek-official", "deepseek-flash");
      await prompt(OK);
      await prompt(OK);
    },
    verify: (v) => {
      const done = v.events.findLast((e) => e.type === "compaction/summary");

      if (!done) {
        return unmet("s14 compacted", shown(compactions(v.events)));
      }

      const notes = v.events.filter(
        (e) => e.type === "user/message" && JSON.stringify(e.data).includes(LIST_NOTE_HEAD),
      );

      const text = notes[0]?.data.content;
      check(
        "s14 the switched request carries the open items, once in two turns",
        notes.length === 1 &&
          (notes[0]?.seq ?? 0) > done.seq &&
          holdsOpen(
            Array.isArray(text) && isRecord(text[0]) && typeof text[0].text === "string"
              ? text[0].text
              : undefined,
          ),
        JSON.stringify(notes.map((e) => ({ seq: e.seq, content: e.data.content }))),
      );

      return undefined;
    },
  },
  {
    // A forked child inherits a parent past the threshold: dsh compacts that history before the
    // child's first request, when it has no CLI to compact, so the one-shot summarizer answers and
    // the child's CLI starts from the summary.
    name: "s9",
    ratio: 0.4,
    bridge: true,
    disallow: OWN_AGENTS,
    oneProcess: false,
    steps: async ({ prompt, home, sessionId }) => {
      await prompt(BIG_OK);
      await prompt(
        'Call the mcp__dsh__subagent_fork tool exactly once with description "fork check" and prompt "Reply with exactly: DONE". Do not wait for it and call no other tool. Then reply with exactly: OK',
      );
      await waitFor(() => {
        const child = childOf(sessionLogs(home), sessionId)?.[1] ?? [];
        const own = ownTurns(child)[0];

        return own !== undefined && turnEnd(child, own) !== undefined;
      }, 300_000);
    },
    verify: (v) => {
      const entry = childOf(v.logs, v.sessionId);

      if (!entry) {
        return unmet("s9 child", "no child session of the parent");
      }

      const [childId, child] = entry;
      const childLog = routeLog(v.state, childId);
      const [own1] = ownTurns(child);

      if (own1 === undefined) {
        return unmet("s9 child ran", "the child ran no turn");
      }

      const all = compactions(child);
      check(
        "s9 the inherited history was compacted at the child's first turn",
        all.some((c) => c.turn === own1 && c.error === undefined),
        shown(all),
      );
      check(
        "s9 by the one-shot summarizer, with no CLI yet",
        count(childLog, "one-shot, no live process or turn on record") > 0 &&
          count(childLog, "ran /compact") === 0,
        childLog.join(" | "),
      );
      const after = promptsByTurn(child).get(own1) ?? [];
      check(
        "s9 the child's CLI started from the summary",
        after.length > 0 && after.every((p) => p < v.threshold),
        after.join(","),
      );

      return undefined;
    },
  },
  {
    name: "s10",
    // A typed /compact runs Claude Code's own inside a turn; the kept rows are added at the next
    // turn's start. dsh's threshold stays out of the way.
    ratio: 0.9,
    retain: 20_000,
    steps: async ({ prompt }) => {
      await prompt(OK);
      await prompt(POEM);
      await prompt(CODEWORD);
      await prompt("/compact");
      await prompt(RECALL);
    },
    verify: (v) => {
      check(
        "s10 kept a verbatim tail",
        count(v.log, "verbatim tail kept") === 1,
        v.log.join(" | "),
      );
      const rows = cliRows(v.cwd, v.sessionId);
      const boundary = rows.findLast((r) => r.subtype === "compact_boundary");

      if (!boundary) {
        return unmet("s10 compacted", "no compact_boundary in the Claude transcript");
      }

      const kept = boundary.compactMetadata?.preservedMessages?.uuids ?? [];
      const first = rows.find((r) => r.uuid === kept[0]);
      check(
        "s10 the kept rows start at the poem prompt",
        textBlocks(first).includes(POEM),
        `${kept.length} rows kept, first: ${textBlocks(first)[0]?.slice(0, 60)}`,
      );
      // The CLI logs each request's messages: the recall, the last request, must carry the poem
      // prompt and the codeword prompt as messages of their own, word for word.
      const request = rows.findLast((r) => r.type === "api-request");

      if (!request) {
        return unmet("s10 request log", "this Claude Code writes no api-request rows");
      }

      const blobs = new Map(rows.map((r) => [r.hash, r]));
      const sent = (request.tail ?? []).flatMap((h) => textBlocks(blobs.get(h)));
      check(
        "s10 the next request carries the kept turns verbatim",
        sent.includes(POEM) && sent.includes(CODEWORD),
        `${sent.length} text blocks sent`,
      );

      return undefined;
    },
  },
];

/** One scenario in its own throwaway directories, cleaned up after, keepers and transcripts too. */
async function runScenario(s: Scenario) {
  // Short on purpose: the keeper's socket lives under the state dir, and macOS's tmpdir() is long
  // enough to push it past the 104-byte unix socket path limit.
  const root = mkdtempSync(
    join(process.platform === "win32" ? tmpdir() : "/tmp", `omc-${s.name}-`),
  );

  const home = join(root, "home");
  const state = join(root, "state");
  const cwd = join(root, "cwd");

  for (const d of [home, state, cwd]) {
    mkdirSync(d);
  }

  const realCwd = realpathSync(cwd);
  writeReading(realCwd);
  const env = { ...BASE_ENV, DSH_HOME: home, DSH_OMC_STATE_DIR: state, ...s.env };
  const threshold = Math.floor(Math.min(WINDOW * s.ratio, WINDOW - 65_536));
  console.log(`\n== ${s.name} (${root}), dsh threshold ${threshold}`);
  let acp: Acp | undefined;
  let sessionId = "";

  try {
    linkProfile(home, env, s.bundles ?? []);

    const patch = patchFile(
      root,
      s.ratio,
      s.targets ?? [],
      s.bridge ? await freePort() : undefined,
      s.disallow,
      s.retain,
      s.isolate,
      s.plugin,
      s.open,
    );

    acp = new Acp(env, patch, join(root, "dsh.stderr"));
    await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 120_000);
    // The plugin registers its adapter once the services it injects are up, a few seconds after
    // dsh answers `initialize`; until then dsh has no `claude-code` provider.
    const end = Date.now() + 60_000;

    while (!sessionId) {
      try {
        sessionId =
          (await acp.request("session/new", { cwd: realCwd, mcpServers: [] })).sessionId ?? "";

        if (!sessionId) {
          throw new Error("session/new answered no session id");
        }
      } catch (error) {
        if (Date.now() > end || !String(error).includes("no adapter registered")) {
          throw error;
        }

        await sleep(2000);
      }
    }

    const pids = new Set<number>();
    const ends: Array<string> = [];
    const client = acp;

    const prompt = async (text: string) => {
      const started = Date.now();
      let ended: string;

      try {
        const answer = await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        });

        ended = answer.stopReason ?? "";
      } catch (error) {
        ended = String(error);
      }

      ends.push(ended);

      for (const k of keeperPids(state)) {
        pids.add(k.claudePid);
      }

      const took = Math.round((Date.now() - started) / 1000);
      console.log(`   prompt done in ${took} s (${ended.slice(0, 80)}): ${text.slice(-60)}`);

      return ended;
    };

    const switchTo = async (provider: string, model: string) => {
      await client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: JSON.stringify([provider, model]),
      });
      console.log(`   picked ${provider}/${model}`);
    };

    await s.steps({ sessionId, state, home, prompt, switchTo });
    await acp.close();
    acp = undefined;
    // Keeping a verbatim tail ends the CLI once, so the next turn resumes with the kept rows.
    const respawns = count(routeLog(state, sessionId), "verbatim tail kept");

    if (s.oneProcess !== false) {
      check(
        `${s.name} one Claude process per verbatim tail kept`,
        pids.size === 1 + respawns,
        `claude pids ${[...pids].join(",")}, ${respawns} tails kept`,
      );
    }

    const logs = sessionLogs(home);
    s.verify({
      events: logs.get(sessionId) ?? [],
      logs,
      log: routeLog(state, sessionId),
      state,
      cwd: realCwd,
      sessionId,
      threshold,
      ends,
    });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);

    if (s.bundles?.length && /bundle|Cannot find|not found|ERR_MODULE/i.test(why)) {
      unmet(
        `${s.name} ran`,
        `this dsh does not ship ${s.bundles.join(", ")}: ${why.slice(0, 160)}`,
      );
    } else {
      check(`${s.name} ran`, false, `${why}; dsh stderr: ${join(root, "dsh.stderr")}`);
    }
  } finally {
    await acp?.close();
    const pids = keeperPids(state).flatMap((k) => [k.pid, k.claudePid]);

    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }

    // Claude writes its transcript as it exits, which would bring the project directory back.
    await waitFor(() => !pids.some(alive), 10_000);

    // The one-shot summarizer runs from the plugin's scratch directory, `aux` under its state dir.
    for (const dir of keep ? [] : [realCwd, join(realpathSync(state), "aux")]) {
      rmSync(join(homedir(), ".claude", "projects", projectDirName(dir)), {
        recursive: true,
        force: true,
      });
    }

    if (!keep) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const built = join(REPO, "lib", "server", "adapter", "class.js");

if (
  !existsSync(built) ||
  statSync(built).mtimeMs < statSync(join(REPO, "src", "adapter", "class.ts")).mtimeMs
) {
  console.error("lib/ is older than src/: run `bun run build` first, dsh loads lib/");
  process.exit(2);
}

console.log(`dsh: ${dshCommand.join(" ")}`);

for (const s of SCENARIOS) {
  if (!only || only.includes(s.name)) {
    await runScenario(s);
  }
}

console.log(`\n${failed} failed, ${inconclusive} inconclusive`);

process.exit(failed > 0 ? 1 : 0);

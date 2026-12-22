// Claude Code's own compaction (the one it runs mid-turn when the context fills) gets the plugin's
// part through hooks in the settings the plugin passes, since nothing else reaches it. Checked: the
// hooks are there for a session's process and not for side calls; the PreCompact hook prints the
// people, work and skills sections, then the stored keep text when there is one; the SessionStart hook puts
// that text back word for word once and removes it.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summaryInstructions } from "../compact-retain.js";
import { KEEP_INSTRUCTIONS_HEAD, keepFileOf, keepNote } from "../self-compact.js";
import { objectOf, parseJson } from "../test-context.js";
import { tempDir } from "../test-tmp.js";
import { COMPACT_HOOKS, buildArgs } from "./cli.js";
import { Config } from "./config.js";

const settingsOf = (args: Array<string>) => {
  const i = args.indexOf("--settings");

  return i === -1 ? undefined : objectOf(parseJson(args[i + 1] ?? ""));
};

const flags = new Set(["--settings", "--setting-sources", "--strict-mcp-config"]);

for (const isolate of [false, true]) {
  const settings = settingsOf(buildArgs({ model: "m", config: Config({ isolate }), flags }));
  assert.deepEqual(
    settings?.hooks,
    COMPACT_HOOKS,
    `a session's process carries the hooks (isolate ${isolate})`,
  );

  if (isolate) {
    assert.equal(settings.autoMemoryEnabled, false, "isolate's own settings stay");
  }
}

assert.equal(
  settingsOf(buildArgs({ model: "m", config: Config({}), flags, purpose: "session-title" }))?.hooks,
  undefined,
  "a side call runs no hook",
);

const pre = COMPACT_HOOKS.PreCompact[0];
const start = COMPACT_HOOKS.SessionStart[0];

assert.equal(pre?.matcher, "auto", "the manual /compact already passes the text as its argument");

assert.equal(start?.matcher, "compact");

/** Run a hook's command the way Claude Code does: through sh, its JSON input on stdin. */
const run = (command: string, input: { [key: string]: string }) =>
  execFileSync("sh", ["-c", command], { encoding: "utf8", input: JSON.stringify(input) });

const dir = tempDir("omc-compact-hooks-");

// A path with a space in it; Claude Code's own paths carry no quotes.
const transcript = join(dir, "my project", "claude-1.jsonl");
const keepFile = keepFileOf(transcript);

const input = {
  session_id: "claude-1",
  transcript_path: transcript,
  hook_event_name: "PreCompact",
};

execFileSync("mkdir", ["-p", join(dir, "my project")]);

assert.equal(
  run(pre?.hooks[0]?.command ?? "", input),
  summaryInstructions(),
  "no keep stored: the people, work and skills sections word for word",
);

assert.equal(run(start?.hooks[0]?.command ?? "", input), "", "nothing to put back");

const keep = 'Ana said: "先别发"\n- next: run the tests';

writeFileSync(keepFile, keep);

assert.equal(
  run(pre?.hooks[0]?.command ?? "", input),
  `${summaryInstructions()} ${KEEP_INSTRUCTIONS_HEAD} ${keep}`,
  "the stored text follows the sections",
);

assert.ok(existsSync(keepFile), "the summary hook leaves it for the put-back");

assert.equal(
  run(start?.hooks[0]?.command ?? "", { ...input, hook_event_name: "SessionStart" }),
  keepNote(keep),
  "put back word for word, in the note the plugin's own put-back uses",
);

assert.equal(existsSync(keepFile), false, "delivered once");

// Claude Code's JSON may be spaced; the path is still found.
writeFileSync(keepFile, "x");

assert.equal(
  execFileSync("sh", ["-c", start?.hooks[0]?.command ?? ""], {
    encoding: "utf8",
    input: `{ "session_id": "claude-1", "transcript_path": "${transcript}" }`,
  }),
  keepNote("x"),
);

console.log("compact hooks: ok");

// Claude Code compacts on its own at dsh's threshold. dsh asks for its compaction between steps,
// and a Claude Code mid-turn can only refuse, so a long turn (a subagent on one long job) ran past
// dsh's threshold to the CLI's own, about 97% of the window, paying for the whole context on every
// step.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeCodeAdapter, Config } from "../adapter.js";
import type { CompactionService } from "../dsh.js";
import { stateDir } from "../state.js";
import { fakePluginContext, objectOf, parseJson, userTurn } from "../test-context.js";
import { buildArgs, probeCli } from "./cli.js";
import { AUTOCOMPACT_PCT_ENV, cliCompactPct } from "./cli-compaction.js";

// dsh's threshold, resolved as `dsh-compaction-basic` does: min(window × ratio, window − headroom
// − output reservation), as a percentage of the window, rounded down.
const route = { provider: "claude-code", model: "claude-opus-5-5" };

assert.equal(cliCompactPct({ thresholdRatio: 0.25 }, route, 1_000_000, 32_000), 25);

assert.equal(cliCompactPct({}, route, 1_000_000, 32_000), 80, "dsh's own default, 80%");

assert.equal(
  cliCompactPct({}, route, 200_000, 32_000),
  51.2,
  "a small window: headroom and the output reservation decide",
);

// dsh 0.4 resolves `retainTail` and no longer deducts the output reservation.
const on04 = { thresholdRatio: 0.9, headroomTokens: 32_768, retainTail: false };

assert.equal(cliCompactPct(on04, route, 200_000, 32_000), 83.6, "window less headroom");

assert.equal(cliCompactPct(on04, route, 1_000_000, 128_000), 90);

assert.equal(cliCompactPct({ thresholdRatio: 0.333 }, route, 1_000_000), 33.3);

assert.equal(
  cliCompactPct(
    {
      thresholdRatio: 0.25,
      modelPolicies: [
        { ...route, thresholdRatio: 0.5 },
        { provider: "x", model: "y" },
      ],
    },
    route,
    1_000_000,
  ),
  50,
  "a policy for the exact route wins",
);

assert.equal(cliCompactPct({ auto: false, thresholdRatio: 0.25 }, route, 1_000_000), undefined);

assert.equal(cliCompactPct(undefined, route, 1_000_000), undefined, "no compaction service");

assert.equal(cliCompactPct({ thresholdRatio: 0.25 }, route, undefined), undefined, "no window");

assert.equal(cliCompactPct({ thresholdRatio: 1 }, route, 1_000_000, 0), 93.4);

assert.equal(cliCompactPct({ headroomTokens: 1_000_000 }, route, 1_000_000), undefined);

// The command line: the variable rides in `--settings`' `env`, which the CLI copies into its
// own environment at start (measured on 2.1.325), so a keeper and a box get it as a child does.
const settingsOf = (args: Array<string>) => {
  const at = args.indexOf("--settings");

  return at < 0 ? undefined : objectOf(parseJson(args[at + 1] ?? "{}"));
};

const flags = new Set(["--settings", "--input-format"]);
const base = { model: "claude-opus-5-5", config: Config({}), flags };

assert.deepEqual(settingsOf(buildArgs({ ...base, compactPct: 25 }))?.env, {
  [AUTOCOMPACT_PCT_ENV]: "25",
});

assert.ok(settingsOf(buildArgs({ ...base, compactPct: 25 }))?.hooks, "the hooks stay");

assert.equal(settingsOf(buildArgs(base))?.env, undefined, "none picked, none sent");

assert.deepEqual(
  settingsOf(buildArgs({ ...base, compactPct: 25, purpose: "session-title" })),
  { env: { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1" } },
  "a side call compacts nothing: only the title switch rides in its settings",
);

// A turn's preparation: dsh's threshold for the session's route lands on the command line and on
// the spec, so a changed threshold starts a new process on the session's next turn.
{
  const providerId = "claude-code-threshold";
  mkdirSync(stateDir(providerId), { recursive: true });
  writeFileSync(join(stateDir(providerId), "cli-models.json"), JSON.stringify([]));
  await probeCli(
    (_cmd, args, _opts, cb) =>
      cb(
        null,
        (args.at(-1) ?? "").includes("--help")
          ? "  --input-format <f>\n  --settings <s>\n"
          : "2.1.325\n",
      ),
    "claude",
  );
  let config: CompactionService["config"] = { thresholdRatio: 0.25, retainRatio: 0.1 };

  const compaction: CompactionService = {
    get config() {
      return config;
    },
    compactNow: async () => null,
  };

  const ctx = fakePluginContext({
    on() {},
    agents: { get: () => undefined },
    services: { compaction },
  });

  // The window comes from the picker's own rows, since the box a test runs in has no login for the
  // Models API to answer with one.
  const customModels = [{ model: "claude-opus-5-5", label: "Opus", contextWindow: 1_000_000 }];

  const a = new ClaudeCodeAdapter(
    ctx,
    Config({ providerId, dshTools: false, spawn: "node", customModels }),
  );

  a.stateDir = stateDir(providerId);

  const turn = () => a.prepare(userTurn("s-threshold", "hi", { model: "claude-opus-5-5" }));

  const first = await turn();
  assert.equal(first.spec.compactPct, 25, "dsh's 25% of the window");
  assert.equal(objectOf(settingsOf(first.args)?.env)[AUTOCOMPACT_PCT_ENV], "25");

  config = { thresholdRatio: 0.3, retainRatio: 0.1 };
  assert.equal((await turn()).spec.compactPct, 30, "a changed threshold changes the key");

  // Someone set the CLI's variable themselves: theirs stands.
  process.env[AUTOCOMPACT_PCT_ENV] = "60";
  const theirs = await turn();
  assert.equal(theirs.spec.compactPct, undefined);
  assert.equal(settingsOf(theirs.args)?.env, undefined);
  delete process.env[AUTOCOMPACT_PCT_ENV];

  // dsh compacting on its own off, or the plugin's dsh-driven compaction off: the CLI keeps its own.
  config = { auto: false, thresholdRatio: 0.25 };
  assert.equal((await turn()).spec.compactPct, undefined);
  config = { thresholdRatio: 0.25 };

  const off = new ClaudeCodeAdapter(
    ctx,
    Config({ providerId, dshTools: false, spawn: "node", cliCompaction: false }),
  );

  off.stateDir = stateDir(providerId);
  assert.equal(
    (await off.prepare(userTurn("s-off", "hi", { model: "claude-opus-5-5" }))).spec.compactPct,
    undefined,
  );
}

console.log("cli compact threshold ok");

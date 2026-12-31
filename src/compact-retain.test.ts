// The newest rows kept verbatim through Claude Code's `/compact`: the budget, the cut, and the
// boundary row that tells `--resume` to keep them.
import assert from "node:assert/strict";
import {
  compactInstructions,
  DEFAULT_RETAIN_RATIO,
  estimateTokens,
  retainBudget,
  summaryInstructions,
  widenPreserved,
  unkeptTail,
} from "./compact-retain.js";

// retainBudget: dsh's own resolution, of the whole window.
/** With the cap at the budget: nothing goes past it. */
const widen = (text: string, budget: number, cap = budget) => widenPreserved(text, { budget, cap });

const told = (text: string, budget: number) => compactInstructions(text, { budget, cap: budget });

const opus = { provider: "claude-code", model: "claude-opus-5" };

assert.equal(DEFAULT_RETAIN_RATIO, 0.16);

assert.equal(retainBudget(undefined, opus, 1_000_000), 160_000, "dsh's default 16%");

assert.equal(retainBudget({ retainRatio: 0.1 }, opus, 200_000), 20_000);

assert.equal(retainBudget({ retainTokens: 5000 }, opus, undefined), 5000, "tokens need no window");

assert.equal(retainBudget({ retainRatio: 0.1 }, opus, undefined), 0, "a ratio of no window");

assert.equal(retainBudget({}, undefined, 0), 0);

const policies = {
  retainTokens: 9000,
  modelPolicies: [
    { provider: "claude-code", model: "claude-opus-5", retainRatio: 0.05 },
    { provider: "claude-code", model: "claude-sonnet-5", retainTokens: 1234 },
  ],
};

assert.equal(
  retainBudget(policies, opus, 1_000_000),
  50_000,
  "a model's ratio beats global tokens",
);

assert.equal(retainBudget(policies, { ...opus, model: "claude-sonnet-5" }, 1_000_000), 1234);

assert.equal(retainBudget(policies, { ...opus, model: "claude-haiku-4-5" }, 200_000), 9000);

assert.equal(retainBudget({ retainTokens: 0 }, opus, 1_000_000), 0, "zero switches it off");

// dsh 0.4 resolves `retainTail`: on, the tail is sized as before; off, by the quote pair.
const quoting = { retainTail: false, retainRatio: 0.16, quoteRatio: 0.16, quoteTokens: 32_768 };

assert.equal(retainBudget(quoting, opus, 1_000_000), 32_768, "the absolute cap");

assert.equal(retainBudget(quoting, opus, 100_000), 16_000, "the share of a small window");

assert.equal(retainBudget({ ...quoting, quoteTokens: 0 }, opus, 1_000_000), 0, "no quote, no tail");

assert.equal(retainBudget({ ...quoting, retainTail: true }, opus, 1_000_000), 160_000);

assert.equal(
  retainBudget(
    {
      ...quoting,
      modelPolicies: [{ ...opus, retainTail: true, retainRatio: 0.08 }],
    },
    opus,
    1_000_000,
  ),
  80_000,
  "a model's own retainTail wins",
);

// estimateTokens: CJK costs about a token a character, ASCII about a quarter.
assert.equal(estimateTokens("abcdefgh"), 2);

assert.equal(estimateTokens("你好世界"), 4);

assert.equal(estimateTokens(""), 0);

/** A transcript written the way Claude Code writes one: a parent chain of rows. */
function transcript() {
  const rows: Array<Record<string, unknown>> = [];
  let parent: string | null = null;

  const add = (row: Record<string, unknown>) => {
    const uuid = `r${rows.length + 1}`;
    rows.push({ parentUuid: parent, isSidechain: false, cwd: "/w", sessionId: "c1", ...row, uuid });
    parent = uuid;

    return uuid;
  };

  const words = (label: string) => `${label} ${"lorem ipsum dolor ".repeat(20)}`;

  return {
    rows,
    leaf: () => parent,
    prompt: (label: string) =>
      add({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: words(label) }] },
      }),
    reply: (id: string, blocks: Array<object>) =>
      blocks.map((b) =>
        add({ type: "assistant", message: { id, role: "assistant", content: [b] } }),
      ),
    text: (label: string) => ({ type: "text", text: words(label) }),
    call: (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "ls" } }),
    result: (id: string, content = "out") =>
      add({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content }],
        },
      }),
    attach: () => add({ type: "attachment", attachment: { type: "date", text: "today" } }),
    snapshot: (chars: number) =>
      add({
        type: "attachment",
        attachment: { type: "prompt_snapshot", systemPrompt: ["s".repeat(chars)] },
      }),
    progress: () => add({ type: "progress", data: { tick: 1 } }),
    noise: () => rows.push({ type: "last-prompt", lastPrompt: "x" }),
    compact: (kept: Array<string>, anchor: string) => {
      const boundary = add({
        type: "system",
        subtype: "compact_boundary",
        logicalParentUuid: parent,
        compactMetadata: {
          trigger: "manual",
          preTokens: 1000,
          preservedSegment: { headUuid: kept[0], anchorUuid: anchor, tailUuid: kept.at(-1) },
          preservedMessages: { anchorUuid: anchor, uuids: kept, allUuids: kept },
        },
        level: "info",
      });

      rows.at(-1)!.parentUuid = null;
      parent = boundary;
      rows.push({
        parentUuid: boundary,
        uuid: anchor,
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: "the summary" },
      });
      parent = anchor;

      return boundary;
    },
    jsonl: () => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  };
}

const t = transcript();

t.prompt("p1");

t.reply("m1", [t.text("a1")]);

const p2 = t.prompt("p2");
const [m2a, m2b] = t.reply("m2", [t.text("a2"), t.call("t1")]);
const r1 = t.result("t1");
const [m3] = t.reply("m3", [t.call("t2")]);
const r2 = t.result("t2");
const [m4] = t.reply("m4", [t.text("a4")]);
const p3 = t.prompt("p3");
const at3 = t.attach();
const pr = t.progress();

t.noise();

const [m5] = t.reply("m5", [t.text("a5")]);
const before = t.jsonl();

t.compact([m5!], "sum1");

t.noise();

const after = t.jsonl();

// Everything since the first exchange fits: kept from the second prompt on, progress left out,
// the attachment kept, the CLI's own row still last.
{
  const edit = widen(after, 1_000_000);
  assert.equal(edit.kind, "edit");

  if (edit.kind !== "edit") {
    throw new Error("unreachable");
  }

  const row = JSON.parse(edit.line);
  const kept: Array<string> = row.compactMetadata.preservedMessages.uuids;
  assert.equal(kept[0], p2, "the first exchange stays for the summary");
  assert.ok(kept.includes(at3) && !kept.includes(pr), "attachments kept, progress left out");
  assert.equal(kept.at(-1), m5);
  assert.equal(row.compactMetadata.preservedMessages.anchorUuid, "sum1");
  assert.deepEqual(row.compactMetadata.preservedMessages.allUuids, kept);
  assert.deepEqual(row.compactMetadata.preservedSegment, {
    headUuid: p2,
    anchorUuid: "sum1",
    tailUuid: m5,
  });
  assert.equal(row.compactMetadata.trigger, "manual", "the CLI's other metadata stays");
  assert.equal(row.level, "info", "fields this module does not read stay");
  assert.equal(row.parentUuid, null);
  const original = after.slice(edit.start, edit.end);
  assert.equal(JSON.parse(original).subtype, "compact_boundary", "the range is the boundary line");
  assert.equal(edit.kept, kept.length);
}

// Parallel tool calls: each result hangs off its own call's row, so only one is on the way back from
// the newest row. The others are found beside it and kept with it, and later cuts still count.
{
  const p = transcript();
  p.prompt("p1");
  p.reply("m1", [p.text("a1")]);
  const ask = p.prompt("p2");
  const [callA, callB] = p.reply("m2", [p.call("ta"), p.call("tb")]);
  const resultB = p.result("tb");
  const resultA = p.result("ta");
  p.rows.at(-1)!.parentUuid = callA;
  // A second copy of a call and its result under other ids, and a call nothing answered: a request
  // with either would be refused.
  p.rows.push(
    { ...p.rows.find((r) => r.uuid === callB), uuid: "copy-call" },
    { ...p.rows.find((r) => r.uuid === resultB), uuid: "copy-result", parentUuid: "copy-call" },
    {
      type: "assistant",
      uuid: "open-call",
      parentUuid: callA,
      message: { id: "m2", role: "assistant", content: [p.call("tc")] },
    },
  );
  // The conversation goes on from the result written last: the second call and its result are aside.
  const [next] = p.reply("m3", [p.text("a3")]);
  const last = p.prompt("p3");
  const [end] = p.reply("m4", [p.text("a4")]);
  p.compact([end!], "sum1");

  const keptAt = (budget: number): Array<string> => {
    const edit = widen(p.jsonl(), budget);

    if (edit.kind !== "edit") {
      return [];
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the line this test just made
    const row = JSON.parse(edit.line) as {
      compactMetadata: { preservedMessages: { uuids: Array<string> } };
    };

    return row.compactMetadata.preservedMessages.uuids;
  };

  assert.deepEqual(keptAt(1_000_000), [ask, callA, callB, resultB, resultA, next, last, end]);

  const cuts = new Set(Array.from({ length: 400 }, (_, i) => keptAt(i * 5)[0]));
  assert.ok(cuts.has(last) && cuts.has(next), "a tail can start after the parallel calls");
  assert.ok(!cuts.has(callB) && !cuts.has(resultA) && !cuts.has(resultB), "never inside them");
}

// Every budget cuts where the API takes it: at a prompt or an assistant message's first row with
// every tool call answered, never at a tool result, a message's second row or an attachment. A
// bigger budget never keeps less.
{
  const allowed = new Set([p2, m2a, m3, m4, p3, m5]);
  const refused = new Set([m2b, r1, r2, at3]);
  const full = widen(after, 1_000_000);
  assert.equal(full.kind, "edit");
  let last = Infinity;

  for (let budget = 0; budget <= (full.kind === "edit" ? full.tokens : 0) + 10; budget += 5) {
    const edit = widen(after, budget);

    if (edit.kind === "skip") {
      continue;
    }

    const first: string = JSON.parse(edit.line).compactMetadata.preservedMessages.uuids[0];
    assert.ok(allowed.has(first) && !refused.has(first), `budget ${budget} cut at ${first}`);
    assert.ok(edit.tokens <= budget, "the kept rows fit the budget");
    assert.ok(edit.kept >= (last === Infinity ? 0 : last), "more budget keeps no less");
    last = edit.kept;
  }
}

// Too small for anything past the CLI's own last round: left as the CLI wrote it.
assert.deepEqual(widen(after, 10), { kind: "skip", why: "Claude Code keeps as much" });

assert.equal(widen(after, 0).kind, "skip");

assert.deepEqual(widen(before, 1_000_000), {
  kind: "skip",
  why: "no compaction in the transcript's tail",
});

// The CLI's record of its system prompt is no part of the conversation: however large, it neither
// ends the kept stretch nor counts as missing from it.
{
  const recorded = transcript();
  recorded.prompt("p1");
  recorded.reply("m1", [recorded.text("a1")]);
  const p = recorded.prompt("p2");
  recorded.snapshot(100_000);
  const [m] = recorded.reply("m2", [recorded.text("a2")]);
  recorded.compact([m ?? ""], "sum1");
  const edit = widen(recorded.jsonl(), 1000);
  assert.ok(edit.kind === "edit" && edit.tokens < 1000);
  assert.equal(JSON.parse(edit.line).compactMetadata.preservedMessages.uuids[0], p);
  assert.ok((unkeptTail(recorded.jsonl(), 1000)?.short ?? 1000) < 500);
}

// The cut that keeps closest to the budget wins, over it or under, never past the cap. A newest round
// past the cap is kept with its tool results shortened, and the original rows stay in the transcript
// for `compact_recall`.
{
  const log = Array.from({ length: 400 }, (_, i) => `log line ${i}: "quoted" lorem ipsum`).join(
    "\n",
  );

  const cost = estimateTokens(JSON.stringify(log)); // about 4,500 tokens

  /** One exchange, then a round for each entry: its calls, answered by the texts it lists. */
  const reading = (...rounds: Array<Array<string>>) => {
    const r = transcript();
    r.prompt("p1");
    r.reply("m1", [r.text("a1")]);
    let last = "";

    const firsts = rounds.map((texts, n) => {
      const calls = texts.map((_, i) => r.call(`c${n}-${i}`));
      const [first] = r.reply(`round${n}`, calls);

      for (const [i, text] of texts.entries()) {
        last = r.result(`c${n}-${i}`, text);
      }

      return first;
    });

    r.compact([last], "sum1");

    return { text: r.jsonl(), firsts };
  };

  /** What is written over the boundary row, and the kept list in it. */
  const keptBy = (edit: ReturnType<typeof widenPreserved>) => {
    assert.ok(edit.kind === "edit");
    const lines = edit.line.split("\n");
    const { compactMetadata } = JSON.parse(lines.at(-1) ?? "");

    return { edit, copies: lines.slice(0, -1), first: compactMetadata.preservedMessages.uuids[0] };
  };

  // Over or under, whichever is closer.
  const three = reading([log], [log], [log]);

  for (const [budget, round] of [
    [cost * 1.7, 1],
    [cost * 1.3, 2],
    [cost * 2.7, 0],
    [cost * 0.1, 2],
  ] as const) {
    const { edit, first } = keptBy(widen(three.text, budget, 70_000));
    assert.equal(first, three.firsts[round], `a budget of ${budget / cost} rounds`);
    assert.equal(edit.trimmed, 0);
  }

  assert.equal(keptBy(widen(three.text, cost * 1.7, cost * 1.9)).first, three.firsts[2], "the cap");

  // A small newest round does not leave out the long one before it.
  const small = reading([log], ["out"]);
  assert.equal(keptBy(widen(small.text, cost * 0.8, 70_000)).first, small.firsts[0]);

  // Only the newest round past the budget: whole up to the cap, trimmed past it.
  const one = reading([log]);
  const whole = keptBy(widen(one.text, 1000, 10_000));
  assert.ok(whole.first === one.firsts[0] && whole.edit.tokens > cost);
  assert.deepEqual([whole.copies.length, whole.edit.trimmed], [0, 0]);

  const cut = keptBy(widenPreserved(one.text, { budget: 1000, cap: 2000, recall: true }));
  assert.equal(cut.first, one.firsts[0]);
  assert.ok(cut.edit.tokens > 1800 && cut.edit.tokens <= 2000, `${cut.edit.tokens}: up to the cap`);
  assert.equal(cut.edit.trimmed, 1);

  // Claude Code keeping that round by itself changes neither.
  const own = one.text.replace(
    /"uuids":\["(\w+)"\]/,
    (_, last) => `"uuids":${JSON.stringify([one.firsts[0], last])}`,
  );

  assert.equal(widen(own, 1000, 10_000).kind, "skip");
  assert.equal(keptBy(widen(own, 1000, 2000)).edit.trimmed, 1);

  // The copy is the same row under the same id, still the answer to its call.
  const original = one.text.split("\n").find((l) => l.includes("log line 0:")) ?? "";
  const copy = JSON.parse(cut.copies[0] ?? "");
  const shown: string = copy.message.content[0].content;
  copy.message.content[0].content = log;
  assert.deepEqual(copy, { ...JSON.parse(original), trimmedCopy: true });
  assert.ok(
    shown.startsWith("log line 0:") && shown.endsWith('log line 399: "quoted" lorem ipsum'),
  );
  assert.match(shown, /\n\[… about \d+ tokens cut here .*; compact_recall returns it whole …\]\n/);

  // Read back whole.
  const written = one.text.replace(/^.*compact_boundary.*$/m, () => cut.edit.line);
  assert.deepEqual(unkeptTail(written, 1000), { rows: [original], short: 0 });

  // Several results come down to one size, and a short one stays as it is.
  const many = keptBy(widen(reading([log, "short", log]).text, 1000, 4000));
  assert.equal(many.edit.trimmed, 2);
  assert.ok(many.edit.tokens > 3700 && many.edit.tokens <= 4000);

  // Too large for another reason than a tool result: left out, as nothing else is shortened.
  const typed = transcript();
  typed.prompt("p1");
  typed.reply("m1", [typed.text("a1")]);
  typed.reply("m2", [{ type: "text", text: log }]);
  typed.compact([], "sum1");
  assert.equal(widen(typed.jsonl(), 1000, 2000).kind, "skip");
  assert.equal(widen(typed.jsonl(), 1000, 9000).kind, "edit", "under the cap it is kept");
}

// The CLI kept a row this does not reach: a shape it does not know, left alone.
{
  const odd = transcript();
  odd.prompt("p1");
  odd.reply("m1", [odd.text("a1")]);
  odd.prompt("p2");
  odd.reply("m2", [odd.text("a2")]);
  odd.compact(["elsewhere"], "sum1");
  assert.deepEqual(widen(odd.jsonl(), 1_000_000), {
    kind: "skip",
    why: "Claude Code kept rows outside the newest stretch",
  });
}

// No summary row to anchor to.
{
  const bare = transcript();
  bare.prompt("p1");
  bare.reply("m1", [bare.text("a1")]);
  bare.rows.push({
    type: "system",
    subtype: "compact_boundary",
    uuid: "b",
    parentUuid: null,
    logicalParentUuid: bare.leaf(),
    compactMetadata: { trigger: "auto", preTokens: 5 },
  });
  assert.equal(widen(bare.jsonl(), 1_000_000).kind, "skip");
}

// A second compaction keeps nothing from before the first one's summary.
{
  const twice = transcript();
  twice.prompt("p1");
  twice.reply("m1", [twice.text("a1")]);
  const [k1] = twice.reply("m1b", [twice.text("a1b")]);
  twice.compact([k1!], "sum1");
  const q1 = twice.prompt("q1");
  twice.reply("n1", [twice.text("b1")]);
  const q2 = twice.prompt("q2");
  const [n2] = twice.reply("n2", [twice.text("b2")]);
  twice.compact([n2!], "sum2");
  const edit = widen(twice.jsonl(), 1_000_000);
  assert.equal(edit.kind, "edit");

  const kept: Array<string> =
    edit.kind === "edit" ? JSON.parse(edit.line).compactMetadata.preservedMessages.uuids : [];

  assert.equal(kept[0], q2, "q1 is the first exchange after the summary, left for the new one");
  assert.ok(!kept.includes(q1) && !kept.includes("sum1"));
}

// A cut read off a tail that starts mid-row: the broken first line is skipped.
{
  const cut = after.slice(after.indexOf(p2) - 40);
  const edit = widen(cut, 1_000_000);
  assert.equal(edit.kind, "edit");
  assert.equal(
    cut.slice(edit.kind === "edit" ? edit.start : 0).startsWith('{"parentUuid":null'),
    true,
  );
}

// Instructions name the first kept message, read before the compaction.
{
  const text = told(before, 1_000_000) ?? "";
  assert.match(text, /from the user message that begins "p2 lorem ipsum/);
  assert.match(text, /Summarize only what comes before it/);
  assert.equal(told(before, 0), undefined);
  assert.equal(told(before, 10), undefined, "nothing fits: no instructions");
  assert.match(
    told(before, 400) ?? "",
    /from (the user message that begins "p3|your reply that begins "a[45]|your Bash call) /,
    "a cut inside a turn is named by its own row",
  );
}

console.log("compact-retain ok");

// Every summary opens with the people, their language and their newest words, with or without a
// tail, and names the loaded skills to load again.
{
  const bare = summaryInstructions(undefined);
  assert.match(bare, /Name every skill loaded in this conversation.*say to load it again/);
  assert.match(bare, /^Open the summary with a short section on the people/);
  assert.match(bare, /their newest message quoted word for word/);
  assert.match(
    bare,
    /Write the rest of the summary in the language of the newest of those messages/,
  );
  const both = summaryInstructions(told(before, 1_000_000));
  assert.ok(both.startsWith(bare) && /Summarize only what comes before it/.test(both));
}

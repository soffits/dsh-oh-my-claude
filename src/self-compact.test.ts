// The `compact` tool's own texts and checks: how fill reads, which notice level a turn crossed,
// what each notice and answer says, what the summary is told about the kept text, and what the
// tool accepts.
import assert from "node:assert/strict";
import {
  compactTool,
  fillNotice,
  fillText,
  keepFileOf,
  keepInstructions,
  keepNote,
  noticeLevel,
  scheduledText,
  storedText,
  tokensText,
  workerNotice,
} from "./self-compact.js";
import {
  PEOPLE_INSTRUCTIONS,
  SKILL_INSTRUCTIONS,
  WORK_INSTRUCTIONS,
  summaryInstructions,
} from "./compact-retain.js";

assert.equal(tokensText(812), "812");

assert.equal(tokensText(412_400), "412k");

assert.equal(tokensText(1_000_000), "1M");

assert.equal(tokensText(1_050_000), "1.05M");

const fill = { used: 490_000, window: 1_000_000, auto: 600_000 };

// The distance to automatic compaction is in tokens, since a share says little about how much
// work still fits.
assert.equal(
  fillText(fill),
  "Context in use: 490k of 1M tokens (49%); automatic compaction at 60%, about 110k tokens from now.",
);

assert.match(fillText({ ...fill, used: 610_000 }), /automatic compaction at 60%, due now\.$/);

assert.equal(
  fillText({ used: 10_000, window: 200_000 }),
  "Context in use: 10k of 200k tokens (5%); no automatic compaction.",
);

// The tool's answer: the fill, and the most it can free once the newest tail stays as it is.
assert.match(scheduledText(fill), /runs once this turn ends\. .* Context in use: 490k/);

assert.equal(scheduledText(fill).includes("frees"), false, "no tail known, no estimate");

assert.match(
  scheduledText(fill, 70_000),
  /This frees at most about 420k tokens: the newest 70k or so stays word for word\.$/,
);

assert.match(
  scheduledText({ ...fill, used: 60_000 }, 70_000),
  /frees at most about 0 tokens/,
  "early on it says there is little to gain",
);

assert.equal(scheduledText(undefined).includes("Context in use"), false, "no figure, no line");

// A subagent's call stores the text; with none, it says what to pass.
assert.match(storedText(fill, "x"), /^Stored\. .*do not wrap up early\. Context in use: 490k/);

assert.match(storedText(undefined, ""), /^Nothing stored: pass keep/);

// Notice levels: the highest one crossed since the last measure, by rank from the lowest.
const levels = [0.8, 0.9];

assert.equal(noticeLevel(levels, fill, 470_000), 0, "480k crossed");

assert.equal(noticeLevel(levels, fill, 485_000), undefined, "already past it at the last turn end");

assert.equal(
  noticeLevel(levels, { ...fill, used: 545_000 }, 470_000),
  1,
  "both crossed: the higher",
);

assert.equal(noticeLevel(levels, { ...fill, used: 545_000 }, 500_000), 1);

assert.equal(noticeLevel([0.9, 0.8], { ...fill, used: 545_000 }, 500_000), 1, "order given");

assert.equal(noticeLevel(levels, fill, undefined), 0, "a lost measure counts as below");

assert.equal(noticeLevel(levels, { ...fill, used: 100_000 }, 545_000), undefined, "fell back");

assert.equal(noticeLevel(levels, { ...fill, auto: undefined }, 0), undefined);

assert.equal(noticeLevel([], fill, 0), undefined, "off");

assert.equal(noticeLevel([0], fill, 0), undefined, "a zero level is off");

// The first notice asks for nothing new in the work; it says how many turns like the last still
// fit when the last one's growth is known. A later level asks within the turn.
const first = fillNotice(fill, 0, 460_000);

assert.match(
  first,
  /^\[Oh My Claude\] Context in use: 490k .* roughly 3 more turns like the last one\. Keep working as you were: this is no reason to shorten or hurry anything\. .*last tool call of that turn\.$/,
);

assert.equal(fillNotice(fill, 0).includes("turns like"), false, "no pace without a last turn");

assert.equal(fillNotice(fill, 0, 495_000).includes("turns like"), false, "nor when it shrank");

assert.match(
  fillNotice({ ...fill, used: 545_000 }, 1, 500_000),
  /about 55k tokens from now\. It will most likely run inside your next long turn.*before this turn ends\.$/,
);

assert.match(workerNotice(fill), /cannot choose the moment\. Call compact with keep now/);

// The kept text: word for word, layout and all, in the note, which also says the transcript is
// still there; on one line in `/compact`'s argument, after the people, work and tail notes.
const keep = 'Ana said: "先别发"\n- next: run the tests';

assert.ok(keepNote(keep).includes(`word for word:\n\n${keep}\n\nThe conversation before`));

assert.match(keepNote(keep), /still on disk in full.*instead of guessing or asking again\.$/);

assert.equal(keepInstructions(""), undefined);

const told = keepInstructions(keep) ?? "";

assert.equal(told.includes("\n"), false);

assert.ok(told.endsWith('The text: Ana said: "先别发" - next: run the tests'));

const all = summaryInstructions("TAIL", told);

assert.ok(all.startsWith(`${PEOPLE_INSTRUCTIONS} ${WORK_INSTRUCTIONS} ${SKILL_INSTRUCTIONS}`));

assert.ok(all.indexOf("TAIL") < all.indexOf("The assistant wrote what must survive"));

assert.equal(
  summaryInstructions(undefined, undefined),
  `${PEOPLE_INSTRUCTIONS} ${WORK_INSTRUCTIONS} ${SKILL_INSTRUCTIONS}`,
);

assert.equal(
  keepFileOf("/h/.claude/projects/p/c-1.jsonl"),
  "/h/.claude/projects/p/c-1.compact-keep",
);

// The tool: trims what it is given, takes a tail level (normal by default), rejects anything else,
// needs the calling agent.
{
  const seen: Array<[string, unknown]> = [];

  const tool = compactTool<string>(async (agent, request) => {
    seen.push([agent, request]);

    return "ok";
  });

  assert.equal(tool.name, "compact");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["keep", "tail"]);
  assert.deepEqual(tool.parameters.properties.tail.enum, ["short", "normal", "full"]);
  assert.match(tool.description, /last tool call of the turn/);
  assert.match(tool.description, /never a reason to shorten, hurry or hand off/);
  assert.match(tool.description, /does not reset tone or reply language/);
  assert.match(tool.description, /When to compact is yours to decide/);
  assert.match(tool.description, /you need not wait for them/);
  assert.match(compactTool(async () => "", true).description, /When to compact is yours to decide/);
  assert.equal(await tool.execute({ keep: "  x  " }, { agent: "a1" }), "ok");
  assert.equal(await tool.execute({ tail: "short" }, { agent: "a1" }), "ok");
  assert.deepEqual(seen, [
    ["a1", { keep: "x", tail: "normal" }],
    ["a1", { keep: "", tail: "short" }],
  ]);
  await assert.rejects(tool.execute({ keep: 3 }, { agent: "a1" }));
  await assert.rejects(tool.execute({ tail: "tiny" }, { agent: "a1" }));
  await assert.rejects(tool.execute({}, {}), /needs a calling agent/);
  assert.deepEqual(tool.output.render({}, "done"), [{ type: "text", text: "done" }]);
}

console.log("self-compact ok");

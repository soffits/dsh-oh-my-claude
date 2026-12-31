// What a compaction could not keep, read back: which rows count as missing, how the tool pages and
// filters them, and when the model is told.
import assert from "node:assert/strict";
import { recallNotice, recallPage } from "./compact-recall.js";
import { unkeptTail } from "./compact-retain.js";
import type { UnkeptTail } from "./compact-retain.js";

type Block = { [key: string]: unknown };

/** A transcript row; each one follows the row named `parent`. */
const row = (uuid: string, parent: string | null, type: string, extra: object) =>
  JSON.stringify({ uuid, parentUuid: parent, type, isSidechain: false, ...extra });

const says = (uuid: string, parent: string | null, role: string, content: string | Array<Block>) =>
  row(uuid, parent, role, { message: { role, id: `m-${uuid}`, content } });

const boundary = (uuid: string, after: string, kept: Array<string>) =>
  row(uuid, null, "system", {
    subtype: "compact_boundary",
    logicalParentUuid: after,
    compactMetadata: { preservedMessages: { anchorUuid: `s-${uuid}`, uuids: kept } },
  });

const summary = (uuid: string) =>
  row(`s-${uuid}`, uuid, "user", {
    isCompactSummary: true,
    message: { role: "user", content: "THE SUMMARY" },
  });

/** The uuids of what is missing, in order. */
const uuids = (tail: UnkeptTail | undefined) =>
  tail?.rows.map((r) => /"uuid":"([^"]*)"/.exec(r)?.[1]);

const long = `${"看".repeat(4500)}THE-END`;

const text = [
  says("u1", null, "user", "find the herons"),
  says("a1", "u1", "assistant", [
    { type: "thinking", thinking: "SECRET THOUGHT", signature: "x" },
    { type: "text", text: "Looking." },
  ]),
  says("a2", "a1", "assistant", [
    { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls herons" } },
  ]),
  says("r1", "a2", "user", [
    {
      type: "tool_result",
      tool_use_id: "t1",
      content: [{ type: "text", text: long }, { type: "image" }],
    },
  ]),
  row("q1", "r1", "attachment", { attachment: { type: "queued_command", prompt: "Also OWLS" } }),
  says("a3", "q1", "assistant", [{ type: "text", text: "Done with both." }]),
  boundary("b1", "a3", ["a3"]),
  summary("b1"),
].join("\n");

const all = unkeptTail(text, 1_000_000);

assert.ok(all);

assert.equal(all.rows.length, 5, "all but the row the CLI kept");

assert.ok(all.short > 4500, `${all.short}`);

{
  // In order, each with who said it, a long one in parts, thinking left out.
  const page = recallPage(all, { limit: 16_000 });
  const labels = [...page.matchAll(/^--- (.*) ---$/gm)].map((m) => m[1]);

  assert.deepEqual(labels, [
    "1, user",
    "2, assistant",
    "3, assistant calls Bash",
    "4, result of Bash (part 1 of 2)",
    "5, result of Bash (part 2 of 2)",
    "6, user",
  ]);
  assert.ok(!page.includes("SECRET THOUGHT") && !page.includes("THE SUMMARY"));
  assert.match(page, /ls herons/);
  assert.match(page, /THE-END\n\[image\]/);
  assert.match(page, /\(no more after this\)$/);
}

{
  // A page ends where its tokens do and names the next one; one entry always fits.
  const first = recallPage(all, { limit: 50 });
  assert.match(first, /\(more: call again with offset 4\)$/);
  const second = recallPage(all, { limit: 50, offset: 4 });
  assert.match(second, /^--- 4, .*part 1 of 2/m);
  assert.match(second, /\(more: call again with offset 5\)$/);
}

{
  // The filter takes any case, keeps the numbers, and a null argument reads as not given.
  const page = recallPage(all, { query: "owls", offset: null });
  assert.match(page, /1 from number 1 on contain "owls"/);
  assert.match(page, /^--- 6, user ---\nAlso OWLS/m);
  assert.ok(!page.includes("find the herons"));
  assert.throws(() => recallPage(all, { offset: "two" }));
}

{
  // The amount decides how far back it goes; the row that crosses it still counts in.
  const little = unkeptTail(text, 100);
  assert.deepEqual(uuids(little), ["r1", "q1"]);
  assert.ok(little && little.short > 50 && little.short <= 100);
}

{
  // A second compaction soon after: the stretch goes on past the first one, in order.
  const twice = [
    text,
    says("u2", "s-b1", "user", "and the storks"),
    says("a4", "u2", "assistant", [{ type: "text", text: "Found." }]),
    boundary("b2", "a4", ["a4"]),
    summary("b2"),
  ].join("\n");

  assert.deepEqual(uuids(unkeptTail(twice, 1_000_000)), ["u1", "a1", "a2", "r1", "q1", "a3", "u2"]);
}

{
  // Everything kept: nothing to read back, nothing to tell. No compaction at all: no answer.
  const kept = text.replace('"uuids":["a3"]', '"uuids":["u1","a1","a2","r1","q1","a3"]');
  const tail = unkeptTail(kept, 1_000_000);
  assert.deepEqual(tail, { rows: [], short: 0 });
  assert.match(recallPage(tail, {}), /^Nothing is missing/);
  assert.equal(recallNotice(tail, 5000, "why", true), undefined);
  assert.equal(unkeptTail(text.split("\n").slice(0, 6).join("\n"), 1000), undefined);
}

{
  // Told only when more is missing than a cut between messages costs, and without a tool that the
  // session does not have.
  const told = recallNotice(all, 10_000, "a background task is running", true) ?? "";
  assert.match(told, /about 5k tokens .* \(a background task is running\)/);
  assert.match(told, /Call compact_recall/);
  assert.equal(recallNotice(all, 100_000, "why", true), undefined, "a twentieth");
  const bare = recallNotice(all, 10_000, "why", false) ?? "";
  assert.ok(!bare.includes("compact_recall") && bare.includes("transcript"));
}

console.log("compact-recall ok");

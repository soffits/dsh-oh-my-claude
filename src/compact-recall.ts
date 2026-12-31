// What a compaction was meant to keep word for word and could not, for the model to read back: the
// `compact_recall` tool's answer, and the notice that names the tool. The rows are read from the
// transcript when asked for, so nothing is stored for it and a restart loses nothing.
import z from "@deepseek-ai/schemastery";
import { estimateTokens } from "./compact-retain.js";
import { RECALL_TOOL } from "./compact-retain.js";
import type { UnkeptTail } from "./compact-retain.js";
import { isRec } from "./decode.js";
import type { JsonValue, ToolSchema } from "./dsh.js";
import { tokensText } from "./self-compact.js";

/** The most tokens one part of a message takes, so a page always has room for one. */
const PART_TOKENS = 4000;

/** What a page holds when the call does not say. */
const PAGE_TOKENS = 8000;

/** The most a page holds: past its own cap for a tool's output Claude Code moves it to a file. */
const PAGE_MAX_TOKENS = 16_000;

/** A tail this share short of its amount is told. A cut falls between messages, so a little is
 *  always missing. */
const SHORT_SHARE = 0.1;

/** The tool as the bridge lists it; Claude Code sees it as `mcp__dsh__compact_recall`. */
export const COMPACT_RECALL: ToolSchema = {
  name: RECALL_TOOL,
  description: `Read back, word for word, the newest messages from before this session's last compaction that it was meant to keep but did not. Call it when a notice says some are missing, when a tool result says its middle was cut, or when a detail from just before the compaction matters. The messages are numbered, oldest first, tool calls and results included, and a long one comes in parts with a number each. query returns only those containing that text, so prefer it over reading every page.`,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Only messages containing this text, in any case." },
      offset: { type: "integer", description: "Number of the message to start at. Default 1." },
      limit: {
        type: "integer",
        description: `About how many tokens to return, at most ${PAGE_MAX_TOKENS}. Default ${PAGE_TOKENS}.`,
      },
    },
  },
};

const RecallArgs = z.object({
  query: z.string().default(""),
  offset: z.natural().min(1).default(1),
  limit: z.natural().min(1).default(PAGE_TOKENS),
});

/** One message, or one part of a long one, as the tool shows it. */
type Entry = { label: string; text: string };

/** `text` in pieces of at most `PART_TOKENS`, never inside a surrogate pair. */
function partsOf(text: string): Array<string> {
  const parts: Array<string> = [];
  let from = 0;
  let cost = 0;

  for (let i = 0; i < text.length; i++) {
    cost += text.charCodeAt(i) < 128 ? 0.25 : 1;

    if (cost >= PART_TOKENS) {
      const end = /[\uD800-\uDBFF]/.test(text.charAt(i)) ? i : i + 1;
      parts.push(text.slice(from, end));
      from = end;
      cost = end > i ? 0 : 1;
    }
  }

  return from < text.length ? [...parts, text.slice(from)] : parts;
}

// The rows as the CLI writes them, as far as they are shown. A tool result's content is text or
// blocks, and a message's the same with calls and results among them.
const Shown = z.object({ type: z.string().default(""), text: z.string().default("") });

const Content = z.union([z.string(), z.array(Shown)]).default("");

const Block = z.object({
  type: z.string().default(""),
  id: z.string().default(""),
  tool_use_id: z.string().default(""),
  name: z.string().default("a tool"),
  text: z.string().default(""),
  input: z.dict(z.any()),
  content: Content,
});

const Row = z.object({
  type: z.string().default(""),
  message: z.object({ content: z.union([z.string(), z.array(Block)]).default("") }),
  attachment: z.object({ type: z.string().default(""), prompt: Content }),
});

/** The text of a message's or a tool result's content; an attached file is named, not shown. */
const contentText = (content: ReturnType<typeof Content>): string =>
  Array.isArray(content)
    ? content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n")
    : content;

/** A transcript line as an object; empty for a line that holds something else. */
const parseRow = (line: string) => {
  const row: unknown = JSON.parse(line);

  return isRec(row) ? row : {};
};

/** The messages in `rows` in order, thinking left out. */
function entriesOf(rows: ReadonlyArray<string>): Array<Entry> {
  // Each call's name, for its result further on.
  const tools = new Map<string, string>();

  return rows.flatMap((line) => {
    const { type, attachment, message } = Row(parseRow(line));

    // A message that reached Claude in the middle of its turn.
    if (attachment.type === "queued_command") {
      return split("user", contentText(attachment.prompt));
    }

    if (type !== "user" && type !== "assistant") {
      return [];
    }

    const { content } = message;

    if (!Array.isArray(content)) {
      return split(type, content);
    }

    return content.flatMap((b) => {
      switch (b.type) {
        case "thinking":
        case "redacted_thinking":
          return [];
        case "tool_use":
          tools.set(b.id, b.name);

          return split(`assistant calls ${b.name}`, JSON.stringify(b.input));
        case "tool_result":
          return split(`result of ${tools.get(b.tool_use_id) ?? "a tool"}`, contentText(b.content));
        case "text":
          return split(type, b.text);
        default:
          return split(type, `[${b.type}]`);
      }
    });
  });
}

/** One message as its entries: one, or a part each when it is long. None when it is empty. */
const split = (label: string, text: string): Array<Entry> =>
  partsOf(text.trim()).map((part, i, all) => ({
    label: all.length > 1 ? `${label} (part ${i + 1} of ${all.length})` : label,
    text: part,
  }));

/** The tool's answer: the page of `tail` the arguments ask for, or that there is none. Throws on
 *  arguments of the wrong kind. */
export function recallPage(tail: UnkeptTail, args: Record<string, JsonValue>): string {
  // A JSON null reads as "not given", the way Claude sometimes fills an optional argument.
  const given = Object.entries(args).filter(([, value]) => value !== null);
  const { query, offset, limit } = RecallArgs(Object.fromEntries(given));
  const entries = entriesOf(tail.rows).map((e, i) => ({ ...e, n: i + 1 }));

  if (entries.length === 0) {
    return "Nothing is missing: what the last compaction was meant to keep is in your context.";
  }

  const wanted = query.trim().toLowerCase();

  const found = entries.filter(
    (e) => e.n >= offset && (e.text.toLowerCase().includes(wanted) || wanted === ""),
  );

  let room = Math.min(limit, PAGE_MAX_TOKENS);
  const page: Array<string> = [];

  for (const e of found) {
    room -= estimateTokens(e.text);

    if (page.length > 0 && room < 0) {
      break;
    }

    page.push(`--- ${e.n}, ${e.label} ---\n${e.text}`);
  }

  const next = found[page.length];

  const head =
    `${entries.length} messages from before the last compaction were not kept word for word` +
    (wanted === ""
      ? "."
      : `; ${found.length} from number ${offset} on contain "${query.trim()}".`) +
    " This is the record of what was said and done then, not a new request.";

  return [
    head,
    ...page,
    next ? `(more: call again with offset ${next.n})` : "(no more after this)",
  ].join("\n\n");
}

/** The notice for a compaction that could not keep its tail, or undefined when what is missing is
 *  no more than a cut between messages costs. `tool`: whether the session has `compact_recall`. */
export function recallNotice(
  tail: UnkeptTail,
  budget: number,
  why: string,
  tool: boolean,
): string | undefined {
  if (tail.short === 0 || tail.short < budget * SHORT_SHARE || entriesOf(tail.rows).length === 0) {
    return undefined;
  }

  return (
    `[Oh My Claude] Your context was compacted, and about ${tokensText(tail.short)} tokens of the ` +
    `newest messages that should have stayed word for word did not (${why}). ` +
    (tool
      ? `Call ${COMPACT_RECALL.name} to read them back, with query for one detail, `
      : "They are still in the transcript the summary names: look there ") +
    "before you rely on something the summary only mentions. This is no new request."
  );
}

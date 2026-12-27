// Where dsh's compaction summary for a Claude session comes from. dsh condenses its own copy of
// the conversation, which Claude never reads, through a `purpose: "compaction"` request this
// adapter serves. dsh measures that copy by the CLI's own reported prompt, so only compacting
// the CLI relieves it: the request is answered with Claude Code's compaction, at dsh's threshold.
import { commandNameOf } from "./lane.js";
import { textOf } from "./prompt.js";
import type { LooseMessage } from "./prompt.js";
import { afterLastAssistant } from "./turn.js";

/** How one dsh compaction request is answered. `reuse`: the summary of a compaction the CLI made
 *  that dsh has not taken yet. `cli`: run `/compact` on the session's CLI now. `refuse`: fail the
 *  request, which dsh logs and steps past; `owe` asks for the compaction once the agent is idle.
 *  `fallback`: the one-shot summarizer, as before this existed. `why` goes to resume.log. */
export type CompactionRoute =
  | { kind: "reuse"; summary: string }
  | { kind: "cli" }
  | {
      kind: "refuse";
      why: string;
      owe: boolean;
      say: "compactAlreadyDone" | "compactAfterTurn" | "compactNextTurn";
    }
  | { kind: "fallback"; why: string };

/** What running `/compact` on the session's CLI came to: its summary, or why there is none. */
export type CliCompaction = { summary: string } | { why: string };

export type CompactionFacts = {
  enabled: boolean;
  /** A CLI compaction summary dsh has not taken yet. */
  pending: string | undefined;
  /** The provider the session runs its next request on; another one means the session is moving
   *  away from Claude, and the model it moves to reads dsh's copy, so that copy needs a summary. */
  provider: string | undefined;
  ownProvider: string;
  /** An exchange held in a terminal is being shown in this session, or waits to be. */
  exchange: boolean;
  /** The live process is due to be replaced: a terminal wrote turns it never read, or its login or
   *  program was refused. A prompt would replace it; `revive` hands it back as it is, and a
   *  `/compact` there would run on the old context or login. */
  stale: boolean;
  /** A live process, or a turn since dsh started whose spec can start one, to run `/compact` on. */
  reachable: boolean;
  /** Claude Code is inside a turn: running, held on relayed tool calls or a steer, or about to run
   *  a steer still queued on its stdin. A `/compact` written now would queue behind that turn. */
  midTurn: boolean;
  /** A dsh child agent (a subagent or team member): dsh settles it the moment it is idle and its
   *  parent waits on that, so nothing is compacted for it then; its next turn's start does. */
  subagent: boolean;
  /** The CLI compacted since its last request. dsh still prices the prompt that request reported
   *  until the next one reports, so it asks again for a compaction that already happened. */
  justCompacted: boolean;
  /** A model picked since the last request: dsh may be compacting ahead of the switch, and a
   *  failed compaction there fails the switch. */
  switchPending: boolean;
};

/** The variable Claude Code reads, at every request, for the share of its window at which it
 *  compacts on its own: `min(effective window × pct / 100, effective window − 13,000)` on 2.1.325,
 *  where the effective window is the window less the output reservation. */
export const AUTOCOMPACT_PCT_ENV = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";

/** `dsh-compaction-basic`'s defaults for what its resolved config leaves out. */
const DSH_THRESHOLD_RATIO = 0.8;
const DSH_HEADROOM_TOKENS = 65_536;

/** dsh's automatic-compaction settings as its compaction service holds them, global and per model. */
export type ThresholdSettings = {
  readonly auto?: boolean;
  readonly thresholdRatio?: number;
  readonly headroomTokens?: number;
  /** dsh 0.4 resolves this to a boolean; 0.3 has no such key. */
  readonly retainTail?: boolean;
  readonly modelPolicies?: ReadonlyArray<{
    readonly provider: string;
    readonly model: string;
    readonly thresholdRatio?: number;
    readonly headroomTokens?: number;
  }>;
};

/**
 * Where Claude Code should compact on its own, as a percentage of the window: dsh's own threshold
 * for the route, resolved the way `dsh-compaction-basic` does (`min(window × ratio, window −
 * headroom − output reservation)` on dsh 0.3; 0.4 leaves the reservation out). dsh asks for its compaction between steps, and a Claude Code
 * mid-turn can only refuse, so without this a turn that crosses dsh's threshold runs on to the
 * CLI's own (about 97% of the window) and every step pays for a context dsh meant to cut. Set to
 * dsh's threshold, the CLI compacts at the same point inside the turn, and a dsh request that
 * still comes takes that summary (`reuse`) instead of a second one. A hair early, since the CLI takes its share of the
 * window less its output reservation. Undefined when dsh does not compact on its own, or for a
 * threshold the CLI's own default already meets.
 */
export function cliCompactPct(
  settings: ThresholdSettings | undefined,
  route: { provider: string; model: string } | undefined,
  window: number | undefined,
  reserved = 0,
): number | undefined {
  if (settings === undefined || settings.auto === false) {
    return undefined;
  }

  if (window === undefined || !Number.isFinite(window) || window <= 0) {
    return undefined;
  }

  const policy = settings.modelPolicies?.find(
    (p) => p.provider === route?.provider && p.model === route?.model,
  );

  const ratio = policy?.thresholdRatio ?? settings.thresholdRatio ?? DSH_THRESHOLD_RATIO;
  const headroom = policy?.headroomTokens ?? settings.headroomTokens ?? DSH_HEADROOM_TOKENS;

  if (!Number.isFinite(ratio) || ratio <= 0) {
    return undefined;
  }

  const deducted = settings.retainTail === undefined ? Math.max(0, reserved) : 0;
  const threshold = Math.min(window * ratio, window - headroom - deducted);

  if (threshold <= 0) {
    return undefined;
  }

  // One decimal, rounded down, so the CLI never compacts later than dsh asks.
  const pct = Math.floor((threshold / window) * 1000) / 10;

  return pct > 0 && pct < 100 ? pct : undefined;
}

/** Claude Code is inside a turn: running, held on relayed tool calls or a steer, or about to run a
 *  steer written to its stdin that no tool result took (`steerPending` outlives the turn's end
 *  until dsh's next step reads it). The CLI runs that steer as a turn of its own before a
 *  `/compact`, and a dsh tool called in it waits on a dsh that waits on the compaction (#411). */
export const cliMidTurn = (proc: {
  busy: boolean;
  relays: { size: number };
  parked: string | undefined;
  steerPending: boolean;
}): boolean => proc.busy || proc.relays.size > 0 || proc.parked !== undefined || proc.steerPending;

/** Pick the route; a pending CLI summary wins over the rest, since reusing it costs nothing and
 *  leaves the CLI alone. `exchange` and `stale` come last: they stay set for the whole dsh
 *  turn they arise in, so asked before `midTurn` they would run the one-shot summarizer ahead of
 *  every step of it, and that never lowers the figure dsh reads. */
export function compactionRoute(facts: CompactionFacts): CompactionRoute {
  if (!facts.enabled) {
    return { kind: "fallback", why: "cliCompaction off" };
  }

  if (facts.pending !== undefined) {
    return { kind: "reuse", summary: facts.pending };
  }

  if (facts.provider !== undefined && facts.provider !== facts.ownProvider) {
    return { kind: "fallback", why: `switching to ${facts.provider}` };
  }

  if (!facts.reachable) {
    return { kind: "fallback", why: "no live process or turn on record" };
  }

  if (facts.switchPending && (facts.midTurn || facts.justCompacted)) {
    return { kind: "fallback", why: "model switch pending" };
  }

  if (facts.justCompacted) {
    return {
      kind: "refuse",
      why: "Claude Code compacted this session already; dsh's figure catches up after the next request",
      say: "compactAlreadyDone",
      owe: false,
    };
  }

  if (facts.midTurn && facts.subagent) {
    return {
      kind: "refuse",
      why: "Claude Code is mid-turn; this subagent's session compacts with Claude Code's own /compact when its next turn starts",
      say: "compactNextTurn",
      owe: false,
    };
  }

  if (facts.midTurn) {
    return {
      kind: "refuse",
      why: "Claude Code is mid-turn; this Claude session compacts with Claude Code's own /compact once the turn ends",
      say: "compactAfterTurn",
      owe: true,
    };
  }

  if (facts.exchange) {
    return { kind: "fallback", why: "a terminal exchange is on its way into dsh" };
  }

  if (facts.stale) {
    return { kind: "fallback", why: "the live process is due to be replaced" };
  }

  return { kind: "cli" };
}

/** Whether a person's message is a `/compact` line, with or without instructions. */
export const isCompactLine = (m: LooseMessage): boolean =>
  m.source?.kind === "user" && commandNameOf(textOf(m.content)) === "compact";

/** `messages` without a `/compact` that got no reply when something else the person typed goes out
 *  with it: one a Stop took back, or whose turn failed. Joined into one prompt, Claude Code reads
 *  everything after `/compact` as instructions for the summary, and the other message would never be
 *  answered. Alone, or beside a notice only, it stays. */
export function withoutOvertakenCompact<T extends LooseMessage>(messages: Array<T>): Array<T> {
  const fresh = new Set<LooseMessage>(afterLastAssistant(messages));
  const typed = [...fresh].filter((m) => m.source?.kind === "user");

  return typed.every(isCompactLine)
    ? messages
    : messages.filter((m) => !(fresh.has(m) && isCompactLine(m)));
}

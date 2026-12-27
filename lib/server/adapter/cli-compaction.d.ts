import type { LooseMessage } from "./prompt.js";
/** How one dsh compaction request is answered. `reuse`: the summary of a compaction the CLI made
 *  that dsh has not taken yet. `cli`: run `/compact` on the session's CLI now. `refuse`: fail the
 *  request, which dsh logs and steps past; `owe` asks for the compaction once the agent is idle.
 *  `fallback`: the one-shot summarizer, as before this existed. `why` goes to resume.log. */
export type CompactionRoute = {
    kind: "reuse";
    summary: string;
} | {
    kind: "cli";
} | {
    kind: "refuse";
    why: string;
    owe: boolean;
    say: "compactAlreadyDone" | "compactAfterTurn" | "compactNextTurn";
} | {
    kind: "fallback";
    why: string;
};
/** What running `/compact` on the session's CLI came to: its summary, or why there is none. */
export type CliCompaction = {
    summary: string;
} | {
    why: string;
};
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
export declare const AUTOCOMPACT_PCT_ENV = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";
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
export declare function cliCompactPct(settings: ThresholdSettings | undefined, route: {
    provider: string;
    model: string;
} | undefined, window: number | undefined, reserved?: number): number | undefined;
/** Claude Code is inside a turn: running, held on relayed tool calls or a steer, or about to run a
 *  steer written to its stdin that no tool result took (`steerPending` outlives the turn's end
 *  until dsh's next step reads it). The CLI runs that steer as a turn of its own before a
 *  `/compact`, and a dsh tool called in it waits on a dsh that waits on the compaction (#411). */
export declare const cliMidTurn: (proc: {
    busy: boolean;
    relays: {
        size: number;
    };
    parked: string | undefined;
    steerPending: boolean;
}) => boolean;
/** Pick the route; a pending CLI summary wins over the rest, since reusing it costs nothing and
 *  leaves the CLI alone. `exchange` and `stale` come last: they stay set for the whole dsh
 *  turn they arise in, so asked before `midTurn` they would run the one-shot summarizer ahead of
 *  every step of it, and that never lowers the figure dsh reads. */
export declare function compactionRoute(facts: CompactionFacts): CompactionRoute;
/** Whether a person's message is a `/compact` line, with or without instructions. */
export declare const isCompactLine: (m: LooseMessage) => boolean;
/** `messages` without a `/compact` that got no reply when something else the person typed goes out
 *  with it: one a Stop took back, or whose turn failed. Joined into one prompt, Claude Code reads
 *  everything after `/compact` as instructions for the summary, and the other message would never be
 *  answered. Alone, or beside a notice only, it stays. */
export declare function withoutOvertakenCompact<T extends LooseMessage>(messages: Array<T>): Array<T>;

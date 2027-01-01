import type { Config, PresetTools } from "./config.js";
/** The config keys a preset's entry can set, in the order the docs list them. */
export declare const PRESET_TOOL_KEYS: readonly ["builtinTools", "bridgeTools", "toolLoading", "deferTools", "followToolSet"];
/** The part of the plugin's config a preset's entry replaces. */
type ToolKeys = Pick<Config, (typeof PRESET_TOOL_KEYS)[number]>;
/**
 * The config a session under `preset` runs on: `config` itself when the map has no entry for that
 * preset, when the entry sets nothing, or when the session has no preset; else a copy with the
 * entry's keys in place of the mount's. The same object comes back when nothing applies, so a
 * caller can tell the two apart by identity, as with `engineOverlay`.
 */
export declare function presetOverlay<T extends ToolKeys>(config: T, presets: Readonly<Record<string, PresetTools>>, preset: string | null | undefined): T;
/**
 * The bridge's own tools a `bridgeTools` list leaves on: every one for `default`, else the names
 * in it that are the bridge's. A name the bridge does not have is dropped rather than refused, so
 * a list written for a newer plugin still starts an older one.
 */
export declare function bridgeToolsOn(names: ReadonlyArray<string>): ReadonlySet<string>;
export {};

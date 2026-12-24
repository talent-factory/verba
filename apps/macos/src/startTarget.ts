import type { DictationTarget } from './templateSelection';

/**
 * Where a dictation goes: what was in front when its recording started
 * (VERBA-97, `dictation_target.rs`). Template, code context, delivery and the
 * history entry all follow it, whatever is in front later. `null` instead of a
 * target: Verba itself was in front, or it could not be read; the text then
 * goes to the clipboard, never into the app in front by chance.
 */
export type StartTarget = DictationTarget & {
	/** Names the target to the native side, which also knows its window. */
	id: number;
	pid: number;
	name?: string | null;
};

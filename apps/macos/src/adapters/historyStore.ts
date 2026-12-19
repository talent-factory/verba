import type { HistoryConfig } from '../history/historyConfig';
import type { HistoryEntryInput, TargetApp } from '../history/historyEntry';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * The controller's history port over the native store (`history_cmd.rs`).
 * The policy is read per call, so a tray/config change applies to the next
 * dictation without rebuilding anything. No logic beyond that: storage,
 * search and retention live in Rust (`history.rs`).
 */
export class TauriHistoryStore {
	constructor(
		private readonly invoke: Invoke,
		private readonly config: () => HistoryConfig,
	) {}

	/** Never `null` from Rust; `null` only stands for a failed read upstream. */
	captureTarget(): Promise<TargetApp | null> {
		return this.invoke<TargetApp>('frontmost_app_info');
	}

	/**
	 * Stores `entry` unless history is switched off; retention runs right after.
	 * `audioPath` is this dictation's recording; Rust keeps it only with
	 * `saveAudio` and deletes the recording file either way.
	 */
	async record(entry: HistoryEntryInput, audioPath: string | null = null): Promise<void> {
		const cfg = this.config();
		if (!cfg.enabled) { return; }
		// Resolves `null` when Rust refused the entry (Secure Input on at write time).
		await this.invoke<number | null>('history_insert', { entry, policy: policyOf(cfg), audioPath });
	}

	/** Applies retention now (startup, config change); skipped while pruning is not allowed. */
	async prune(): Promise<void> {
		const cfg = this.config();
		if (!cfg.pruneAllowed) {
			console.warn('[Verba] history: config malformed or retention value invalid; not pruning');
			return;
		}
		await this.invoke<number>('history_prune', { policy: policyOf(cfg) });
	}
}

/**
 * The policy sent to Rust. Without {@link HistoryConfig.pruneAllowed} the
 * limits are 0 (= none), so the prune after an insert deletes nothing either.
 */
export function policyOf(cfg: HistoryConfig): { retentionDays: number; maxEntries: number; saveAudio: boolean } {
	return cfg.pruneAllowed
		? { retentionDays: cfg.retentionDays, maxEntries: cfg.maxEntries, saveAudio: cfg.saveAudio }
		: { retentionDays: 0, maxEntries: 0, saveAudio: cfg.saveAudio };
}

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

	captureTarget(): Promise<TargetApp | null> {
		return this.invoke<TargetApp | null>('frontmost_app_info');
	}

	/** Stores `entry` unless history is switched off; retention runs right after. */
	async record(entry: HistoryEntryInput): Promise<void> {
		const cfg = this.config();
		if (!cfg.enabled) { return; }
		// Resolves `null` when Rust refused the entry (Secure Input on at write time).
		await this.invoke<number | null>('history_insert', { entry, policy: policyOf(cfg) });
	}

	/** Applies retention now (startup, config change). */
	async prune(): Promise<void> {
		await this.invoke<number>('history_prune', { policy: policyOf(this.config()) });
	}
}

function policyOf(cfg: HistoryConfig): { retentionDays: number; maxEntries: number; saveAudio: boolean } {
	return { retentionDays: cfg.retentionDays, maxEntries: cfg.maxEntries, saveAudio: cfg.saveAudio };
}

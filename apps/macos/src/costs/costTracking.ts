/**
 * The macOS host's cost tracking (VERBA-51): owns the one `CostTracker` from
 * `@verba/core` and publishes a snapshot to Rust after every change.
 *
 * The main WebView is the only owner of the `verba.costRecords` key: the
 * `costs` window never writes it, it asks for a reset through Rust
 * (`costs:reset-requested` → {@link MacCostTracking.reset}), since a write
 * from another JS context would be overwritten by this tracker's next persist.
 * The window reads the last snapshot from Rust (`costs_snapshot`), so it never
 * waits on this hidden WebView.
 *
 * No `@tauri-apps/api` import (testable); `invoke` is injected.
 */
import { CostTracker, type KeyValueStore, type Notifier } from '@verba/core';
import type { CostPort } from '../controller';
import { buildCostSnapshot } from './costModel';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The store, plus whether its load failed (`TauriKeyValueStore.loadFailed`). */
export type CostStore = KeyValueStore & { readonly loadFailed?: boolean };

export const COST_STORE_UNAVAILABLE_WARNING =
	'Verba: saved costs could not be loaded — cost tracking is off until Verba is restarted (nothing stored was changed).';

export class MacCostTracking implements CostPort {
	private tracker: CostTracker | null = null;
	private publishFailureLogged = false;

	constructor(
		private readonly store: CostStore,
		private readonly invoke: Invoke,
		private readonly notifier?: Notifier,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * Builds the tracker from the loaded store and publishes the first
	 * snapshot. Must run after the store's `init()`: the tracker reads it
	 * synchronously, and one built on an empty cache would overwrite the
	 * stored records with its first persist. For the same reason no tracker
	 * is built when the store's load failed (the cache is empty, the file may
	 * not be): no costs are recorded this session, but none are lost.
	 */
	async init(): Promise<void> {
		if (this.store.loadFailed) {
			this.notifier?.warn(COST_STORE_UNAVAILABLE_WARNING);
			return;
		}
		this.tracker = new CostTracker(this.store, this.notifier, { now: this.now });
		await this.publish();
	}

	trackDeepgram(audioDurationSec: number): void {
		if (!this.tracker) { return; }
		this.tracker.trackDeepgramUsage(audioDurationSec);
		void this.publish();
	}

	trackClaude(inputTokens: number, outputTokens: number): void {
		if (!this.tracker) { return; }
		this.tracker.trackClaudeUsage(inputTokens, outputTokens);
		void this.publish();
	}

	/** Deletes every record (session and all months), then publishes. */
	async reset(): Promise<void> {
		this.tracker?.resetTotalCosts();
		await this.publish();
	}

	/**
	 * Sends the current snapshot to Rust (tray line, `costs` window). Also
	 * called when the window opens, so a month that ended while the app ran
	 * is not shown stale. Never throws.
	 */
	async publish(): Promise<void> {
		if (!this.tracker) { return; }
		try {
			const snapshot = buildCostSnapshot(this.tracker, this.now());
			await this.invoke<void>('costs_publish', { snapshot, trayLine: snapshot.trayLine });
			this.publishFailureLogged = false;
		} catch (err) {
			if (!this.publishFailureLogged) {
				this.publishFailureLogged = true;
				console.warn('[Verba] could not publish the cost overview:', err);
			}
		}
	}
}

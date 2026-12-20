import type { KeyValueStore } from '@verba/core';
import { invoke } from '@tauri-apps/api/core';
import { SerialQueue } from './serialQueue';

/**
 * macOS implementation of the core {@link KeyValueStore} seam.
 *
 * The core interface exposes a **synchronous** `get()` (modelled on VS Code's
 * `Memento`), while Tauri IPC is async. We bridge this by loading the whole
 * store into memory once via {@link init}, serving `get()` from the cache, and
 * writing through to disk on `update()`. Persistence is a JSON file in the
 * app's config dir, handled by Rust (`kv_load` / `kv_set`); wired in M2.
 */
export class TauriKeyValueStore implements KeyValueStore {
	private cache: Record<string, unknown> = {};
	/** Writes are sent one at a time, in call order. */
	private readonly writes = new SerialQueue();
	/**
	 * `true` when {@link init} could not load the persisted store, so the
	 * cache is empty although the file may hold data. A consumer that writes
	 * whole values derived from the cache (the cost tracker) must not write
	 * then, or it would replace the stored data (VERBA-51).
	 */
	loadFailed = false;

	/** Loads the persisted store into memory. Call once during app startup. */
	async init(): Promise<void> {
		try {
			this.cache = (await invoke<Record<string, unknown>>('kv_load')) ?? {};
			this.loadFailed = false;
		} catch (err) {
			console.warn('[Verba] Failed to load key-value store; starting empty:', err);
			this.cache = {};
			this.loadFailed = true;
		}
	}

	get<T>(key: string, defaultValue: T): T {
		return key in this.cache ? (this.cache[key] as T) : defaultValue;
	}

	/**
	 * Updates the cache at once and writes through. Writes are chained: the
	 * native `kv_set` runs off the main thread, so two writes sent together
	 * could finish in the wrong order and leave the older value on disk (the
	 * cost tracker writes its full record list each time, VERBA-51). A failed
	 * write rejects its own promise only; the next one is still sent.
	 */
	update(key: string, value: unknown): Thenable<void> {
		this.cache[key] = value;
		return this.writes.run(() => invoke<void>('kv_set', { key, value }));
	}
}

import { CleanupConnectionError, cleanupProviderKind, type CleanupProviderKind, type PipelineContext } from '@verba/core';
import { t } from './i18n';

/**
 * Cleanup progress (VERBA-66): characters of Claude's answer received so far.
 * `0` = no count to show (yet, or any more: the local model took over).
 */
export type CleanupProgress = (chars: number) => void;

/** The Claude cleanup as the switch needs it (`TauriCleanupService` + `CleanupKeyGate`). */
export interface CloudCleaner {
	prepareApiKey(signal?: AbortSignal): Promise<void>;
	/** With `onProgress`, Claude's answer is streamed and counted as it arrives. */
	process(transcript: string, context: PipelineContext | undefined, signal?: AbortSignal, onProgress?: CleanupProgress): Promise<string>;
}

/** Core's `LocalCleanupService` (Ollama) as the switch needs it. */
export interface LocalCleaner {
	process(transcript: string, context: PipelineContext | undefined, signal?: AbortSignal): Promise<string>;
	isReady(signal?: AbortSignal): Promise<boolean>;
}

/**
 * Who is cleaning, written by {@link CleanupSwitch.process} *before* the local
 * model starts (so a timeout during the local run can say so) — the
 * controller's `CleanupMeta` is passed in directly. `offlineFallback` is only
 * ever set together with `cleanedBy: 'local'`.
 */
export interface CleanupRoute {
	cleanedBy?: CleanupProviderKind;
	offlineFallback?: boolean;
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Routes each cleanup to Claude or the local model by the live
 * `cleanup.provider` (VERBA-15), read per call so a tray switch applies to
 * the next dictation. Mirrors `TranscriptionSwitch` (VERBA-17):
 *
 * - `local`: only Ollama; no key, no cloud call, no cost. Ollama down, the
 *   model missing or an unusable answer is an error (the controller then
 *   delivers the raw transcript), never a silent switch to Claude.
 * - `claude`: Claude; only if Claude cannot be reached at all
 *   (`CleanupConnectionError`) and the local model is ready, the same
 *   transcript is cleaned locally (flagged `offlineFallback`). Never on an
 *   API error (401/429/5xx), never the other direction.
 * - anything else: refused before anything is sent.
 */
export class CleanupSwitch {
	constructor(
		private readonly provider: () => string,
		private readonly cloud: CloudCleaner,
		private readonly local: LocalCleaner,
	) {}

	/** The configured provider, or an error naming the bad value. */
	private configured(): CleanupProviderKind {
		const value = this.provider();
		const kind = cleanupProviderKind(value);
		if (!kind) { throw new Error(t('error.cleanupProviderInvalid', { value })); }
		return kind;
	}

	/** Claude needs its key before the cleanup timeout starts; the local model needs none. */
	async prepareApiKey(signal?: AbortSignal): Promise<void> {
		if (this.configured() === 'claude') { await this.cloud.prepareApiKey(signal); }
	}

	/**
	 * `onProgress` only reaches Claude: the local model answers in one piece,
	 * so it gets no count (and an offline fallback resets it to `0`).
	 */
	async process(
		transcript: string,
		context: PipelineContext | undefined,
		signal?: AbortSignal,
		route: CleanupRoute = {},
		onProgress?: CleanupProgress,
	): Promise<string> {
		if (this.configured() === 'local') {
			route.cleanedBy = 'local';
			route.offlineFallback = false;
			return this.local.process(transcript, context, signal);
		}
		route.cleanedBy = 'claude';
		route.offlineFallback = false;
		try {
			return await this.cloud.process(transcript, context, signal, onProgress);
		} catch (err) {
			if (!(err instanceof CleanupConnectionError) || signal?.aborted) { throw err; }
			if (!(await this.local.isReady(signal))) { throw err; }
			// Logged: the HUD only says "offline", a TLS or proxy failure counts too.
			console.warn(`[Verba] Claude unreachable (${errText(err)}); cleaning locally`);
			route.cleanedBy = 'local';
			route.offlineFallback = true;
			onProgress?.(0);
			try {
				return await this.local.process(transcript, context, signal);
			} catch (localErr) {
				if (signal?.aborted) { throw localErr; }
				throw new Error(t('error.cleanupOfflineLocalFailed', { error: errText(err), local: errText(localErr) }));
			}
		}
	}
}

/** What {@link syncLocalCleanup} drives: core's `LocalCleanupService` plus host UI. */
export interface LocalCleanupSyncPorts {
	setModel(model: string): void;
	preload(): Promise<void>;
	/** HUD label / tray tooltip hint (`setLocalCleanupActive`). */
	setActive(active: boolean): void;
	/** Tells the user the selected local cleanup cannot run (localized by the caller). */
	notReady(error: string): void;
}

/**
 * Applies `cleanup.provider` / `cleanup.localModel` after startup or a config
 * change (VERBA-15): sets the model and the "simplified" UI hint and, in local
 * mode, loads the model ahead of the first dictation. A failing preload
 * (Ollama down, model not pulled, cloud model) is reported once per selected
 * model — not again on every unrelated config change. Returns the key to pass
 * as `lastKey` next time.
 */
export function syncLocalCleanup(
	config: { cleanupProvider: string; cleanupLocalModel: string },
	ports: LocalCleanupSyncPorts,
	lastKey: string | undefined,
): string | undefined {
	const local = cleanupProviderKind(config.cleanupProvider) === 'local';
	ports.setModel(config.cleanupLocalModel);
	ports.setActive(local);
	if (!local) { return undefined; }
	const key = config.cleanupLocalModel;
	const report = key !== lastKey;
	ports.preload().catch((err: unknown) => {
		console.warn(`[Verba] local cleanup preload failed: ${errText(err)}`);
		if (report) { ports.notReady(errText(err)); }
	});
	return key;
}

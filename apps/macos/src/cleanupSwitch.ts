import { CleanupConnectionError, cleanupProviderKind, type CleanupProviderKind, type PipelineContext } from '@verba/core';
import { t } from './i18n';

/** The Claude cleanup as the switch needs it (`TauriCleanupService` + `CleanupKeyGate`). */
export interface CloudCleaner {
	prepareApiKey(signal?: AbortSignal): Promise<void>;
	process(transcript: string, context: PipelineContext | undefined, signal?: AbortSignal): Promise<string>;
}

/** Core's `LocalCleanupService` (Ollama) as the switch needs it. */
export interface LocalCleaner {
	process(transcript: string, context: PipelineContext | undefined, signal?: AbortSignal): Promise<string>;
	isReady(signal?: AbortSignal): Promise<boolean>;
}

/** Who cleaned a transcript, and whether it was the offline fallback. */
export interface SwitchedCleanup {
	text: string;
	cleanedBy: CleanupProviderKind;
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
 * - `local`: only Ollama; no key, no cloud call, no cost. Ollama down or the
 *   model missing is an error (the controller then delivers the raw
 *   transcript), never a silent switch to Claude.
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

	async process(transcript: string, context: PipelineContext | undefined, signal?: AbortSignal): Promise<SwitchedCleanup> {
		if (this.configured() === 'local') {
			return { text: await this.local.process(transcript, context, signal), cleanedBy: 'local' };
		}
		try {
			return { text: await this.cloud.process(transcript, context, signal), cleanedBy: 'claude' };
		} catch (err) {
			if (!(err instanceof CleanupConnectionError) || signal?.aborted) { throw err; }
			if (!(await this.local.isReady(signal))) { throw err; }
			// Logged: the HUD only says "offline", a TLS or proxy failure counts too.
			console.warn(`[Verba] Claude unreachable (${errText(err)}); cleaning locally`);
			try {
				return { text: await this.local.process(transcript, context, signal), cleanedBy: 'local', offlineFallback: true };
			} catch (localErr) {
				if (signal?.aborted) { throw localErr; }
				throw new Error(t('error.cleanupOfflineLocalFailed', { error: errText(err), local: errText(localErr) }));
			}
		}
	}
}

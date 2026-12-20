import type { TranscriptionResult } from '@verba/core';
import { NoSpeechError } from '@verba/core';
import { t } from './i18n';

/**
 * Error prefix of `deepgram_transcribe` when Deepgram could not be reached at
 * all (offline, DNS, connection refused or timed out). Keep in sync with
 * `DEEPGRAM_OFFLINE` in `../src-tauri/src/transcribe.rs` (a Rust test checks this file).
 */
export const OFFLINE_SENTINEL = 'deepgram_offline';

/** Upper bound for a local transcription: a long dictation on a large model takes a while. */
export const LOCAL_TRANSCRIBE_TIMEOUT_MS = 120_000;

/**
 * Upper bound for a Deepgram attempt (the native request's own timeout). With
 * a local model downloaded, the whole step gets this plus the local bound, so
 * an offline fallback is never cut off by Deepgram's budget.
 */
export const CLOUD_TRANSCRIBE_TIMEOUT_MS = 30_000;

export type ProviderKind = 'deepgram' | 'local';

/**
 * `transcription.provider` → the provider to use; `undefined` for anything
 * else (a typo, or config.json unreadable at startup). Never defaults to the
 * cloud: a user who meant `local` must not have the audio uploaded.
 */
export function providerKind(configured: string): ProviderKind | undefined {
	return configured === 'local' || configured === 'deepgram' ? configured : undefined;
}

export interface CloudTranscriber {
	prepareApiKey(signal?: AbortSignal): Promise<void>;
	transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<TranscriptionResult>;
	takeBilledAudioSec(): number | undefined;
}

export interface LocalTranscriber {
	transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<TranscriptionResult>;
	isReady(): Promise<boolean>;
}

/** A transcription plus whether it came from the offline fallback. */
export type SwitchedResult = TranscriptionResult & { offlineFallback?: boolean };

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isOffline(err: unknown): boolean {
	return errText(err).includes(OFFLINE_SENTINEL);
}

/** The reason after the sentinel, for the user-facing message. */
function offlineDetail(err: unknown): string {
	const detail = errText(err);
	const at = detail.indexOf(OFFLINE_SENTINEL);
	return detail.slice(at + OFFLINE_SENTINEL.length).replace(/^:\s*/, '').trim() || OFFLINE_SENTINEL;
}

/** A message without the "Transcription failed: " prefix, to nest it in another. */
function withoutPrefix(message: string): string {
	return message.replace(/^Transcription failed:\s*/, '');
}

/**
 * Routes each dictation to Deepgram or local whisper.cpp by the live
 * `transcription.provider` (VERBA-17), read per call so a tray switch applies
 * to the next dictation.
 *
 * - `local`: only whisper; never a key prompt, never a network call, never a
 *   Deepgram cost. A missing model is an error, never a silent switch to the
 *   cloud — the audio must not leave the machine in this mode.
 * - `deepgram`: Deepgram; if it cannot be reached at all and a local model is
 *   downloaded, the same recording is transcribed locally instead (flagged
 *   `offlineFallback`, the controller tells the user). Only in this direction.
 */
export class TranscriptionSwitch {
	/** Last known: is the local model downloaded? Drives the step's time bound. */
	private localReady = false;
	/** True while an offline fallback runs, so a timeout names the local run. */
	private fallbackRunning = false;

	constructor(
		private readonly provider: () => string,
		private readonly cloud: CloudTranscriber,
		private readonly local: LocalTranscriber,
	) {}

	/** Re-reads whether the local model is downloaded (startup, config reload, finished download). */
	async refreshLocalReady(): Promise<void> {
		this.localReady = await this.local.isReady();
	}

	/** The provider transcribing right now; `local` also while an offline fallback runs. */
	kind(): ProviderKind {
		return this.fallbackRunning ? 'local' : providerKind(this.provider()) ?? 'deepgram';
	}

	/** The configured provider, or an error naming the bad value. */
	private configured(): ProviderKind {
		const value = this.provider();
		const kind = providerKind(value);
		if (!kind) {
			throw new Error(`Transcription failed: ${t('error.providerInvalid', { value })}`);
		}
		return kind;
	}

	/**
	 * The transcribe bound for the next dictation; `undefined` = the
	 * controller's default. With Deepgram and a downloaded local model, room
	 * for a full fallback after a failed Deepgram attempt.
	 */
	timeoutMs(): number | undefined {
		if (providerKind(this.provider()) === 'local') { return LOCAL_TRANSCRIBE_TIMEOUT_MS; }
		return this.localReady ? CLOUD_TRANSCRIBE_TIMEOUT_MS + LOCAL_TRANSCRIBE_TIMEOUT_MS : undefined;
	}

	async prepareApiKey(signal?: AbortSignal): Promise<void> {
		if (providerKind(this.provider()) !== 'deepgram') { return; }
		await this.cloud.prepareApiKey(signal);
	}

	async transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<SwitchedResult> {
		this.fallbackRunning = false;
		if (this.configured() === 'local') {
			return this.local.transcribe(source, glossary, signal);
		}
		try {
			return await this.cloud.transcribe(source, glossary, signal);
		} catch (err) {
			if (!isOffline(err) || signal?.aborted) { throw err; }
			const reason = offlineDetail(err);
			if (!(await this.local.isReady())) {
				throw new Error(`Transcription failed: ${t('error.deepgramOffline', { error: reason })}`);
			}
			// Logged, since the HUD only says "offline": a TLS or proxy failure
			// also counts as no connection and should be traceable.
			console.warn(`[Verba] Deepgram unreachable (${reason}); transcribing locally`);
			this.fallbackRunning = true;
			try {
				const result = await this.local.transcribe(source, glossary, signal);
				return { ...result, offlineFallback: true };
			} catch (localErr) {
				if (localErr instanceof NoSpeechError || signal?.aborted) { throw localErr; }
				throw new Error(`Transcription failed: ${t('error.deepgramOfflineLocalFailed', { error: reason, local: withoutPrefix(errText(localErr)) })}`);
			} finally {
				// Set while the local run is in flight: a transcribe timeout fires
				// before it settles, so the controller's `kind()` then says `local`.
				this.fallbackRunning = false;
			}
		}
	}

	/** Deepgram's billed seconds; a local transcription never bills anything. */
	takeBilledAudioSec(): number | undefined {
		return this.cloud.takeBilledAudioSec();
	}
}

import type { TranscriptionResult } from '@verba/core';
import { t } from './i18n';

/**
 * Error prefix of `deepgram_transcribe` when Deepgram could not be reached at
 * all (offline, DNS, connection refused). Keep in sync with `DEEPGRAM_OFFLINE`
 * in `../src-tauri/src/transcribe.rs` (a Rust test checks this file).
 */
export const OFFLINE_SENTINEL = 'deepgram_offline';

/** Upper bound for a local transcription: a long dictation on a large model takes a while. */
export const LOCAL_TRANSCRIBE_TIMEOUT_MS = 120_000;

export type ProviderKind = 'deepgram' | 'local';

/** `transcription.provider` → the provider to use; anything unknown is Deepgram. */
export function providerKind(configured: string): ProviderKind {
	return configured === 'local' ? 'local' : 'deepgram';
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

function isOffline(err: unknown): boolean {
	const detail = err instanceof Error ? err.message : String(err);
	return detail.includes(OFFLINE_SENTINEL);
}

/** The reason after the sentinel, for the user-facing message. */
function offlineDetail(err: unknown): string {
	const detail = err instanceof Error ? err.message : String(err);
	const at = detail.indexOf(OFFLINE_SENTINEL);
	return detail.slice(at + OFFLINE_SENTINEL.length).replace(/^:\s*/, '').trim() || OFFLINE_SENTINEL;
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
	constructor(
		private readonly provider: () => string,
		private readonly cloud: CloudTranscriber,
		private readonly local: LocalTranscriber,
	) {}

	kind(): ProviderKind {
		return providerKind(this.provider());
	}

	/** The transcribe bound for the active provider; `undefined` = the controller's default. */
	timeoutMs(): number | undefined {
		return this.kind() === 'local' ? LOCAL_TRANSCRIBE_TIMEOUT_MS : undefined;
	}

	async prepareApiKey(signal?: AbortSignal): Promise<void> {
		if (this.kind() === 'local') { return; }
		await this.cloud.prepareApiKey(signal);
	}

	async transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<SwitchedResult> {
		if (this.kind() === 'local') {
			return this.local.transcribe(source, glossary, signal);
		}
		try {
			return await this.cloud.transcribe(source, glossary, signal);
		} catch (err) {
			if (!isOffline(err) || signal?.aborted) { throw err; }
			if (!(await this.local.isReady())) {
				throw new Error(`Transcription failed: ${t('error.deepgramOffline', { error: offlineDetail(err) })}`);
			}
			const result = await this.local.transcribe(source, glossary, signal);
			return { ...result, offlineFallback: true };
		}
	}

	/** Deepgram's billed seconds; a local transcription never bills anything. */
	takeBilledAudioSec(): number | undefined {
		return this.cloud.takeBilledAudioSec();
	}
}

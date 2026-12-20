import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { TranscriptionResult } from '@verba/core';
import { validateTranscript } from '@verba/core';
import { t } from './i18n';

/**
 * Error prefix of `whisper_transcribe` when the model is not downloaded. Keep
 * in sync with `MODEL_MISSING` in `../src-tauri/src/whisper_local.rs` (a Rust
 * test checks this file for the literal).
 */
export const MODEL_MISSING_SENTINEL = 'whisper_model_missing';

/** Same list as `models.rs` / the VS Code extension (`WHISPER_MODELS`). */
export const LOCAL_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3-turbo'] as const;

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface ModelStatus {
	known: boolean;
	installed: boolean;
	downloading: boolean;
}

/**
 * Offline transcription with whisper.cpp inside the app (VERBA-17). Calls the
 * native `whisper_transcribe` command: the recording is read and transcribed
 * on this machine, nothing goes over the network. No API key, no cost.
 */
export class WhisperTauriProvider {
	readonly name = 'whisper.cpp (local)';

	constructor(
		private model: string,
		private language: string = 'multi',
		private readonly invoke: Invoke = tauriInvoke,
	) {}

	setModel(model: string): void {
		this.model = model;
	}

	setLanguage(language: string): void {
		this.language = language;
	}

	getModel(): string {
		return this.model;
	}

	/** Whether the configured model is downloaded; false if the check fails. */
	async isReady(): Promise<boolean> {
		try {
			const status = await this.invoke<ModelStatus>('whisper_model_status', { model: this.model });
			return status.installed;
		} catch (err) {
			console.warn('[Verba] whisper_model_status failed:', err);
			return false;
		}
	}

	/** Loads the model in the background, so the next dictation does not wait for it. */
	preload(): void {
		// Rust reports a model that fails to load itself (notification).
		void this.invoke('whisper_preload', { model: this.model }).catch((err: unknown) => {
			console.warn('[Verba] whisper_preload failed:', err);
		});
	}

	/**
	 * @param signal An abort *before* dispatch rejects without invoking; a
	 *   mid-flight abort fires `cancel_request`, which stops whisper.cpp through
	 *   its abort callback.
	 */
	async transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<TranscriptionResult> {
		if (signal?.aborted) {
			throw new DOMException('The operation was aborted.', 'AbortError');
		}
		if (!(LOCAL_MODELS as readonly string[]).includes(this.model)) {
			throw new Error(`Transcription failed: ${t('error.localModelUnknown', { model: this.model })}`);
		}
		const requestId = crypto.randomUUID();
		const onAbort = (): void => { void this.invoke('cancel_request', { requestId }).catch(() => {}); };
		signal?.addEventListener('abort', onAbort, { once: true });
		let result: TranscriptionResult;
		try {
			result = await this.invoke<TranscriptionResult>('whisper_transcribe', {
				audioPath: source,
				model: this.model,
				language: this.language,
				glossary: glossary ?? [],
				requestId,
			});
		} catch (err: unknown) {
			const detail = err instanceof Error ? err.message : String(err);
			if (detail.startsWith(MODEL_MISSING_SENTINEL)) {
				throw new Error(`Transcription failed: ${t('error.localModelMissing', { model: this.model })}`);
			}
			throw new Error(detail.startsWith('Transcription failed:') ? detail : `Transcription failed: ${detail}`);
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
		return { text: validateTranscript(result.text), detectedLanguage: result.detectedLanguage };
	}
}

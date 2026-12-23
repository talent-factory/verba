import * as fs from 'fs';
import { SecretStore, TranscriptionResult, DeepgramProvider } from '@verba/core';
import { LocalWhisperProvider } from './localWhisperProvider';

/** Transcription backend selection: `'deepgram'` for cloud API, `'local'` for whisper.cpp CLI. */
export type TranscriptionProvider = 'deepgram' | 'local';

// Re-exported for backward compatibility; the canonical definition lives in '@verba/core'.
export type { TranscriptionResult };

/** The transcription settings are invalid; dictation works again once they are corrected. */
export class TranscriptionSettingsError extends Error {
	readonly name = 'TranscriptionSettingsError';
}

/** Internal: the user left Deepgram while its key prompt was open. */
class ProviderChangedError extends Error {}

/**
 * Orchestrates transcription across the cloud (Deepgram) and local (whisper.cpp)
 * backends. `setProvider()` selects the active one; `process()` delegates to it.
 *
 * The portable Deepgram logic lives in `@verba/core` ({@link DeepgramProvider});
 * the desktop-only whisper.cpp logic lives in {@link LocalWhisperProvider}. This
 * class keeps a stable public surface for the extension and injects the host's
 * filesystem reader and API-key prompt into the core provider.
 */
export class TranscriptionService {
	readonly name = 'Deepgram Transcription';
	private _provider: TranscriptionProvider = 'deepgram';
	private _blockedReason: string | undefined;
	private readonly deepgramProvider: DeepgramProvider;
	private readonly localProvider: LocalWhisperProvider;

	constructor(secretStorage: SecretStore) {
		this.deepgramProvider = new DeepgramProvider(
			secretStorage,
			(source: string) => fs.readFileSync(source),
			async () => {
				const key = await this.promptForApiKey();
				// The prompt can stay open for long; the setting may have changed
				// meanwhile. Throws before the recording is read or sent.
				this.assertNotBlocked();
				if (this._provider !== 'deepgram') {
					throw new ProviderChangedError('Transcription provider changed during the API key prompt');
				}
				return key;
			},
		);
		this.localProvider = new LocalWhisperProvider();
	}

	/** Switches the transcription backend and lifts a {@link block}. Throws on invalid provider values. */
	setProvider(provider: TranscriptionProvider): void {
		if (provider !== 'deepgram' && provider !== 'local') {
			throw new Error(`Invalid provider: ${provider}. Must be 'deepgram' or 'local'.`);
		}
		this._provider = provider;
		this._blockedReason = undefined;
	}

	/**
	 * Refuses every transcription with `reason` until the next `setProvider()`.
	 * Used for invalid settings, so that no backend is chosen in their place.
	 */
	block(reason: string): void {
		this._blockedReason = reason;
	}

	/** Throws the reason given to {@link block}, if any. Call before recording starts. */
	assertNotBlocked(): void {
		if (this._blockedReason !== undefined) {
			throw new TranscriptionSettingsError(this._blockedReason);
		}
	}

	/**
	 * Why continuous dictation must not stream now, or `undefined` if it may. It
	 * always sends audio to Deepgram, past this service, so besides a
	 * {@link block} the local provider rules it out too (VERBA-95).
	 */
	streamingRefusal(): string | undefined {
		if (this._blockedReason !== undefined) { return this._blockedReason; }
		if (this._provider === 'local') {
			return 'Continuous dictation streams audio to Deepgram, so it is not available with "verba.transcription.provider": "local". Use single dictation, or set the provider to "deepgram".';
		}
		return undefined;
	}

	/** Throws the {@link streamingRefusal}, if any. */
	assertStreamingAllowed(): void {
		const reason = this.streamingRefusal();
		if (reason !== undefined) { throw new TranscriptionSettingsError(reason); }
	}

	/** Sets the language for Deepgram transcription. `'auto'` uses multilingual mode. */
	setLanguage(language: string): void {
		this.deepgramProvider.setLanguage(language);
	}

	/** Sets the absolute path to the GGML model file used by the local whisper.cpp provider. */
	setModelPath(modelPath: string): void {
		this.localProvider.setModelPath(modelPath);
	}

	/** Sets the path to the whisper-cli binary. Empty means automatic lookup. */
	setWhisperPath(whisperPath: string): void {
		this.localProvider.setWhisperPath(whisperPath);
	}

	/**
	 * Transcribes a WAV audio file to text using the active provider.
	 * @param input - Absolute path to the WAV file.
	 * @param glossary - Optional terms to bias transcription accuracy.
	 */
	async process(input: string, glossary?: string[]): Promise<TranscriptionResult> {
		this.assertNotBlocked();
		if (this._provider === 'local') {
			return this.localProvider.transcribe(input, glossary);
		}
		try {
			return await this.deepgramProvider.transcribe(input, glossary);
		} catch (err: unknown) {
			if (err instanceof ProviderChangedError) {
				// Nothing was sent; use the provider that is selected now.
				return this.process(input, glossary);
			}
			throw err;
		}
	}

	/** Override point for tests. In production, shows vscode.window.showInputBox. */
	protected async promptForApiKey(): Promise<string | undefined> {
		throw new Error('promptForApiKey not implemented');
	}
}

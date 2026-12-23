import * as vscode from 'vscode';
import type { TranscriptionProvider } from './transcriptionService';

/** The transcription backend to display; `'invalid'` when the provider setting is unknown. */
export type DisplayedProvider = TranscriptionProvider | 'invalid';

const PROVIDER_LABELS: Record<DisplayedProvider, string> = {
	deepgram: 'Deepgram Nova-3',
	local: 'Local (whisper.cpp)',
	invalid: 'Invalid setting',
};

/** Manages the Verba status bar item, reflecting the current dictation state. */
export class StatusBarManager {
	private item: vscode.StatusBarItem;
	private _provider: DisplayedProvider = 'deepgram';

	constructor() {
		this.item = vscode.window.createStatusBarItem(
			vscode.StatusBarAlignment.Left,
			100
		);
		this.item.command = 'dictation.start';
		this.setIdle();
		this.item.show();
	}

	/** Updates the active transcription provider shown in tooltip and transcribing state. */
	setProvider(provider: DisplayedProvider): void {
		this._provider = provider;
	}

	/** Shows the idle state, optionally displaying the active template name. */
	setIdle(templateName?: string): void {
		this.item.text = templateName
			? `$(mic) Verba: ${templateName}`
			: '$(mic) Verba';
		this.item.backgroundColor = undefined;
		const providerLabel = PROVIDER_LABELS[this._provider];
		this.item.tooltip = templateName
			? `Provider: ${providerLabel} · Template: ${templateName} — Click to start dictation`
			: `Provider: ${providerLabel} — Click to start dictation`;
	}

	/** Shows the recording state with a red background. */
	setRecording(): void {
		this.item.text = '$(circle-filled) Recording...';
		this.item.backgroundColor = new vscode.ThemeColor(
			'statusBarItem.errorBackground'
		);
		this.item.tooltip = 'Click to stop dictation';
	}

	/** Shows continuous recording state with optional segment count and processing indicator. */
	setRecordingContinuous(segmentsInserted?: number, processingSegment?: boolean): void {
		if (processingSegment && segmentsInserted !== undefined) {
			this.item.text = `$(circle-filled) Recording | Processing seg ${segmentsInserted + 1}...`;
		} else if (segmentsInserted !== undefined && segmentsInserted > 0) {
			this.item.text = `$(circle-filled) Recording (${segmentsInserted} segments inserted)`;
		} else {
			this.item.text = '$(circle-filled) Continuous Recording...';
		}
		this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
		this.item.tooltip = 'Click to stop continuous dictation';
	}

	/** Shows a spinner while transcription is in progress, indicating the active provider. */
	setTranscribing(): void {
		const suffix = this._provider === 'local' ? ' (local)' : '';
		this.item.text = `$(loading~spin) Transcribing${suffix}...`;
		this.item.backgroundColor = undefined;
		this.item.tooltip = {
			deepgram: 'Transcribing audio via Deepgram Nova-3...',
			local: 'Transcribing audio via whisper.cpp...',
			invalid: 'Invalid transcription setting',
		}[this._provider];
	}

	/** Shows a spinner during Claude post-processing, optionally with a live character count. */
	setProcessing(charCount?: number): void {
		this.item.text = charCount !== undefined
			? `$(loading~spin) Processing... ${charCount} chars`
			: '$(loading~spin) Processing...';
		this.item.backgroundColor = undefined;
		this.item.tooltip = 'Processing dictation...';
	}

	/** Shows a retry indicator when the API is temporarily overloaded. */
	setRetrying(attempt: number, maxAttempts: number): void {
		this.item.text = `$(loading~spin) API busy, retrying (${attempt}/${maxAttempts})...`;
		this.item.backgroundColor = undefined;
		this.item.tooltip = 'Anthropic API is overloaded, retrying...';
	}

	/** Disposes the underlying VS Code status bar item. */
	dispose(): void {
		this.item.dispose();
	}
}

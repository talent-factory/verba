import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { FfmpegRecorder } from './recorder';
import { StatusBarManager } from './statusBarManager';
import { PipelineContext, cleanupLanguageContext, CleanupService, Expansion, Notifier, resolveTemplateOutputLanguage, parseExpansions, parseGlossaryEntries, skippedExpansionsWarning, truncateKeyterms, generateGlossaryCandidates, type GlossaryEntry } from '@verba/core';
import { downloadModelFile } from './modelDownload';
import { TranscriptionService, TranscriptionProvider, TranscriptionResult } from './transcriptionService';
import { insertText } from './insertText';
import { WaitingTargets, undeliveredText, type VerbaTarget } from './dictationTargetHost';
import { recordDictation, clearLastDictation, computeInsertedRanges, executeUndo, UndoEditor } from './undoManager';
import { selectTemplate, chooseAutoTemplate, Template } from './templatePicker';
import { ContextProvider } from './contextProvider';
import { EmbeddingService } from './embeddingService';
import { Indexer } from './indexer';
import { GrepaiProvider } from './grepaiProvider';
import { CostTracker } from './costTracker';
import { CostOverviewPanel } from './costOverviewPanel';
import { HistoryManager, HistoryRecord } from './historyManager';
import { buildHistoryItems, buildActionItems, HistoryQuickPickItem, ActionQuickPickItem } from './historyCommands';
import { getWavDurationSec } from './wavDuration';
import { glossaryWriteTarget, workspaceScanHost } from './glossaryScanHost';
import { ContinuousRecorder, TranscriptEvent, actionWhenStreamingRefused } from './continuousRecorder';
import {
	WHISPER_MODELS, WHISPER_MODEL_BASE_URL,
	applyGlossarySelection, cleanupFile, glossaryPickItems, resolveTranscriptionSetup, resolveWorkspaceGlossary,
	transcribeWithRetry, mergeExpansions, parseExpansionsFile,
} from './extensionHelpers';
import { resolvedVerbaConfig, transcriptionLanguageOverride, overrideTranscriptionLanguage } from './verbaConfig';

const DEEPGRAM_API_KEY_STORAGE_KEY = 'verba.deepgramApiKey';

async function getDeepgramApiKey(secretStorage: vscode.SecretStorage): Promise<string> {
	const stored = await secretStorage.get(DEEPGRAM_API_KEY_STORAGE_KEY);
	if (stored) { return stored; }

	const newKey = await vscode.window.showInputBox({
		prompt: 'Enter your Deepgram API key (required for continuous dictation)',
		placeHolder: 'dg-...',
		password: true,
		ignoreFocusOut: true,
	});
	if (!newKey) {
		throw new Error('Deepgram API key is required for continuous dictation. Get one at console.deepgram.com.');
	}
	await secretStorage.store(DEEPGRAM_API_KEY_STORAGE_KEY, newKey);
	return newKey;
}

class VerbaTranscriptionService extends TranscriptionService {
	protected async promptForApiKey(): Promise<string | undefined> {
		return vscode.window.showInputBox({
			prompt: 'Enter your Deepgram API key for transcription',
			placeHolder: 'dg-...',
			password: true,
			ignoreFocusOut: true,
		});
	}
}

class VerbaCleanupService extends CleanupService {
	protected async promptForApiKey(): Promise<string | undefined> {
		return vscode.window.showInputBox({
			prompt: 'Enter your Anthropic API key for text cleanup',
			placeHolder: 'sk-ant-...',
			password: true,
			ignoreFocusOut: true,
		});
	}
}


function wrapVscodeEditor(editor: vscode.TextEditor): UndoEditor {
	return {
		getTextInRange: (startLine, startChar, endLine, endChar) =>
			editor.document.getText(new vscode.Range(startLine, startChar, endLine, endChar)),
		applyEdits: (edits) =>
			editor.edit((editBuilder) => {
				for (const e of edits) {
					editBuilder.replace(new vscode.Range(e.startLine, e.startChar, e.endLine, e.endChar), e.newText);
				}
			}),
	};
}

/** Resolves the effective language: manual setting overrides auto-detection. Returns undefined if no valid language. */
function resolveLanguage(autoDetected: string | undefined): string | undefined {
	const setting = resolvedVerbaConfig().language;
	const lang = setting !== 'auto' ? setting : autoDetected;
	if (!lang) { return undefined; }
	if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang)) {
		console.warn(`[Verba] Invalid language value "${lang}" — expected ISO 639-1 code (e.g. "de", "en"). Ignoring.`);
		return undefined;
	}
	return lang;
}

/** Activates the Verba extension: registers commands, wires up services, and initializes the status bar. */
/**
 * Quick Pick adapter for `selectTemplate`, kept as a single indirection so the picker
 * logic in `templatePicker.ts` stays free of `vscode` for testability. The active-template
 * marker is carried in each item's `description` (built in `selectTemplate`), so no
 * vscode-specific decoration is needed here.
 */
function showTemplateQuickPick(
	items: { label: string; description?: string; template: Template }[],
	options?: { placeHolder?: string; activeItems?: unknown[] },
): Thenable<any> {
	return vscode.window.showQuickPick(items as any, options as any);
}

export function activate(context: vscode.ExtensionContext) {
	const recorder = new FfmpegRecorder();
	const statusBar = new StatusBarManager();
	const transcriptionService = new VerbaTranscriptionService(context.secrets);
	const notifier: Notifier = {
		warn: (message) => { void vscode.window.showWarningMessage(message).then(undefined, () => {}); },
		info: (message) => { void vscode.window.showInformationMessage(message).then(undefined, () => {}); },
		error: (message) => { void vscode.window.showErrorMessage(message).then(undefined, () => {}); },
	};
	const cleanupService = new VerbaCleanupService(context.secrets, notifier);
	cleanupService.onRetry = (attempt, maxAttempts) => {
		statusBar.setRetrying(attempt, maxAttempts);
	};
	const costTracker = new CostTracker(context.globalState, notifier);
	/** Records the last Claude call once; also after a rejected answer, which is billed all the same. */
	const trackCleanupUsage = (): void => {
		const usage = cleanupService.lastUsage;
		cleanupService.lastUsage = undefined;
		if (usage) { costTracker.trackClaudeUsage(usage.inputTokens, usage.outputTokens); }
	};
	const maxHistoryEntries = vscode.workspace.getConfiguration('verba').get<number>('history.maxEntries', 500);
	const historyManager = new HistoryManager(context.globalState, maxHistoryEntries, notifier);
	let selectedTemplate: Template | undefined;
	let preferTerminal = false;
	let processingAbortController: AbortController | null = null;
	let currentGlossary: string[] = [];

	// Continuous dictation state
	let continuousRecorder: ContinuousRecorder | null = null;
	let continuousSegmentQueue: Promise<void> = Promise.resolve();
	let continuousSegmentsInserted = 0;
	let continuousAbortController: AbortController | null = null;
	let continuousStopInProgress = false;
	/** From the command until the session runs; `isRecording` is still false then. */
	let continuousStarting = false;
	/** The settings ended the session, not the user (VERBA-95). */
	let continuousEndedBySettings = false;
	/** The user gave up on the cleanup while the settings ended the session: hold the rest uncleaned. */
	let continuousSkipCleanup = false;

	function applyTranscriptionProvider(): void {
		const config = vscode.workspace.getConfiguration('verba.transcription');
		const setup = resolveTranscriptionSetup(
			config.get<unknown>('provider', 'deepgram'),
			config.get<unknown>('localModel', 'base'),
		);

		if (setup.kind === 'blocked') {
			// Never fall back to Deepgram here (VERBA-93): every dictation fails
			// with this message until the setting is corrected.
			transcriptionService.block(setup.message);
			statusBar.setProvider(setup.provider);
			console.warn(`[Verba] ${setup.message}`);
			vscode.window.showErrorMessage(`Verba: ${setup.message}`);
			return;
		}

		if (setup.kind === 'local') {
			transcriptionService.setModelPath(path.join(context.globalStorageUri.fsPath, 'models', setup.model.file));
			transcriptionService.setWhisperPath(config.get<string>('whisperPath', ''));
		}
		transcriptionService.setProvider(setup.kind);
		statusBar.setProvider(setup.kind);
		console.log(`[Verba] Transcription provider: ${setup.kind}${setup.kind === 'local' ? ` (model: ${setup.model.name})` : ''}`);
	}
	applyTranscriptionProvider();

	let transcriptionLanguage = 'auto';
	function applyLanguageSetting(): string {
		const override = transcriptionLanguageOverride();
		if (override !== undefined) {
			// New explicit setting: 'multi' is Deepgram's multilingual mode, which
			// this host expresses as 'auto'.
			const language = overrideTranscriptionLanguage(override);
			transcriptionService.setLanguage(language);
			transcriptionLanguage = language;
			console.log(`[Verba] Transcription language (transcription.language): ${language}`);
			return language;
		}
		// Legacy: derive transcription language from verba.language (back-compat).
		const raw = resolvedVerbaConfig().language;
		let language = raw;
		if (raw !== 'auto' && !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(raw)) {
			console.warn(`[Verba] Invalid language setting "${raw}", falling back to auto`);
			vscode.window.showWarningMessage(
				`Verba: Language "${raw}" is not a valid language code (e.g. "de", "en", "fr"). Falling back to auto-detect.`
			);
			language = 'auto';
		}
		transcriptionService.setLanguage(language);
		transcriptionLanguage = language;
		console.log(`[Verba] Transcription language: ${language === 'auto' ? 'multi (auto-detect)' : language}`);
		return language;
	}
	applyLanguageSetting();

	function applyGlossary(): void {
		currentGlossary = loadGlossary();
		cleanupService.setGlossary(currentGlossary);
		if (currentGlossary.length > 0) {
			console.log(`[Verba] Glossary loaded: ${currentGlossary.length} terms`);
		}
		warnIfKeytermsTruncated();
	}

	/** How many terms fit depends on the glossary and the transcription language (VERBA-83). */
	let keytermsSent = 0;
	function warnIfKeytermsTruncated(onlyIfChanged = false): void {
		const sent = truncateKeyterms(currentGlossary, transcriptionLanguage).length;
		const changed = sent !== keytermsSent;
		keytermsSent = sent;
		if (sent < currentGlossary.length && (changed || !onlyIfChanged)) {
			vscode.window.showWarningMessage(
				`Verba: Deepgram's keyterm limit takes only the first ${sent} of ${currentGlossary.length} glossary terms; the rest still guide the cleanup. Put the terms Deepgram must hear first or mark them important.`
			);
		}
	}
	applyGlossary();

	function loadExpansions(): Expansion[] {
		const warnSkipped = (skipped: number, source: string): void => {
			if (skipped === 0) { return; }
			const message = skippedExpansionsWarning(skipped, source);
			console.warn(`[Verba] ${message}`);
			vscode.window.showWarningMessage(`Verba: ${message}`);
		};

		const globalExpansions = resolvedVerbaConfig().expansions;
		// The resolved config only holds the usable entries; count the others for the user.
		warnSkipped(parseExpansions(vscode.workspace.getConfiguration('verba').get('expansions')).skipped, 'verba.expansions');

		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		let workspaceExpansions: Expansion[] = [];
		if (workspaceRoot) {
			const expansionsPath = path.join(workspaceRoot, '.verba-expansions.json');
			try {
				const { valid, skipped, warning } = parseExpansionsFile(fs.readFileSync(expansionsPath, 'utf-8'));
				workspaceExpansions = valid;
				if (warning) {
					console.warn(`[Verba] ${warning}, ignoring`);
					vscode.window.showWarningMessage(`Verba: ${warning}. Workspace expansions ignored.`);
				}
				warnSkipped(skipped, '.verba-expansions.json');
			} catch (err: unknown) {
				if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
					// File doesn't exist — normal state
				} else {
					const detail = err instanceof Error ? err.message : String(err);
					console.warn('[Verba] Failed to read .verba-expansions.json:', err);
					vscode.window.showWarningMessage(
						`Verba: Could not load .verba-expansions.json (${detail}). Workspace expansions will not be applied.`
					);
				}
			}
		}

		// Workspace expansions override global ones with the same abbreviation. Both lists
		// are already filtered, so an unusable workspace entry never hides a global one.
		return mergeExpansions(globalExpansions, workspaceExpansions);
	}

	function applyExpansions(): void {
		const expansions = loadExpansions();
		cleanupService.setExpansions(expansions);
		if (expansions.length > 0) {
			console.log(`[Verba] Expansions loaded: ${expansions.length} entries`);
		}
	}
	applyExpansions();

	const embeddingService = new EmbeddingService(context.secrets);

	function setupContextProvider(): ContextProvider {
		const config = vscode.workspace.getConfiguration('verba.contextSearch');
		const providerSetting = config.get<string>('provider', 'auto');
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

		if (!workspaceRoot) {
			return new ContextProvider({ type: 'none' });
		}

		const useGrepai = providerSetting === 'grepai'
			|| (providerSetting === 'auto' && GrepaiProvider.isAvailable(workspaceRoot));

		if (useGrepai) {
			console.log('[Verba] Using grepai for context search');
			return new ContextProvider({ type: 'grepai', grepai: new GrepaiProvider(workspaceRoot) });
		}

		const indexDir = path.join(workspaceRoot, '.verba');
		const indexer = new Indexer(workspaceRoot, indexDir, embeddingService);
		console.log('[Verba] Using OpenAI Embeddings for context search');
		return new ContextProvider({ type: 'openai', embeddingService, indexer });
	}

	let contextProvider = setupContextProvider();

	function loadTemplates(): Template[] {
		return resolvedVerbaConfig().templates;
	}

	function loadGlossary(): string[] {
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		let content: string | undefined;
		if (workspaceRoot) {
			const glossaryPath = path.join(workspaceRoot, '.verba-glossary.json');
			try {
				content = fs.readFileSync(glossaryPath, 'utf-8');
			} catch (err: unknown) {
				if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
					// File doesn't exist — normal state, no workspace glossary
				} else {
					const detail = err instanceof Error ? err.message : String(err);
					console.warn('[Verba] Failed to read .verba-glossary.json:', err);
					vscode.window.showWarningMessage(
						`Verba: Could not load .verba-glossary.json (${detail}). Workspace glossary terms will not be applied.`
					);
				}
			}
		}

		// Workspace terms merged with the global entries (with their important
		// flags, VERBA-70): important terms first, then global before workspace (VERBA-75).
		const { terms, warning } = resolveWorkspaceGlossary(content, resolvedVerbaConfig().glossaryEntries);
		if (warning) {
			console.warn(`[Verba] ${warning}, ignoring`);
			vscode.window.showWarningMessage(`Verba: ${warning}. Workspace glossary ignored.`);
		}
		return terms;
	}

	// Show provider and active template (if any) in status bar on startup
	statusBar.setIdle(context.workspaceState.get<string>('verba.lastTemplateName'));

	recorder.onUnexpectedStop = (error) => {
		waitingTargets.release(recordingTarget);
		recordingTarget = undefined;
		selectedTemplate = undefined;
		capturedSelectedText = undefined;
		statusBar.setIdle();
		console.error('[Verba] Unexpected recording stop:', error);
		vscode.window.showErrorMessage(`Verba: ${error.message}`);
	};

	// Where the running recording's text goes (VERBA-97).
	let recordingTarget: VerbaTarget | undefined;
	const waitingTargets = new WaitingTargets();
	context.subscriptions.push(waitingTargets);
	/** A second stop would take over the recording from the first, which holds the target. */
	let stopInProgress = false;

	// Text selected in the editor when recording started (captured early so it
	// survives editor focus changes during recording).
	let capturedSelectedText: string | undefined;

	// Dictations between stop and insertion, without those waiting for a retry.
	let dictationsInProgress = 0;
	let dictationStarting = false;

	// Recordings not deleted yet. One can wait for a retry for long, so closing
	// VS Code must delete it.
	const pendingRecordings = new Set<string>();
	context.subscriptions.push({ dispose: () => pendingRecordings.forEach(cleanupFile) });

	/**
	 * Transcribes a finished recording. If the settings became invalid during the
	 * recording, it is kept while the message is open.
	 */
	const transcribeRecording = (
		filePath: string, templateName: string | undefined,
	): Promise<TranscriptionResult | undefined> => {
		// Also keeps the message unique: VS Code closes a message when an identical
		// one appears, which would count as giving up this recording.
		const stoppedAt = new Date().toLocaleTimeString();
		return transcribeWithRetry(
			() => {
				statusBar.setTranscribing();
				return transcriptionService.process(filePath, currentGlossary);
			},
			async (message) => {
				if (!recorder.isRecording && !continuousRecorder?.isRecording) {
					statusBar.setIdle(templateName);
				}
				dictationsInProgress--;
				try {
					const choice = await vscode.window.showErrorMessage(
						`Verba: ${message.replace(/[.\s]+$/, '')}. Your recording from ${stoppedAt} is kept while this message is open.`, 'Retry',
					);
					return choice === 'Retry';
				} finally {
					dictationsInProgress++;
				}
			},
			() => dictationsInProgress > 1 || dictationStarting
				|| recorder.isRecording || !!continuousRecorder?.isRecording,
		);
	};

	const addToHistory = (
		rawTranscript: string, cleanedText: string, templateName: string | undefined,
		target: 'editor' | 'terminal', languageId: string | undefined,
	): void => {
		try {
			historyManager.addRecord({
				timestamp: Date.now(),
				rawTranscript,
				cleanedText,
				templateName: templateName ?? 'Default Cleanup',
				target,
				languageId,
				workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.name,
			});
		} catch (historyErr: unknown) {
			console.warn('[Verba] Failed to record dictation in history:', historyErr);
		}
	};

	const handleDictation = async (forTerminal: boolean) => {
		// Cancel ongoing processing if user triggers shortcut during streaming
		if (processingAbortController) {
			processingAbortController.abort();
			processingAbortController = null;
			return;
		}

		if (stopInProgress) { return; }

		if (recorder.isRecording) {
			let filePath: string | undefined;
			// Own copies: another dictation may start while this one is processed
			// or waits for a retry.
			const template = selectedTemplate;
			const selectedText = capturedSelectedText;
			const toTerminal = preferTerminal;
			const target = recordingTarget;
			recordingTarget = undefined;
			capturedSelectedText = undefined;
			dictationsInProgress++;
			try {
				stopInProgress = true;
				try {
					filePath = await recorder.stop();
				} finally {
					stopInProgress = false;
				}
				pendingRecordings.add(filePath);

				const fileStats = fs.statSync(filePath);
				console.log(`[Verba] WAV file: ${filePath} (${fileStats.size} bytes)`);

				// Step 1: Transcribe (uses cached glossary from applyGlossary)
				const transcriptionResult = await transcribeRecording(filePath, template?.name);
				if (!transcriptionResult) { return; } // Given up; the recording is deleted below
				const rawTranscript = transcriptionResult.text;
				console.log(`[Verba] Transcript (${rawTranscript.length} chars, lang=${transcriptionResult.detectedLanguage ?? 'unknown'}): ${rawTranscript.substring(0, 200)}`);

				// Track Deepgram usage from WAV file duration (only for Deepgram API, not local whisper.cpp)
				const transcriptionProvider = vscode.workspace.getConfiguration('verba.transcription').get<string>('provider', 'deepgram');
				if (transcriptionProvider === 'deepgram') {
					const wavDurationSec = getWavDurationSec(filePath);
					if (wavDurationSec > 0) {
						costTracker.trackDeepgramUsage(wavDurationSec);
					} else {
						console.warn('[Verba] WAV duration is 0 — Deepgram cost tracking skipped for this recording');
					}
				}

				// Step 2: Context retrieval (only for context-aware templates)
				let contextSnippets: string[] | undefined;
				if (template?.contextAware && contextProvider.isAvailable()) {
					const maxResults = vscode.workspace.getConfiguration('verba.contextSearch').get<number>('maxResults', 5);
					try {
						contextSnippets = await contextProvider.search(rawTranscript, maxResults);
						console.log(`[Verba] Retrieved ${contextSnippets.length} context snippets`);
					} catch (err: unknown) {
						console.warn('[Verba] Context search failed, proceeding without context:', err);
						vscode.window.showWarningMessage('Verba: Context search failed — proceeding without code context.');
					} finally {
						if (embeddingService.lastUsage) {
							costTracker.trackEmbeddingUsage(embeddingService.lastUsage.promptTokens);
							embeddingService.lastUsage = undefined;
						}
					}
				}

				// Step 3: Claude post-processing (pass captured selection as context only with a template)
				const pipelineContext: PipelineContext = {
					templatePrompt: template?.prompt,
					outputLanguage: resolveTemplateOutputLanguage(template?.outputLanguage),
					contextSnippets,
					selectedText,
					detectedLanguage: resolveLanguage(cleanupLanguageContext(transcriptionResult).detectedLanguage),
				};
				statusBar.setProcessing();
				const abortController = new AbortController();
				processingAbortController = abortController;

				let transcript: string;
				try {
					transcript = await cleanupService.processStreaming(
						rawTranscript,
						pipelineContext,
						(charCount) => statusBar.setProcessing(charCount),
						abortController.signal,
					);
				} catch (err: unknown) {
					if (err instanceof Error && err.name === 'AbortError') {
						statusBar.setIdle(template?.name);
						vscode.window.showInformationMessage('Verba: Dictation cancelled.');
						return;
					}
					if (selectedText) {
						// Not inserted over the selection, but not lost either (VERBA-89).
						addToHistory(rawTranscript, rawTranscript, template?.name, toTerminal ? 'terminal' : 'editor', target?.languageId);
						await vscode.env.clipboard.writeText(rawTranscript);
						const message = err instanceof Error ? err.message : String(err);
						throw new Error(`${message} Your raw transcript is on the clipboard.`, { cause: err });
					}
					throw err;
				} finally {
					processingAbortController = null;
					trackCleanupUsage();
				}
				// With a selection the answer may repeat its text: length only (VERBA-89).
				console.log(`[Verba] Final text (${transcript.length} chars)${selectedText ? '' : `: ${transcript.substring(0, 200)}`}`);

				const executeCommand = vscode.workspace.getConfiguration('verba.terminal').get<boolean>('executeCommand', false);

				const insertion = await target?.insert(transcript, executeCommand)
					?? { status: 'unreachable' as const, reason: 'the start position is unknown' };
				addToHistory(
					rawTranscript, transcript, template?.name,
					insertion.status === 'inserted' ? insertion.target : (toTerminal ? 'terminal' : 'editor'),
					target?.languageId,
				);

				if (insertion.status === 'unreachable') {
					await undeliveredText().keep(transcript, insertion.reason);
					statusBar.setIdle(template?.name);
					return;
				}

				// Record dictation for undo
				if (insertion.target === 'editor') {
					recordDictation({
						type: 'editor',
						documentUri: insertion.document.uri.toString(),
						insertedText: transcript,
						insertedRanges: computeInsertedRanges(insertion.replaced, transcript),
						originalTexts: insertion.replaced.map(s => s.originalText),
					});
				} else {
					recordDictation({
						type: 'terminal',
						terminal: insertion.terminal,
						insertedText: transcript,
						wasExecuted: executeCommand,
					});
				}

				statusBar.setIdle(template?.name);
				vscode.window.setStatusBarMessage(
					'$(check) Verba: transcription inserted', 5000
				);
			} catch (err: unknown) {
				statusBar.setIdle();
				console.error('[Verba] Transcription failed:', err);
				const message = err instanceof Error ? err.message : String(err);
				vscode.window.showErrorMessage(`Verba: ${message}`);
			} finally {
				dictationsInProgress--;
				waitingTargets.release(target);
				if (filePath) {
					cleanupFile(filePath);
					pendingRecordings.delete(filePath);
				}
			}
		} else {
			// Prevent starting if continuous recording is active
			if (continuousRecorder?.isRecording) {
				vscode.window.showWarningMessage('Verba: Continuous recording in progress. Stop it first.');
				return;
			}

			// The end of the drain would show idle over a running recording.
			if (continuousStopInProgress) {
				vscode.window.showWarningMessage(
					'Verba: Continuous dictation is still finishing. Try again in a moment, or press its shortcut to cancel the post-processing.'
				);
				return;
			}
			dictationStarting = true;
			let target: VerbaTarget | undefined;
			try {
				transcriptionService.assertNotBlocked();
				preferTerminal = forTerminal;
				const templates = loadTemplates();
				const lastUsedName = context.workspaceState.get<string>('verba.lastTemplateName');

				let template: Template | undefined;

				// Auto-select template based on active file type (if enabled).
				// Auto-selected templates are transient — they do not update lastTemplateName,
				// so the user's manual template choice remains the stable fallback.
				const autoSelect = vscode.workspace.getConfiguration('verba').get<boolean>('autoSelectTemplate', true);
				if (autoSelect) {
					const languageId = forTerminal ? undefined : vscode.window.activeTextEditor?.document.languageId;
					template = chooseAutoTemplate(templates, { forTerminal, languageId });
					if (template) {
						console.log(`[Verba] Auto-selected template "${template.name}" (${forTerminal ? 'terminal→agent' : `file-type ${languageId}`})`);
					}
				}

				// Fallback: last manually selected template
				if (!template && lastUsedName) {
					template = templates.find(t => t.name === lastUsedName);
				}

				// Final fallback: show picker
				if (!template) {
					template = await selectTemplate(
						templates,
						undefined,
						showTemplateQuickPick,
					);
					if (!template) {
						return;
					}
					await context.workspaceState.update('verba.lastTemplateName', template.name);
				}
				selectedTemplate = template;

				// Capture the target and the selected text before recording starts
				// (both survive editor changes during recording)
				target = waitingTargets.capture(forTerminal);
				const activeEditor = vscode.window.activeTextEditor;
				if (activeEditor && !forTerminal) {
					const sel = activeEditor.selection;
					if (!sel.isEmpty) {
						capturedSelectedText = activeEditor.document.getText(sel);
					} else {
						capturedSelectedText = undefined;
					}
				} else {
					capturedSelectedText = undefined;
				}

				// Guard: template referencing <selection> requires actual selection
				if (!capturedSelectedText && selectedTemplate?.prompt.includes('<selection>')) {
					vscode.window.showWarningMessage(
						'Verba: This template requires text to be selected in the editor.'
					);
					return;
				}

				let audioDevice = resolvedVerbaConfig().audioDevice;
				if (!audioDevice && process.platform === 'win32') {
					audioDevice = await pickAudioDevice(true);
					if (!audioDevice) {
						capturedSelectedText = undefined;
						return;
					}
				}
				// The setting may have become invalid while a picker was open.
				transcriptionService.assertNotBlocked();
				await recorder.start(audioDevice);
				waitingTargets.release(recordingTarget);
				recordingTarget = target;
				statusBar.setRecording();
				vscode.window.showInformationMessage(
					`Verba: Recording started (${template.name})...`
				);
			} catch (err: unknown) {
				dictationStarting = false; // The message below can stay open for long
				capturedSelectedText = undefined;
				statusBar.setIdle(selectedTemplate?.name);
				console.error('[Verba] Start recording failed:', err);
				const message = err instanceof Error ? err.message : String(err);

				if (message.includes('ffmpeg not found')) {
					const action = await vscode.window.showErrorMessage(
						`Verba: ${message}`,
						'Install Instructions'
					);
					if (action === 'Install Instructions') {
						const url = process.platform === 'win32'
							? 'https://ffmpeg.org/download.html'
							: process.platform === 'linux'
								? 'https://ffmpeg.org/download.html#build-linux'
								: 'https://formulae.brew.sh/formula/ffmpeg';
						vscode.env.openExternal(vscode.Uri.parse(url));
					}
				} else {
					vscode.window.showErrorMessage(`Verba: ${message}`);
				}
			} finally {
				dictationStarting = false;
				if (target !== recordingTarget) { waitingTargets.release(target); }
			}
		}
	};

	async function pickAudioDevice(firstRun: boolean): Promise<string | undefined> {
		const devices = recorder.listAudioDevices();
		if (devices.length === 0) {
			vscode.window.showWarningMessage('Verba: No audio devices found. Is ffmpeg installed?');
			return undefined;
		}

		const currentDevice = resolvedVerbaConfig().audioDevice ?? '';
		const items = devices.map(name => ({
			label: name,
			description: name === currentDevice ? '(current)' : undefined,
		}));

		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: firstRun
				? 'Which microphone should Verba use for dictation?'
				: 'Select microphone for dictation',
			title: 'Verba: Audio Device',
		});
		if (!picked) {
			return undefined;
		}

		if (firstRun) {
			await vscode.workspace.getConfiguration('verba').update(
				'audioDevice', picked.label, vscode.ConfigurationTarget.Global,
			);
		} else {
			const target = await vscode.window.showQuickPick(
				[
					{ label: 'User Settings', description: 'Applies globally', target: vscode.ConfigurationTarget.Global },
					{ label: 'Workspace Settings', description: 'Applies to this project only', target: vscode.ConfigurationTarget.Workspace },
				],
				{ placeHolder: 'Where should this setting be saved?' },
			);
			if (!target) {
				return undefined;
			}
			await vscode.workspace.getConfiguration('verba').update(
				'audioDevice', picked.label, target.target,
			);
		}

		vscode.window.showInformationMessage(`Verba: Audio device set to "${picked.label}"`);
		return picked.label;
	}

	// Index Project command
	const indexProjectCommand = vscode.commands.registerCommand('dictation.indexProject', async () => {
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!workspaceRoot) {
			vscode.window.showWarningMessage('Verba: Open a workspace to index.');
			return;
		}

		contextProvider = setupContextProvider();

		if (contextProvider.providerType === 'grepai') {
			vscode.window.showInformationMessage('Verba: grepai is active — use "grepai init && grepai watch" to manage the index.');
			return;
		}

		const indexDir = path.join(workspaceRoot, '.verba');
		const indexer = new Indexer(workspaceRoot, indexDir, embeddingService);

		await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: 'Verba: Indexing project...',
			cancellable: false,
		}, async (progress) => {
			const files = await vscode.workspace.findFiles(
				'**/*.{ts,js,py,java,go,rs,cpp,c,h,cs,rb,php,swift,kt,scala,md}',
				'{**/node_modules/**,**/dist/**,**/out/**,**/.git/**,**/.verba/**}',
			);
			const relativePaths = files.map(f => vscode.workspace.asRelativePath(f));

			const totalChunks = await indexer.indexAll(relativePaths, (done, total) => {
				progress.report({ increment: (1 / total) * 100, message: `${done}/${total} files` });
			});

			vscode.window.showInformationMessage(`Verba: Indexed ${relativePaths.length} files (${totalChunks} chunks).`);
		});
	});

	// Incremental indexing on file save
	const saveWatcher = vscode.workspace.onDidSaveTextDocument(async (doc) => {
		if (!contextProvider.isAvailable() || contextProvider.providerType === 'grepai') {
			return;
		}

		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!workspaceRoot) { return; }

		const relativePath = vscode.workspace.asRelativePath(doc.uri);
		if (relativePath.startsWith('.verba/') || relativePath.includes('node_modules')) { return; }

		try {
			const indexDir = path.join(workspaceRoot, '.verba');
			const indexer = new Indexer(workspaceRoot, indexDir, embeddingService);
			const count = await indexer.indexFile(relativePath);
			if (count > 0) {
				indexer.save();
				console.log(`[Verba] Re-indexed ${relativePath} (${count} chunks)`);
			}
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			console.warn(`[Verba] Incremental indexing failed for ${relativePath}:`, err);
			if (err instanceof Error && ((err as any).status === 401 || (err as any).status === 429)) {
				vscode.window.showWarningMessage(`Verba: Index update failed — ${message}`);
			}
		}
	});

	const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (workspaceRoot) {
		function watchWorkspaceFile(filename: string, callback: () => void): void {
			const pattern = new vscode.RelativePattern(workspaceRoot!, filename);
			const watcher = vscode.workspace.createFileSystemWatcher(pattern);
			const safeCallback = () => {
				try { callback(); } catch (err) {
					console.error(`[Verba] Failed to reload ${filename}:`, err);
					vscode.window.showWarningMessage(`Verba: Failed to reload ${filename}. Settings may be stale — try restarting VS Code.`);
				}
			};
			watcher.onDidChange(safeCallback);
			watcher.onDidCreate(safeCallback);
			watcher.onDidDelete(safeCallback);
			context.subscriptions.push(watcher);
		}

		watchWorkspaceFile('.verba-glossary.json', applyGlossary);
		watchWorkspaceFile('.verba-expansions.json', applyExpansions);
	}

	const settingsWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
		if (e.affectsConfiguration('verba.expansions')) {
			try { applyExpansions(); } catch (err) {
				console.error('[Verba] Failed to reload expansions from settings:', err);
				vscode.window.showWarningMessage('Verba: Failed to reload expansions from settings. Changes may not take effect until VS Code is restarted.');
			}
		}
		if (e.affectsConfiguration('verba.transcription')) {
			try { applyTranscriptionProvider(); } catch (err) {
				console.error('[Verba] Failed to reload transcription provider from settings:', err);
				vscode.window.showWarningMessage('Verba: Failed to reload transcription settings. Changes may not take effect until VS Code is restarted.');
			}
			try { applyLanguageSetting(); } catch (err) {
				console.error('[Verba] Failed to reload language setting:', err);
				vscode.window.showWarningMessage('Verba: Failed to reload language setting. Changes may not take effect until VS Code is restarted.');
			}
			endContinuousIfRefused();
			// A stopping session sets the status bar to idle itself.
			if (!continuousStopInProgress) { statusBar.setIdle(selectedTemplate?.name); }
		}
		if (e.affectsConfiguration('verba.language')) {
			try { applyLanguageSetting(); } catch (err) {
				console.error('[Verba] Failed to reload language setting:', err);
				vscode.window.showWarningMessage('Verba: Failed to reload language setting. Changes may not take effect until VS Code is restarted.');
			}
		}
		// After the language: the number of terms that fit depends on it (VERBA-83).
		if (e.affectsConfiguration('verba.glossary')) {
			try { applyGlossary(); } catch (err) {
				console.error('[Verba] Failed to reload glossary from settings:', err);
				vscode.window.showWarningMessage('Verba: Failed to reload glossary from settings. Changes may not take effect until VS Code is restarted.');
			}
		} else if (e.affectsConfiguration('verba.transcription') || e.affectsConfiguration('verba.language')) {
			warnIfKeytermsTruncated(true);
		}
	});
	context.subscriptions.push(settingsWatcher);

	const selectDeviceCommand = vscode.commands.registerCommand('dictation.selectAudioDevice', () => pickAudioDevice(false));

	const selectTemplateCommand = vscode.commands.registerCommand('dictation.selectTemplate', async () => {
		const templates = loadTemplates();
		const lastUsedName = context.workspaceState.get<string>('verba.lastTemplateName');
		const template = await selectTemplate(
			templates,
			lastUsedName,
			showTemplateQuickPick,
		);
		if (!template) {
			return;
		}
		await context.workspaceState.update('verba.lastTemplateName', template.name);
		selectedTemplate = template;
		statusBar.setIdle(template.name);
		vscode.window.showInformationMessage(`Verba: Template set to "${template.name}"`);
	});

	const downloadModelCommand = vscode.commands.registerCommand('dictation.downloadModel', async () => {
		const items = WHISPER_MODELS.map(m => ({
			label: m.name,
			description: m.size,
			detail: m.name === 'base' ? 'Recommended — good balance of speed and accuracy' : undefined,
			model: m,
		}));

		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: 'Select Whisper model to download',
			title: 'Verba: Download Whisper Model',
		});
		if (!picked) {
			return;
		}

		const abort = new AbortController();
		try {
			const modelsDir = path.join(context.globalStorageUri.fsPath, 'models');
			fs.mkdirSync(modelsDir, { recursive: true });

			const destPath = path.join(modelsDir, picked.model.file);
			if (fs.existsSync(destPath)) {
				const overwrite = await vscode.window.showWarningMessage(
					`Model "${picked.model.name}" already exists. Download again?`,
					'Yes', 'No',
				);
				if (overwrite !== 'Yes') {
					return;
				}
			}

			const url = `${WHISPER_MODEL_BASE_URL}/${picked.model.file}?download=true`;
			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Notification,
				title: `Verba: Downloading ${picked.model.name} model (${picked.model.size})...`,
				cancellable: true,
			}, async (progress, token) => {
				token.onCancellationRequested(() => abort.abort());
				let reported = 0;
				await downloadModelFile(url, destPath, {
					signal: abort.signal,
					onPercent: percent => {
						progress.report({ increment: percent - reported });
						reported = percent;
					},
				});
			});
			vscode.window.showInformationMessage(
				`Verba: Model "${picked.model.name}" downloaded successfully.`
			);
		} catch (err: unknown) {
			if (abort.signal.aborted) {
				vscode.window.showInformationMessage('Verba: Model download cancelled.');
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			console.error('[Verba] Model download failed:', err);
			vscode.window.showErrorMessage(`Verba: ${message}`);
		}
	});

	const manageApiKeysCommand = vscode.commands.registerCommand('dictation.manageApiKeys', async () => {
		try {
			const keys = [
				{ label: 'Deepgram', storageKey: DEEPGRAM_API_KEY_STORAGE_KEY, prefix: 'dg-' },
				{ label: 'Anthropic', storageKey: 'anthropic-api-key', prefix: 'sk-ant-' },
				{ label: 'OpenAI (Embeddings)', storageKey: 'openai-api-key', prefix: 'sk-' },
			];

			const items = await Promise.all(keys.map(async (k) => {
				const stored = await context.secrets.get(k.storageKey);
				const status = stored
					? `${stored.slice(0, k.prefix.length + 2)}...${stored.slice(-4)}`
					: 'Not configured';
				return {
					label: `$(key) ${k.label} API Key`,
					description: status,
					detail: stored ? 'Configured' : 'No key stored',
					storageKey: k.storageKey,
					hasKey: !!stored,
					keyLabel: k.label,
					prefix: k.prefix,
				};
			}));

			const picked = await vscode.window.showQuickPick(items, {
				placeHolder: 'Select an API key to manage',
				title: 'Verba: Manage API Keys',
			});
			if (!picked) { return; }

			const actions = picked.hasKey
				? [
					{ label: '$(edit) Update Key', action: 'update' as const },
					{ label: '$(trash) Delete Key', action: 'delete' as const },
				]
				: [
					{ label: '$(add) Set Key', action: 'update' as const },
				];

			const action = await vscode.window.showQuickPick(actions, {
				placeHolder: `${picked.keyLabel} API Key`,
				title: 'Verba: Manage API Keys',
			});
			if (!action) { return; }

			if (action.action === 'delete') {
				await context.secrets.delete(picked.storageKey);
				vscode.window.showInformationMessage(`Verba: ${picked.keyLabel} API key deleted.`);
			} else {
				const newKey = await vscode.window.showInputBox({
					prompt: `Enter your ${picked.keyLabel} API key`,
					placeHolder: `${picked.prefix}...`,
					password: true,
					ignoreFocusOut: true,
				});
				if (!newKey) { return; }
				await context.secrets.store(picked.storageKey, newKey);
				vscode.window.showInformationMessage(`Verba: ${picked.keyLabel} API key updated.`);
			}
		} catch (err: unknown) {
			console.error('[Verba] manageApiKeys failed:', err);
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Verba: Could not manage API keys: ${message}`);
		}
	});

	const editorCommand = vscode.commands.registerCommand('dictation.start', () => handleDictation(false));
	const terminalCommand = vscode.commands.registerCommand('dictation.startFromTerminal', () => handleDictation(true));

	const showCostOverviewCommand = vscode.commands.registerCommand('dictation.showCostOverview', () => {
		try {
			CostOverviewPanel.createOrShow(costTracker);
		} catch (err: unknown) {
			console.error('[Verba] Failed to open Cost Overview panel:', err);
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Verba: Could not open Cost Overview: ${message}`);
		}
	});

	const generateGlossaryCommand = vscode.commands.registerCommand('dictation.generateGlossary', async () => {
		try {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				vscode.window.showWarningMessage('Verba: Open a workspace to generate glossary.');
				return;
			}
			const workspaceRoot = folder.uri.fsPath;

			const glossaryPath = path.join(workspaceRoot, '.verba-glossary.json');
			glossaryWriteTarget(workspaceRoot); // refuse before the scan and the dialogs
			const readGlossaryFile = (): string | undefined => {
				try {
					return fs.readFileSync(glossaryPath, 'utf-8');
				} catch (err: unknown) {
					if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') { return undefined; }
					throw err;
				}
			};
			const parseEntries = (content: string | undefined): GlossaryEntry[] => {
				if (content === undefined) { return []; }
				const parsed: unknown = JSON.parse(content);
				if (!Array.isArray(parsed)) { throw new Error('Not a JSON array'); }
				return parsed.filter((t): t is GlossaryEntry => parseGlossaryEntries([t]).length > 0);
			};

			// An unreadable file ends the command here (it could not be replaced safely).
			let content = readGlossaryFile();
			let existing: GlossaryEntry[] = [];
			try {
				existing = parseEntries(content);
			} catch (parseErr: unknown) {
				const detail = parseErr instanceof SyntaxError ? 'Invalid JSON syntax' : 'Not a JSON array';
				const action = await vscode.window.showWarningMessage(
					`Verba: Could not read existing glossary (${detail}). Continuing will create a new file with only the selected terms.`,
					'Continue', 'Cancel',
				);
				if (action !== 'Continue') { return; }
			}

			const { candidates, truncated, skippedFiles } = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: 'Verba: Scanning project for glossary terms...' },
				() => generateGlossaryCandidates(workspaceScanHost(folder), currentGlossary),
			);

			const incomplete = [
				...(truncated ? ['scan limit reached'] : []),
				...(skippedFiles > 0 ? [`${skippedFiles} files skipped`] : []),
			].join(', ');

			if (candidates.length === 0) {
				if (incomplete) {
					vscode.window.showWarningMessage(`Verba: No new glossary terms found, but the scan was incomplete (${incomplete}).`);
				} else {
					vscode.window.showInformationMessage('Verba: No new glossary terms found in this project.');
				}
				return;
			}

			// Preselect only what Deepgram will still get (VERBA-96).
			const globalEntries = resolvedVerbaConfig().glossaryEntries;
			const { items, capacity } = glossaryPickItems(existing, globalEntries, candidates);
			const selected = await vscode.window.showQuickPick(items, {
				canPickMany: true,
				placeHolder: `${capacity.existing} of at most ${capacity.limit} terms in the project glossary, ${items.filter(i => i.picked).length} preselected (most important first)`,
				title: `Verba: Review Glossary Suggestions${incomplete ? ` (${incomplete})` : ''}`,
			});

			if (!selected || selected.length === 0) {
				return;
			}

			// Existing entries are kept as written, so a term marked
			// {"term", "important": true} keeps its mark (VERBA-70). The file is
			// read again after each dialog: it may have changed meanwhile.
			const merge = () => {
				const latest = readGlossaryFile();
				if (latest !== content) {
					existing = parseEntries(latest);
					content = latest;
				}
				return applyGlossarySelection(existing, globalEntries, candidates, selected.map(s => s.label));
			};
			let result = merge();
			if (result.overLimit) {
				const { existing: total, limit, sent } = result.overLimit;
				const action = await vscode.window.showWarningMessage(
					`Verba: The project glossary would have ${total} terms, more than the limit of ${limit}. Deepgram would get ${sent} of them; the rest only guide the cleanup.`,
					'Save Anyway', 'Cancel',
				);
				if (action !== 'Save Anyway') { return; }
				result = merge();
			}
			const { entries: merged, added } = result;
			try {
				fs.writeFileSync(glossaryWriteTarget(workspaceRoot), JSON.stringify(merged, null, 2) + '\n', 'utf-8');
			} catch (writeErr: unknown) {
				const detail = writeErr instanceof Error ? writeErr.message : String(writeErr);
				console.error('[Verba] Failed to write glossary file:', writeErr);
				vscode.window.showErrorMessage(`Verba: Could not save glossary to .verba-glossary.json: ${detail}`);
				return;
			}

			vscode.window.showInformationMessage(`Verba: ${added} term${added !== 1 ? 's' : ''} added to glossary (${merged.length} total).`);

			// Reload glossary so Whisper + Claude pick it up immediately
			try {
				applyGlossary();
			} catch (reloadErr: unknown) {
				console.warn('[Verba] Glossary saved but reload failed:', reloadErr);
				vscode.window.showWarningMessage('Verba: Glossary file saved, but live reload failed. Restart VS Code to apply the new terms.');
			}
		} catch (err: unknown) {
			console.error('[Verba] generateGlossary failed:', err);
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Verba: Could not generate glossary: ${message}`);
		}
	});

	const undoCommand = vscode.commands.registerCommand('dictation.undo', async () => {
		const result = await executeUndo({
			findEditorForUri: (uri) => {
				const ed = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri);
				return ed ? wrapVscodeEditor(ed) : undefined;
			},
			openDocument: async (uri) => {
				const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
				return wrapVscodeEditor(await vscode.window.showTextDocument(doc));
			},
		});

		switch (result.status) {
			case 'no-record':
				vscode.window.showInformationMessage('Verba: No dictation to undo.');
				break;
			case 'terminal-was-executed':
				vscode.window.showInformationMessage('Verba: Cannot undo — text was already executed in terminal.');
				break;
			case 'terminal-closed':
				vscode.window.showWarningMessage('Verba: Cannot undo — the terminal was closed.');
				break;
			case 'terminal-undone':
				vscode.window.setStatusBarMessage('$(discard) Verba: sent undo to terminal (verify result)', 5000);
				break;
			case 'editor-document-unavailable':
				vscode.window.showErrorMessage('Verba: Cannot undo — the original document could not be opened. It may have been moved, renamed, or deleted.');
				break;
			case 'editor-document-changed':
				vscode.window.showWarningMessage('Verba: The document has changed since the last dictation. Undo aborted.');
				break;
			case 'editor-undone':
				vscode.window.setStatusBarMessage('$(discard) Verba: dictation undone', 5000);
				break;
			case 'editor-edit-failed':
				vscode.window.showErrorMessage('Verba: Failed to undo dictation — the edit was rejected.');
				break;
			case 'error':
				vscode.window.showErrorMessage(`Verba: Could not undo dictation: ${result.message}`);
				break;
		}
	});

	// --- History Commands ---

	async function handleHistoryAction(record: HistoryRecord): Promise<void> {
		const actionItems = buildActionItems();
		const action = await vscode.window.showQuickPick<ActionQuickPickItem>(actionItems, {
			placeHolder: 'Choose an action',
		});
		if (!action) { return; }

		try {
			switch (action.id) {
				case 'insert': {
					const editor = vscode.window.activeTextEditor;
					const terminal = vscode.window.activeTerminal;
					if (editor) {
						const success = await editor.edit((editBuilder) => {
							for (const sel of editor.selections) {
								editBuilder.replace(sel, record.cleanedText);
							}
						});
						if (!success) {
							vscode.window.showWarningMessage('Verba: Could not insert text. The editor may be read-only or was closed.');
						}
					} else if (terminal) {
						terminal.sendText(record.cleanedText, false);
					} else {
						vscode.window.showWarningMessage('Verba: No active editor or terminal to insert into.');
					}
					break;
				}
				case 'copy':
					await vscode.env.clipboard.writeText(record.cleanedText);
					vscode.window.showInformationMessage('Verba: Copied to clipboard.');
					break;
				case 'details':
					vscode.window.showInformationMessage(
						[
							`Template: ${record.templateName}`,
							`Time: ${new Date(record.timestamp).toLocaleString()}`,
							`Target: ${record.target}`,
							`Raw transcript: ${record.rawTranscript}`,
						].join('\n'),
						{ modal: true },
					);
					break;
			}
		} catch (err: unknown) {
			console.error('[Verba] History action failed:', err);
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Verba: History action failed: ${message}`);
		}
	}

	const showHistoryCommand = vscode.commands.registerCommand('dictation.showHistory', async () => {
		const records = historyManager.getRecords();
		if (records.length === 0) {
			vscode.window.showInformationMessage('Verba: No dictation history yet.');
			return;
		}

		const items = buildHistoryItems(records);
		const picked = await vscode.window.showQuickPick<HistoryQuickPickItem>(items, {
			placeHolder: `${records.length} dictations \u2014 type to filter`,
			matchOnDescription: true,
			matchOnDetail: true,
		});
		if (!picked) { return; }

		await handleHistoryAction(picked.record);
	});

	const searchHistoryCommand = vscode.commands.registerCommand('dictation.searchHistory', async () => {
		const query = await vscode.window.showInputBox({
			placeHolder: 'Search dictation history...',
		});
		if (!query) { return; }

		const results = historyManager.searchRecords(query);
		if (results.length === 0) {
			vscode.window.showInformationMessage('Verba: No matching history entries found.');
			return;
		}

		const items = buildHistoryItems(results);
		const picked = await vscode.window.showQuickPick<HistoryQuickPickItem>(items, {
			placeHolder: `${results.length} result${results.length !== 1 ? 's' : ''} \u2014 type to filter`,
			matchOnDescription: true,
			matchOnDetail: true,
		});
		if (!picked) { return; }

		await handleHistoryAction(picked.record);
	});

	const clearHistoryCommand = vscode.commands.registerCommand('dictation.clearHistory', async () => {
		const count = historyManager.getRecordCount();
		if (count === 0) {
			vscode.window.showInformationMessage('Verba: History is already empty.');
			return;
		}

		const confirm = await vscode.window.showWarningMessage(
			`Verba: Delete all ${count} history entries?`,
			{ modal: true },
			'Delete All',
		);
		if (confirm === 'Delete All') {
			historyManager.clearHistory();
			vscode.window.showInformationMessage('Verba: Dictation history cleared.');
		}
	});

	// --- Continuous Dictation Command ---

	let continuousTarget: VerbaTarget | undefined;

	/** Stops the running session; what was already said is still processed. */
	async function stopContinuous(active: ContinuousRecorder): Promise<void> {
		continuousStopInProgress = true;
		try {
			console.log(`[Verba] Stopping continuous recording (${continuousSegmentsInserted} segments so far)`);
			await active.stop();
			console.log('[Verba] Recorder stopped, waiting for segment queue to drain...');
			// Wait for all pending segment processing
			await continuousSegmentQueue;
			console.log(`[Verba] All segments processed (${continuousSegmentsInserted} total)`);
			statusBar.setIdle(selectedTemplate?.name);
			vscode.window.setStatusBarMessage(
				`$(check) Verba: ${continuousSegmentsInserted} segment${continuousSegmentsInserted !== 1 ? 's' : ''} inserted`, 5000
			);
			active.dispose();
			continuousRecorder = null;
		} catch (err: unknown) {
			statusBar.setIdle();
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showErrorMessage(`Verba: ${message}`);
			if (continuousRecorder) {
				continuousRecorder.dispose();
				continuousRecorder = null;
			}
		} finally {
			continuousStopInProgress = false;
			waitingTargets.release(continuousTarget);
		}
	}

	/** Ends a running or starting session if the changed settings rule out Deepgram (VERBA-95). */
	function endContinuousIfRefused(): void {
		if (transcriptionService.streamingRefusal() === undefined || !continuousRecorder) { return; }
		continuousEndedBySettings = true;
		// Also if the user is already stopping it: ffmpeg may deliver for seconds.
		continuousRecorder.discardRemainingAudio();
		switch (actionWhenStreamingRefused(continuousRecorder, continuousStopInProgress)) {
			case 'stop':
				vscode.window.showWarningMessage(
					'Verba: Stopping continuous dictation. It streams audio to Deepgram, which the changed transcription settings no longer allow.'
				);
				void stopContinuous(continuousRecorder);
				break;
			case 'cancel':
				// The pending start() rejects; the command then reports it.
				continuousRecorder.dispose();
				break;
		}
	}

	const startContinuousCommand = vscode.commands.registerCommand('dictation.startContinuous', async () => {
		// Not the user's stop: the shortcut may end a stuck cleanup, but not discard the words.
		if (continuousStopInProgress && continuousEndedBySettings) {
			if (continuousAbortController) {
				continuousSkipCleanup = true;
				continuousAbortController.abort();
				return;
			}
			vscode.window.setStatusBarMessage('Verba: Continuous dictation is already stopping...', 3000);
			return;
		}
		// Cancel ongoing segment processing if user triggers shortcut during streaming
		if (continuousAbortController) {
			continuousAbortController.abort();
			continuousAbortController = null;
			// Fall through to stop recording (don't return)
		}
		if (continuousStopInProgress) { return; }
		// A second recorder would replace the first one, which nothing could stop then.
		if (continuousStarting) {
			vscode.window.setStatusBarMessage('Verba: Continuous dictation is already starting...', 3000);
			return;
		}

		// Stop continuous recording if already active
		if (continuousRecorder?.isRecording) {
			await stopContinuous(continuousRecorder);
			return;
		}

		// Prevent starting if single-shot is recording
		if (recorder.isRecording) {
			vscode.window.showWarningMessage('Verba: Single-shot recording in progress. Stop it first.');
			return;
		}

		// Continuous mode requires an active editor — fallback to single-shot for terminal
		if (!vscode.window.activeTextEditor) {
			console.log('[Verba] No active editor — falling back to single-shot dictation');
			await vscode.commands.executeCommand('dictation.start');
			return;
		}

		// This run's target only: a failed start must not release the one the
		// previous session's queue still needs.
		let startedTarget: VerbaTarget | undefined;
		// Template selection (same logic as handleDictation's else branch)
		continuousStarting = true;
		continuousEndedBySettings = false;
		continuousSkipCleanup = false;
		try {
			// Streams to Deepgram without TranscriptionService, so it needs its own check.
			transcriptionService.assertStreamingAllowed();
			const templates = loadTemplates();
			const lastUsedName = context.workspaceState.get<string>('verba.lastTemplateName');
			let template: Template | undefined;

			const autoSelect = vscode.workspace.getConfiguration('verba').get<boolean>('autoSelectTemplate', true);
			if (autoSelect) {
				const languageId = vscode.window.activeTextEditor?.document.languageId;
				template = chooseAutoTemplate(templates, { forTerminal: false, languageId });
				if (template) {
					console.log(`[Verba] Continuous: Auto-selected template "${template.name}" for language "${languageId}"`);
				}
			}
			if (!template && lastUsedName) {
				template = templates.find(t => t.name === lastUsedName);
			}
			if (!template) {
				template = await selectTemplate(
					templates,
					undefined,
					showTemplateQuickPick,
				);
				if (!template) { return; }
				await context.workspaceState.update('verba.lastTemplateName', template.name);
			}

			// Capture template locally — don't mutate shared selectedTemplate
			const continuousTemplate = template;

			// Capture the target and the selected text (once at recording start, shared across all segments)
			const target = waitingTargets.capture(false);
			continuousTarget = startedTarget = target;
			const activeEditor = vscode.window.activeTextEditor;
			let capturedText: string | undefined;
			if (activeEditor) {
				const sel = activeEditor.selection;
				if (!sel.isEmpty) {
					capturedText = activeEditor.document.getText(sel);
				}
			}

			// Guard: template referencing <selection> requires actual selection
			if (!capturedText && continuousTemplate.prompt.includes('<selection>')) {
				waitingTargets.release(target);
				vscode.window.showWarningMessage(
					'Verba: This template requires text to be selected in the editor.'
				);
				return;
			}

			// Get Deepgram API key
			const deepgramApiKey = await getDeepgramApiKey(context.secrets);
			// The setting may have changed while the picker or key prompt was open.
			transcriptionService.assertStreamingAllowed();

			// Create recorder
			continuousRecorder = new ContinuousRecorder(deepgramApiKey);
			const continuousLanguage = applyLanguageSetting(); // returns validated language
			continuousRecorder.setLanguage(continuousLanguage);
			continuousSegmentsInserted = 0;
			continuousSegmentQueue = Promise.resolve();

			const executeCommand = vscode.workspace.getConfiguration('verba.terminal').get<boolean>('executeCommand', false);
			// Segments not inserted (target gone, or a failed cleanup over a
			// selection, VERBA-89), all together on the clipboard.
			const undelivered = undeliveredText();

			/** A segment the user no longer wants cleaned: never lost, but not inserted either. */
			const holdUncleaned = async (rawTranscript: string): Promise<void> => {
				addToHistory(rawTranscript, rawTranscript, continuousTemplate.name, 'editor', target.languageId);
				await undelivered.keep(rawTranscript, 'post-processing was cancelled');
			};

			// Listen for transcripts (Deepgram already transcribed — no Whisper needed)
			continuousRecorder.on('transcript', (event: TranscriptEvent) => {
				continuousSegmentQueue = continuousSegmentQueue.then(async () => {
					try {
						statusBar.setRecordingContinuous(continuousSegmentsInserted, true);

						const rawTranscript = event.text;
						if (continuousSkipCleanup) {
							await holdUncleaned(rawTranscript);
							return;
						}

						// Claude cleanup
						const pipelineContext: PipelineContext = {
							templatePrompt: continuousTemplate?.prompt,
							outputLanguage: resolveTemplateOutputLanguage(continuousTemplate?.outputLanguage),
							selectedText: capturedText,
							detectedLanguage: resolveLanguage(event.detectedLanguage),
						};
						const abortController = new AbortController();
						continuousAbortController = abortController;
						// The cleanup looks at the signal only once it has an API key.
						const aborted = new Promise<never>((_resolve, reject) => {
							abortController.signal.addEventListener('abort', () => reject(new Error('Dictation cancelled')), { once: true });
						});

						let transcript: string;
						try {
							transcript = await Promise.race([aborted, cleanupService.processStreaming(
								rawTranscript,
								pipelineContext,
								(_charCount) => statusBar.setRecordingContinuous(continuousSegmentsInserted, true),
								abortController.signal,
							)]);
						} catch (err: unknown) {
							if (err instanceof Error && (
								err.name === 'AbortError'
								|| err.message.includes('aborted')
								|| err.message.includes('cancelled')
								|| err.message.includes('canceled')
							)) {
								if (continuousSkipCleanup) { await holdUncleaned(rawTranscript); }
								return; // Cancelled by user
							}
							const message = err instanceof Error ? err.message : String(err);
							const httpStatus = err instanceof Error ? (err as any).status : undefined;
							console.error('[Verba] Claude cleanup failed for segment:', err);

							// Over a selection the spoken text may be an instruction: never
							// insert it there (VERBA-89). Asked of the start target (VERBA-97), where
							// an earlier segment has usually replaced the selected text.
							const overSelection = target.replacesSelection;
							const outcome = overSelection ? 'Nothing inserted.' : 'Raw transcript inserted.';
							if (httpStatus === 401 || httpStatus === 403) {
								vscode.window.showErrorMessage(
									`Verba: Claude API key invalid or expired. ${outcome} Fix via "Verba: Manage API Keys".`
								);
							} else {
								vscode.window.showWarningMessage(
									`Verba: Post-processing failed for segment. ${outcome} (${message})`
								);
							}
							if (overSelection) {
								addToHistory(rawTranscript, rawTranscript, continuousTemplate?.name, 'editor', target.languageId);
								await undelivered.keep(rawTranscript, 'post-processing failed and it would replace the selected text');
								statusBar.setRecordingContinuous(continuousSegmentsInserted);
								return;
							}
							transcript = rawTranscript;
						} finally {
							continuousAbortController = null;
							trackCleanupUsage();
						}

						// Prepend separator between segments (space or newline)
						const separator = continuousSegmentsInserted > 0 ? '\n' : '';
						const textToInsert = separator + transcript;

						// Insert text (no undo tracking in continuous mode)
						const insertion = await target.insert(textToInsert, executeCommand);

						// Record history (per segment)
						try {
							historyManager.addRecord({
								timestamp: Date.now(),
								rawTranscript,
								cleanedText: transcript,
								templateName: continuousTemplate.name ?? 'Default Cleanup',
								target: insertion.status === 'inserted' ? insertion.target : 'editor',
								languageId: target.languageId,
								workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.name,
							});
						} catch (historyErr: unknown) {
							console.warn('[Verba] Failed to record segment in history:', historyErr);
						}

						if (insertion.status === 'unreachable') {
							await undelivered.keep(transcript, insertion.reason);
							statusBar.setRecordingContinuous(continuousSegmentsInserted);
							return;
						}

						continuousSegmentsInserted++;
						statusBar.setRecordingContinuous(continuousSegmentsInserted);
					} catch (err: unknown) {
						console.error('[Verba] Segment processing failed:', err);
						const message = err instanceof Error ? err.message : String(err);
						vscode.window.showWarningMessage(`Verba: Segment failed: ${message}`);
						statusBar.setRecordingContinuous(continuousSegmentsInserted);
					}
				});
			});

			// Show interim (partial) transcription in status bar
			continuousRecorder.on('interim', (text: string) => {
				statusBar.setRecordingContinuous(continuousSegmentsInserted);
			});

			let lastRecorderErrorTime = 0;
			continuousRecorder.on('error', (err: Error) => {
				console.error('[Verba] Continuous recorder error:', err);
				const now = Date.now();
				if (now - lastRecorderErrorTime > 10_000) {
					lastRecorderErrorTime = now;
					vscode.window.showWarningMessage(`Verba: Recording issue: ${err.message}`);
				}
			});

			// Handle unexpected stop (e.g. ffmpeg crash) — reset UI
			continuousRecorder.on('stopped', () => {
				if (!continuousStopInProgress && continuousRecorder) {
					console.log('[Verba] Continuous recorder stopped unexpectedly, resetting UI');
					statusBar.setIdle(selectedTemplate?.name);
					continuousRecorder.dispose();
					continuousRecorder = null;
					// Segments still in the queue need the target.
					void continuousSegmentQueue.then(() => waitingTargets.release(target));
				}
			});

			// Start recording
			const preferredDevice = resolvedVerbaConfig().audioDevice;
			await continuousRecorder.start(preferredDevice);
			statusBar.setRecordingContinuous();
			selectedTemplate = continuousTemplate;
			vscode.window.showInformationMessage(
				`Verba: Continuous recording started (${continuousTemplate.name})...`
			);
		} catch (err: unknown) {
			waitingTargets.release(startedTarget);
			if (continuousRecorder) {
				continuousRecorder.dispose();
			}
			continuousRecorder = null;
			statusBar.setIdle(selectedTemplate?.name);
			console.error('[Verba] Start continuous recording failed:', err);
			const message = continuousEndedBySettings
				? 'Continuous dictation was not started. It streams audio to Deepgram, which the changed transcription settings no longer allow.'
				: err instanceof Error ? err.message : String(err);
			const httpStatus = err instanceof Error ? (err as any).status : undefined;
			if (httpStatus === 401 || httpStatus === 403) {
				await context.secrets.delete(DEEPGRAM_API_KEY_STORAGE_KEY);
				vscode.window.showErrorMessage(
					'Verba: Deepgram API key invalid. It has been removed — you will be prompted for a new key on the next attempt. Or use "Verba: Manage API Keys".'
				);
			} else {
				vscode.window.showErrorMessage(`Verba: ${message}`);
			}
		} finally {
			continuousStarting = false;
		}
	});

	context.subscriptions.push(
		editorCommand, terminalCommand, selectDeviceCommand, selectTemplateCommand,
		indexProjectCommand, downloadModelCommand, manageApiKeysCommand, showCostOverviewCommand,
		generateGlossaryCommand, undoCommand, showHistoryCommand, searchHistoryCommand, clearHistoryCommand,
		startContinuousCommand,
		saveWatcher,
		{ dispose: () => { recorder.dispose(); if (continuousRecorder) { continuousRecorder.dispose(); } } }, statusBar,
	);
}

/** Called by VS Code when the extension is deactivated. Cleanup is handled via `context.subscriptions`. */
export function deactivate() {}

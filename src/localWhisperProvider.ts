/**
 * LocalWhisperProvider — offline transcription via the whisper.cpp CLI.
 *
 * Desktop-only: depends on `fs`, `child_process`, and `process.platform`, so it
 * lives in the host (extension) rather than in `@verba/core`. Implements the
 * shared {@link TranscriptionBackend} contract.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { TranscriptionBackend, TranscriptionResult, validateTranscript } from '@verba/core';

/**
 * whisper's prompt window is 224 tokens, and whisper.cpp keeps only the *last*
 * tokens of a longer prompt. The glossary comes priority-ordered (important
 * terms first, VERBA-70), so it is cut here, from the end, before whisper
 * could cut it from the front. Same limit as `MAX_PROMPT_CHARS` in
 * `apps/macos/src-tauri/src/whisper_local.rs`.
 */
export const MAX_WHISPER_PROMPT_CHARS = 600;

/** Joins the glossary into whisper's initial prompt, keeping whole leading terms within {@link MAX_WHISPER_PROMPT_CHARS}. */
export function whisperPrompt(glossary?: readonly string[]): string | undefined {
	let prompt = '';
	for (const raw of glossary ?? []) {
		const term = raw.trim();
		if (!term) {
			continue;
		}
		const next = prompt ? `${prompt}, ${term}` : term;
		if (next.length > MAX_WHISPER_PROMPT_CHARS) {
			break;
		}
		prompt = next;
	}
	return prompt || undefined;
}

function isAscii(text: string): boolean {
	return /^[\x00-\x7F]*$/.test(text);
}

/** The first `error:` line of whisper-cli's stderr, else its beginning. */
function errorSummary(stderr: string): string {
	return (/^error:.*$/m.exec(stderr)?.[0] ?? stderr.slice(0, 300)).trim() || 'no error output';
}

/** Windows exit code STATUS_DLL_NOT_FOUND: the process never started, so stderr is empty. */
const WINDOWS_DLL_NOT_FOUND = 0xC0000135;

/** Everything {@link findWhisperCli} depends on, injected so every platform is testable on any other. */
export interface WhisperCliLookup {
	platform: NodeJS.Platform;
	homeDir: string;
	/** Raw value of the `PATH` environment variable. */
	pathValue: string;
	/** The `verba.transcription.whisperPath` setting; empty means automatic lookup. */
	configuredPath: string;
	isExecutable: (filePath: string) => boolean;
}

/** Well-known install locations, needed because a GUI-launched VS Code may have a short `PATH`. */
export function getWhisperCandidatePaths(platform: NodeJS.Platform, homeDir: string): string[] {
	switch (platform) {
		case 'darwin':
			return ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'];
		case 'linux':
			return [
				'/usr/local/bin/whisper-cli',
				'/home/linuxbrew/.linuxbrew/bin/whisper-cli',
				'/usr/bin/whisper-cli',
			];
		case 'win32':
			return [path.win32.join(homeDir, 'scoop', 'shims', 'whisper-cli.exe')];
		default:
			return [];
	}
}

/** Returns a platform-specific hint on how to install whisper.cpp. */
export function getWhisperInstallHint(platform: NodeJS.Platform): string {
	const orSetPath = 'or set "verba.transcription.whisperPath" to the binary';
	switch (platform) {
		case 'darwin':
			return `Install it via: brew install whisper-cpp, ${orSetPath}.`;
		case 'linux':
			return `Install the whisper.cpp package of your distribution or build it from source, ${orSetPath}.`;
		case 'win32':
			return `Install it via: scoop install whisper-cpp, ${orSetPath} (whisper-cli.exe).`;
		default:
			return `Install whisper.cpp and make whisper-cli available in PATH, ${orSetPath}.`;
	}
}

/**
 * Finds the whisper-cli binary. A configured path is binding: if it is unusable
 * the result is `null`, never another binary the user did not choose.
 *
 * `PATH` is walked here rather than through `where`/`which`: `where` also
 * searches the current directory, and only absolute entries are used, so a
 * `whisper-cli.exe` lying in an opened repository is never executed. On Linux
 * `PATH` comes first: a user's own (e.g. GPU) build often sits next to the
 * distribution's package, and the order of `PATH` says which one they want.
 */
export function findWhisperCli(lookup: WhisperCliLookup): string | null {
	const { platform, homeDir, pathValue, isExecutable } = lookup;
	const paths = platform === 'win32' ? path.win32 : path.posix;

	const configured = lookup.configuredPath.trim();
	if (configured) {
		const expanded = /^~[\\/]/.test(configured) ? paths.join(homeDir, configured.slice(2)) : configured;
		return paths.isAbsolute(expanded) && isExecutable(expanded) ? expanded : null;
	}

	const binary = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
	const fromPath = pathValue
		.split(paths.delimiter)
		// Windows allows quoted PATH entries.
		.map(dir => (platform === 'win32' ? dir.replace(/"/g, '') : dir).trim())
		.filter(dir => paths.isAbsolute(dir))
		.map(dir => paths.join(dir, binary));

	const wellKnown = getWhisperCandidatePaths(platform, homeDir);
	const candidates = platform === 'linux' ? [...fromPath, ...wellKnown] : [...wellKnown, ...fromPath];
	return candidates.find(isExecutable) ?? null;
}

/** True for a regular file the user may execute (on Windows: any existing file). */
function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export class LocalWhisperProvider implements TranscriptionBackend {
	readonly name = 'Local Whisper Transcription';
	private _modelPath: string = '';
	private _whisperPath: string = '';

	/** Sets the absolute path to the GGML model file used by whisper.cpp. */
	setModelPath(modelPath: string): void {
		this._modelPath = modelPath;
	}

	/** Sets the path to the whisper-cli binary. Empty means automatic lookup. */
	setWhisperPath(whisperPath: string): void {
		this._whisperPath = whisperPath;
	}

	async transcribe(source: string, glossary?: string[]): Promise<TranscriptionResult> {
		if (!this._modelPath) {
			throw new Error(
				'No whisper model configured. Run "Verba: Download Whisper Model" to download a model.'
			);
		}

		const whisperPath = this.findWhisperCpp();
		if (!whisperPath) {
			const configured = this._whisperPath.trim();
			throw new Error(configured
				? `whisper-cli not found: "verba.transcription.whisperPath" is set to "${configured}", which is not the absolute path of an executable file. Correct the setting or clear it to search automatically.`
				: `whisper-cli not found. ${getWhisperInstallHint(process.platform)}`
			);
		}

		if (!fs.existsSync(this._modelPath)) {
			throw new Error(
				`Whisper model not found at ${this._modelPath}. Run "Verba: Download Whisper Model" to download a model.`
			);
		}

		// Windows builds of whisper.cpp receive arguments in the system code page
		// but open the model path as UTF-8, so a path with e.g. an umlaut in the
		// user name fails. There, run in the model's directory and pass its (ASCII)
		// file name; for the same reason, non-ASCII glossary terms would arrive garbled.
		const isWindows = process.platform === 'win32';
		const args = [
			'-m', isWindows ? path.win32.basename(this._modelPath) : this._modelPath,
			'-f', source,
			'-np',
			'-l', 'auto',
		];

		const promptTerms = isWindows ? glossary?.filter(isAscii) : glossary;
		const dropped = (glossary?.length ?? 0) - (promptTerms?.length ?? 0);
		if (dropped > 0) {
			console.warn(`[Verba] ${dropped} glossary terms with non-ASCII characters left out of whisper's prompt on Windows`);
		}
		const prompt = whisperPrompt(promptTerms);
		if (prompt) {
			args.push('--prompt', prompt);
		}

		const { stdout, stderr, exitCode, signal, timedOut } = await this.spawnWhisper(
			whisperPath,
			args,
			isWindows ? path.win32.dirname(this._modelPath) : undefined,
		);

		if (timedOut) {
			throw new Error(
				'Local transcription timed out. The audio file may be too long or the model too large. Try a smaller model.'
			);
		}

		if (isWindows && exitCode === WINDOWS_DLL_NOT_FOUND) {
			throw new Error(
				`Local transcription failed: ${whisperPath} could not start because a DLL is missing. Keep whisper-cli.exe together with the DLLs from its release archive and install the Microsoft Visual C++ Redistributable.`
			);
		}

		if (exitCode !== 0) {
			// stderr may hold whisper-cli's whole usage text or a native backtrace.
			console.error(`[Verba] whisper-cli failed: ${stderr}`);
			throw new Error(
				`Local transcription failed (${signal ? `signal ${signal}` : `exit code ${exitCode}`}): ${errorSummary(stderr)}`
			);
		}

		const rawOutput = stdout.trim();
		console.log(`[Verba] whisper.cpp raw output (${rawOutput.length} chars): ${rawOutput.substring(0, 200)}`);

		// whisper-cli may output timestamp-prefixed lines: [00:00:00.000 --> 00:00:03.000]  text
		const text = rawOutput
			.split('\n')
			.map(line => line.replace(/^\[[\d:.]+\s*-->\s*[\d:.]+\]\s*/, '').trim())
			.filter(line => line.length > 0)
			.join(' ')
			.trim();

		// whisper-cli exits 0 even if it could not read the recording.
		if (!text && /^error:/m.test(stderr)) {
			console.error(`[Verba] whisper-cli failed: ${stderr}`);
			throw new Error(`Local transcription failed: ${errorSummary(stderr)}`);
		}

		return { text: validateTranscript(text) };
	}

	/** Runs whisper-cli asynchronously to avoid blocking the extension host. Times out after 120 s. */
	private spawnWhisper(binary: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
		return new Promise((resolve, reject) => {
			const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd });
			let stdout = '';
			let stderr = '';
			let timedOut = false;
			let settled = false;

			proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
			proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

			const timer = setTimeout(() => {
				timedOut = true;
				proc.kill('SIGTERM');
				// Escalate to SIGKILL if SIGTERM is ignored
				setTimeout(() => {
					try { proc.kill('SIGKILL'); } catch { /* already exited */ }
				}, 3000);
			}, 120000);

			proc.on('close', (code, signal) => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timer);
				resolve({ stdout, stderr: stderr.trim(), exitCode: code, signal, timedOut });
			});

			proc.on('error', (err) => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timer);
				reject(new Error(`Local transcription failed: ${err.message}`));
			});
		});
	}

	/** Resolves the binary for this machine; see {@link findWhisperCli}. */
	private findWhisperCpp(): string | null {
		return findWhisperCli({
			platform: process.platform,
			homeDir: os.homedir(),
			// On Windows `process.env` is case-insensitive, so this also reads `Path`.
			pathValue: process.env.PATH ?? '',
			configuredPath: this._whisperPath,
			isExecutable: isExecutableFile,
		});
	}
}

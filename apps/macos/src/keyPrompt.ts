/**
 * An open API-key form. `result` settles with the entered key, or `undefined`
 * when the user cancels or the form is dismissed; `dismiss()` removes the form
 * and settles `result` with `undefined`. Idempotent.
 */
export interface KeyPromptHandle {
	result: Promise<string | undefined>;
	dismiss(): void;
}

/** Host primitives the coordinator drives; `wiring.ts` supplies the Tauri/DOM set. */
export interface KeyPromptPorts {
	/** pid of the frontmost app, or `null` if there is none or it is Verba itself. */
	frontmostPid(): Promise<number | null>;
	/** Reveals and focuses the Verba window and appends a key form to it. */
	showForm(label: string): Promise<KeyPromptHandle>;
	/** Hides the Verba window. */
	hideWindow(): Promise<void>;
	/** Re-activates the app with `pid`; resolves `true` only once it is frontmost. */
	restoreFocus(pid: number): Promise<boolean>;
}

interface OpenPrompt {
	label: string;
	handle: KeyPromptHandle | null;
	dismissed: boolean;
	settled: Promise<string | undefined>;
}

/**
 * The API-key prompt as used inside the dictation flow (VERBA-40). A missing or
 * unreadable key is asked for *mid-flow* (Deepgram before transcription, Anthropic
 * inside cleanup), and the form has to reveal and focus the Verba window. Two
 * things must hold for the rest of the flow:
 *
 * 1. **Focus goes back before the flow continues.** Every way a prompt closes
 *    (Save, Cancel, timeout) hides the window and re-activates the app that was
 *    frontmost when the prompt opened, *before* the caller gets the key. Otherwise
 *    the later ⌘V paste lands in the Verba window. If the hand-back fails, the
 *    failure is recorded for {@link takeFocusLost} so the controller shows the
 *    transcript instead of pasting blindly.
 * 2. **There is never more than one form, and none outlives its flow.** A request
 *    while a prompt for the same key is open joins it; a request for another key
 *    replaces it. An aborted signal (key-prep or cleanup timeout) dismisses it.
 *
 * Kept free of `@tauri-apps/api` (ESM-only) so it is unit-testable.
 */
export class KeyPromptCoordinator {
	private open: OpenPrompt | null = null;
	/** Prompt runs whose focus hand-back hasn't finished yet (they outlive `open`). */
	private readonly inFlight = new Set<Promise<string | undefined>>();
	private focusLost = false;

	constructor(
		private readonly ports: KeyPromptPorts,
		private readonly log: (msg: string) => void = (msg) => console.warn(msg),
		/** Upper bound per hand-back step; a stalled IPC call counts as "focus lost". */
		private readonly handBackTimeoutMs: number = HAND_BACK_TIMEOUT_MS,
	) {}

	/**
	 * Asks for a key. Resolves with the key, or `undefined` if the user cancelled
	 * or `signal` aborted. Window hidden and focus handed back by then.
	 */
	async request(label: string, signal?: AbortSignal): Promise<string | undefined> {
		if (signal?.aborted) { return undefined; }
		let entry = this.open;
		if (entry && entry.label !== label) {
			this.dismiss(entry);
			await entry.settled;
			entry = this.open; // another request may have opened one meanwhile
		}
		if (!entry || entry.label !== label) {
			entry = this.start(label);
		}
		const target = entry;
		const onAbort = (): void => this.dismiss(target);
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			return await target.settled;
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
	}

	/** Dismisses the open prompt, if any (it resolves `undefined`). */
	cancel(): void {
		if (this.open) { this.dismiss(this.open); }
	}

	/**
	 * Dismisses the open prompt when `signal` aborts. For callers that can't pass
	 * a signal into the prompt itself (core's `CleanupService` asks for its key
	 * without one): bind the cleanup timeout's signal here.
	 */
	cancelOnAbort(signal: AbortSignal | undefined): void {
		if (!signal) { return; }
		if (signal.aborted) { this.cancel(); return; }
		signal.addEventListener('abort', () => this.cancel(), { once: true });
	}

	/**
	 * Whether a prompt since the last call failed to hand focus back. Consumes the
	 * flag. Call it right before pasting: it first dismisses a still-open prompt
	 * and waits for every pending focus hand-back. A prompt cut off by the cleanup
	 * timeout is dismissed asynchronously, and without this wait the raw-transcript
	 * ⌘V would race the window hide and could still land in Verba.
	 */
	async takeFocusLost(): Promise<boolean> {
		this.cancel();
		while (this.inFlight.size > 0) {
			await Promise.all(this.inFlight);
		}
		const lost = this.focusLost;
		this.focusLost = false;
		return lost;
	}

	private start(label: string): OpenPrompt {
		const entry: OpenPrompt = { label, handle: null, dismissed: false, settled: Promise.resolve(undefined) };
		this.open = entry;
		const run = this.run(entry);
		this.inFlight.add(run);
		entry.settled = run.finally(() => this.inFlight.delete(run));
		return entry;
	}

	private async run(entry: OpenPrompt): Promise<string | undefined> {
		// Captured before the window is revealed: this is the app the user dictated into.
		let targetPid: number | null = null;
		try {
			targetPid = await this.ports.frontmostPid();
		} catch (err) {
			this.log(`[Verba] could not read the frontmost app before the key prompt: ${errText(err)}`);
		}
		let value: string | undefined;
		try {
			if (!entry.dismissed) {
				const handle = await this.ports.showForm(entry.label);
				entry.handle = handle;
				if (entry.dismissed) { handle.dismiss(); }
				value = await handle.result;
			}
		} catch (err) {
			this.log(`[Verba] key prompt failed: ${errText(err)}`);
			value = undefined;
		} finally {
			if (this.open === entry) { this.open = null; }
			await this.handBackFocus(targetPid);
		}
		return value;
	}

	private dismiss(entry: OpenPrompt): void {
		entry.dismissed = true;
		entry.handle?.dismiss();
	}

	private async handBackFocus(targetPid: number | null): Promise<void> {
		try {
			await bounded(this.ports.hideWindow(), this.handBackTimeoutMs, 'hiding the window');
		} catch (err) {
			this.log(`[Verba] could not hide the window after the key prompt: ${errText(err)}`);
		}
		let restored = false;
		if (targetPid !== null) {
			try {
				restored = await bounded(this.ports.restoreFocus(targetPid), this.handBackTimeoutMs, 'restoring focus');
			} catch (err) {
				this.log(`[Verba] could not return focus after the key prompt: ${errText(err)}`);
			}
		}
		if (!restored) { this.focusLost = true; }
	}
}

/**
 * Default bound per hand-back step. `restore_focus` itself polls for at most
 * ~1s; this only trips on a stalled IPC call, which must not block the paste
 * (`takeFocusLost` waits on the hand-back) forever.
 */
const HAND_BACK_TIMEOUT_MS = 3000;

function bounded<T>(op: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
		op.then(
			(v) => { clearTimeout(timer); resolve(v); },
			(err) => { clearTimeout(timer); reject(err); },
		);
	});
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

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
 * before cleanup), and the form has to reveal and focus the Verba window. Three
 * things must hold for the rest of the flow:
 *
 * 1. **Focus goes back before the flow continues.** Every way a prompt closes
 *    (Save, Cancel, timeout) re-activates the app the user dictated into (captured
 *    when recording stops, see {@link KeyPromptCoordinator.captureFlowTarget}) and hides
 *    the window, *before* the caller gets the key. Otherwise
 *    the later ⌘V paste lands in the Verba window. If the hand-back fails, the
 *    failure is recorded for {@link takeFocusLost} so the controller shows the
 *    transcript instead of pasting blindly.
 * 2. **There is never more than one form, and none outlives its flow.** A request
 *    while a prompt for the same key is open joins it; a request for another key
 *    replaces it. An aborted signal (key-prep timeout) dismisses it, and a request
 *    on an already-aborted signal opens nothing.
 * 3. **Nothing waits forever.** Every host call (IPC) is bounded by `ipcTimeoutMs`;
 *    {@link takeFocusLost}, which the paste waits on, has an overall bound too.
 *
 * Kept free of `@tauri-apps/api` (ESM-only) so it is unit-testable.
 */
export class KeyPromptCoordinator {
	private open: OpenPrompt | null = null;
	/** Prompt runs whose focus hand-back hasn't finished yet (they outlive `open`). */
	private readonly inFlight = new Set<Promise<string | undefined>>();
	private focusLost = false;
	/**
	 * Focus hand-back target of the current dictation ({@link captureFlowTarget}):
	 * `unset` (no capture this flow, or Verba itself was frontmost) → a prompt reads
	 * the frontmost app when it opens; `failed` → the target is unknown, so focus
	 * counts as lost (no fallback read at the wrong moment).
	 */
	private flowTarget: { kind: 'unset' } | { kind: 'pid'; pid: number } | { kind: 'failed' } = { kind: 'unset' };

	constructor(
		private readonly ports: KeyPromptPorts,
		private readonly log: (msg: string) => void = (msg) => console.warn(msg),
		/** Upper bound per host call; a stalled IPC call counts as "focus lost". */
		private readonly ipcTimeoutMs: number = IPC_TIMEOUT_MS,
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

	/**
	 * Records the app the user is dictating into, once per dictation (VERBA-41).
	 * Call it when recording stops, before anything of Verba's (key prompt, macOS
	 * Keychain access dialog) can come to the front: by the time a prompt opens
	 * after a denied Keychain dialog, Verba or SecurityAgent is frontmost, and
	 * reading the frontmost app then would hand focus to the wrong app. Prompts in
	 * this dictation hand focus back to this app. If Verba itself was frontmost
	 * (e.g. its window still shows an earlier transcript), a prompt falls back to
	 * reading the frontmost app when it opens; if the read failed, there is no
	 * fallback and focus counts as lost (transcript shown, not pasted).
	 * {@link takeFocusLost} ends the dictation. Never rejects.
	 */
	async captureFlowTarget(): Promise<void> {
		this.flowTarget = { kind: 'unset' };
		try {
			const pid = await bounded(this.ports.frontmostPid(), this.ipcTimeoutMs, 'reading the frontmost app when recording stopped');
			if (pid !== null) { this.flowTarget = { kind: 'pid', pid }; }
		} catch (err) {
			this.flowTarget = { kind: 'failed' };
			this.log(`[Verba] could not read the frontmost app when recording stopped; a key prompt in this dictation will not paste: ${errText(err)}`);
		}
	}

	/** Dismisses the open prompt, if any (it resolves `undefined`). */
	cancel(): void {
		if (this.open) { this.dismiss(this.open); }
	}

	/**
	 * Whether a prompt since the last call failed to hand focus back. Consumes the
	 * flag. Call it right before pasting: it first dismisses a still-open prompt
	 * and waits for every pending focus hand-back, so the ⌘V can't race the window
	 * hide. The wait is bounded: if it doesn't finish, focus counts as lost (the
	 * transcript is shown instead of pasted), never as a hung flow.
	 */
	async takeFocusLost(): Promise<boolean> {
		this.cancel();
		try {
			await bounded(this.drain(), this.ipcTimeoutMs * TAKE_FOCUS_LOST_BOUND_FACTOR, 'waiting for the key prompt to close');
		} catch (err) {
			this.log(`[Verba] ${errText(err)}`);
			this.focusLost = true;
		}
		const lost = this.focusLost;
		this.focusLost = false;
		// Called at both ends of a flow (stale-flag reset at the start, before the
		// paste at the end): the flow target never leaks into another dictation.
		this.flowTarget = { kind: 'unset' };
		return lost;
	}

	private async drain(): Promise<void> {
		while (this.inFlight.size > 0) {
			await Promise.all(this.inFlight);
		}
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
		// The app captured when recording stopped is the one the user dictated into.
		// Reading the frontmost app now (before the window is revealed) is only the
		// fallback: after a denied Keychain dialog it is Verba or SecurityAgent.
		const flowTarget = this.flowTarget;
		let targetPid: number | null = flowTarget.kind === 'pid' ? flowTarget.pid : null;
		if (flowTarget.kind === 'unset') {
			try {
				targetPid = await bounded(this.ports.frontmostPid(), this.ipcTimeoutMs, 'reading the frontmost app');
			} catch (err) {
				this.log(`[Verba] could not read the frontmost app before the key prompt: ${errText(err)}`);
			}
		}
		let value: string | undefined;
		try {
			if (!entry.dismissed) {
				const show = this.ports.showForm(entry.label);
				let handle: KeyPromptHandle;
				try {
					handle = await bounded(show, this.ipcTimeoutMs, 'showing the key prompt');
				} catch (err) {
					// The window may still appear later: close that late form and hand
					// focus back once more, so it can't keep focus.
					show.then((late) => { late.dismiss(); void this.handBackFocus(targetPid); }, () => {});
					throw err;
				}
				entry.handle = handle;
				if (entry.dismissed) { handle.dismiss(); }
				value = await handle.result;
			}
		} catch (err) {
			this.log(`[Verba] key prompt failed: ${errText(err)}`);
			// Window state unknown (it may have been revealed): don't paste blindly.
			this.focusLost = true;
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

	/**
	 * Re-activates the target app *first*, then hides the window. On macOS 14+
	 * activation is cooperative: Verba can hand activation over while it is
	 * still the active app, but once its window is hidden and it may no longer
	 * be active, the request can be ignored.
	 */
	private async handBackFocus(targetPid: number | null): Promise<void> {
		let restored = false;
		if (targetPid !== null) {
			try {
				restored = await bounded(this.ports.restoreFocus(targetPid), this.ipcTimeoutMs, 'restoring focus');
			} catch (err) {
				this.log(`[Verba] could not return focus after the key prompt: ${errText(err)}`);
			}
		}
		try {
			await bounded(this.ports.hideWindow(), this.ipcTimeoutMs, 'hiding the window');
		} catch (err) {
			this.log(`[Verba] could not hide the window after the key prompt: ${errText(err)}`);
		}
		if (!restored) { this.focusLost = true; }
	}
}

/**
 * Default bound per host call. `restore_focus` itself polls for at most ~1s;
 * this only trips on a stalled IPC call, which must not block the paste
 * (`takeFocusLost` waits on the hand-back) forever.
 */
const IPC_TIMEOUT_MS = 3000;

/**
 * `takeFocusLost` bound, in multiples of the per-call bound: covers one run's
 * sequential host calls (frontmost, show, restore, hide) plus slack.
 */
const TAKE_FOCUS_LOST_BOUND_FACTOR = 5;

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

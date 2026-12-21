import type { HudMessage } from './messagePresentation';

/** What the HUD of a continuous dictation needs from the visualization and the app. */
export interface ContinuousHudDeps {
	/** The running session's label. */
	showContinuous(): void;
	/** A live preview (VERBA-71) in the HUD. */
	showPreview(text: string): void;
	/** A short message in the HUD only (the tray keeps saying "continuous"). */
	showHudMessage(message: HudMessage): void;
	/** A short message in HUD and tray (no session runs any more). */
	showMessage(message: HudMessage): void;
	setIdle(): void;
	sessionActive(): boolean;
	/** False while a single dictation owns the HUD. */
	controllerIdle(): boolean;
	messageMs: number;
}

/**
 * The HUD of a continuous dictation (VERBA-65/71): session label, short
 * messages and the live preview. A message stands for `messageMs`; a preview
 * that arrives meanwhile is kept and shown when the message ends, so the words
 * spoken during a message are not lost. Only the newest message's timer acts,
 * and a new session start ends a message at once. No wall clock involved.
 */
export class ContinuousHud {
	private messageSeq = 0;
	private messageUp = false;
	private preview: string | null = null;

	constructor(private readonly deps: ContinuousHudDeps) {}

	/** Session label; ends a standing message and forgets a preview. */
	showContinuous(): void {
		this.endMessage();
		this.preview = null;
		this.deps.showContinuous();
	}

	flash(message: HudMessage): void {
		const seq = ++this.messageSeq;
		this.messageUp = true;
		if (this.deps.sessionActive()) {
			this.deps.showHudMessage(message);
		} else {
			this.deps.showMessage(message);
		}
		setTimeout(() => {
			if (seq !== this.messageSeq) { return; } // a newer message or a session start took over
			this.messageUp = false;
			if (this.deps.sessionActive()) {
				if (this.preview !== null) {
					this.deps.showPreview(this.preview);
				} else {
					this.deps.showContinuous();
				}
			} else if (this.deps.controllerIdle()) {
				this.deps.setIdle();
			}
		}, this.deps.messageMs);
	}

	showPreview(text: string): void {
		this.preview = text;
		if (!this.messageUp) { this.deps.showPreview(text); }
	}

	clearPreview(): void {
		this.preview = null;
		if (!this.messageUp) { this.deps.showContinuous(); }
	}

	private endMessage(): void {
		this.messageSeq++;
		this.messageUp = false;
	}
}

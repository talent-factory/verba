import type { KeyPromptHandle, KeyPromptPorts } from '../../keyPrompt';

/**
 * Fake window/focus ports that model what the user sees: how many key forms
 * are open, whether the Verba window holds focus, and which app is frontmost.
 * `answer` fills in the oldest open form (like a user typing + Save).
 */
export function createFakePromptPorts(opts: { targetPid?: number | null; restoreSucceeds?: boolean; autoAnswer?: string } = {}) {
	const forms: { label: string; resolve: (v: string | undefined) => void }[] = [];
	const state = {
		openForms: 0,
		maxOpenForms: 0,
		verbaFocused: false,
		frontmostPid: opts.targetPid === undefined ? 4242 : opts.targetPid,
		shown: [] as string[],
		hides: 0,
		restored: [] as number[],
		/** Order of hand-back port calls, e.g. ['restoreFocus', 'hideWindow']. */
		calls: [] as string[],
	};
	const ports: KeyPromptPorts = {
		frontmostPid: async () => (state.verbaFocused ? null : state.frontmostPid),
		showForm: async (label: string): Promise<KeyPromptHandle> => {
			state.verbaFocused = true;
			state.openForms++;
			state.maxOpenForms = Math.max(state.maxOpenForms, state.openForms);
			state.shown.push(label);
			let settled = false;
			let resolveResult!: (v: string | undefined) => void;
			const result = new Promise<string | undefined>((resolve) => { resolveResult = resolve; });
			const close = (v: string | undefined) => {
				if (settled) { return; }
				settled = true;
				state.openForms--;
				const i = forms.indexOf(entry);
				if (i >= 0) { forms.splice(i, 1); }
				resolveResult(v);
			};
			const entry = { label, resolve: close };
			forms.push(entry);
			if (opts.autoAnswer !== undefined) { setTimeout(() => close(opts.autoAnswer), 0); }
			return { result, dismiss: () => close(undefined) };
		},
		hideWindow: async () => { state.calls.push('hideWindow'); state.hides++; },
		restoreFocus: async (pid: number) => {
			state.calls.push('restoreFocus');
			state.restored.push(pid);
			if (opts.restoreSucceeds === false) { return false; }
			state.verbaFocused = false;
			state.frontmostPid = pid;
			return true;
		},
	};
	return { ports, state, answer: (value: string | undefined) => forms[0]?.resolve(value) };
}

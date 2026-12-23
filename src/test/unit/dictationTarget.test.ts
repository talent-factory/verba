import * as assert from 'assert';
import * as sinon from 'sinon';

import { DictationTarget, UndeliveredText, type Pos, type TargetEditBuilder, type TextChange } from '../../dictationTarget';

/** `[line, character]` pairs keep the cases readable. */
type P = [number, number];
const pos = ([line, character]: P): Pos => ({ line, character });

function sel(from: P, to: P = from) {
	const [start, end] = [pos(from), pos(to)];
	return { start, end, active: end, isEmpty: from[0] === to[0] && from[1] === to[1] };
}

const change = (from: P, to: P, text: string): TextChange => ({ range: { start: pos(from), end: pos(to) }, text });

function fakeDocument(name: string) {
	return { uri: { toString: () => `file:///${name}` }, languageId: name.split('.')[1], getText: () => `<${name}>`, open: true };
}
type Doc = ReturnType<typeof fakeDocument>;

/** Records edits as `insert 1:2 text` / `replace 1:2-1:5 text`. */
function recorder() {
	const edits: string[] = [];
	const at = (p: Pos) => `${p.line}:${p.character}`;
	const builder: TargetEditBuilder = {
		insert: (p, text) => { edits.push(`insert ${at(p as Pos)} ${text}`); },
		replace: (r, text) => { const s = r as { start: Pos; end: Pos }; edits.push(`replace ${at(s.start)}-${at(s.end)} ${text}`); },
	};
	return { edits, run: async (cb: (b: TargetEditBuilder) => void) => { cb(builder); return true; } };
}

function fakeEditor(document: Doc, ...selections: ReturnType<typeof sel>[]) {
	const { edits, run } = recorder();
	return { document, selections, edits, edit: sinon.spy(run) };
}
type Editor = ReturnType<typeof fakeEditor>;

const fakeTerminal = () => ({ exitStatus: undefined as unknown, sendText: sinon.spy() });
type Term = ReturnType<typeof fakeTerminal>;

function fakeHost(editor?: Editor, terminal?: Term) {
	const background = recorder();
	const state = { editor, terminal, visible: editor ? [editor] : [] as Editor[] };
	return {
		state,
		backgroundEdits: background.edits,
		activeEditor: () => state.editor,
		activeTerminal: () => state.terminal,
		visibleEditors: () => state.visible,
		isOpen: (d: Doc) => d.open,
		editInBackground: (_d: Doc, cb: (b: TargetEditBuilder) => void) => background.run(cb),
		createSelection: (start: Pos, end: Pos) => sel([start.line, start.character], [end.line, end.character]),
	};
}

suite('DictationTarget', () => {
	const a = () => fakeEditor(fakeDocument('a.ts'), sel([1, 2]));
	const b = () => fakeEditor(fakeDocument('b.md'), sel([0, 0], [5, 0]));

	suite('choice at the start', () => {
		test('inserts into the start editor when another one is active, and leaves that one alone', async () => {
			const [start, other] = [a(), b()];
			const host = fakeHost(start, fakeTerminal());
			const target = DictationTarget.capture(host, false);
			host.state.editor = other;
			host.state.visible = [other, start];

			const result = await target.insert('text', false);

			assert.strictEqual(result.status, 'inserted');
			assert.deepStrictEqual(start.edits, ['insert 1:2 text']);
			assert.ok(other.edit.notCalled);
			assert.strictEqual(target.languageId, 'ts');
		});

		test('edits the document in the background when its tab is hidden', async () => {
			const [start, other] = [a(), b()];
			const host = fakeHost(start);
			const target = DictationTarget.capture(host, false);
			host.state.editor = other;
			host.state.visible = [other];

			await target.insert('text', false);

			assert.deepStrictEqual(host.backgroundEdits, ['insert 1:2 text']);
			assert.ok(start.edit.notCalled);
			assert.ok(other.edit.notCalled);
		});

		test('uses the new editor object after the user came back to the tab, at the start position', async () => {
			const start = a();
			const host = fakeHost(start);
			const target = DictationTarget.capture(host, false);
			const reopened = fakeEditor(start.document, sel([9, 9]));
			host.state.visible = [reopened];

			await target.insert('text', false);

			assert.deepStrictEqual(reopened.edits, ['insert 1:2 text']);
		});

		test('replaces what was selected at the start and reports it for undo', async () => {
			const start = fakeEditor(fakeDocument('a.ts'), sel([3, 0]), sel([1, 2], [1, 6]));
			const target = DictationTarget.capture(fakeHost(start), false);

			const result = await target.insert('text', false);

			assert.deepStrictEqual(start.edits, ['insert 3:0 text', 'replace 1:2-1:6 text']);
			assert.ok(result.status === 'inserted' && result.target === 'editor');
			assert.deepStrictEqual(result.replaced.map((r) => [r.startLine, r.isEmpty, r.originalText]), [[1, false, '<a.ts>'], [3, true, '']]);
		});

		test('sends to the start terminal, not to the one active later', async () => {
			const [first, second] = [fakeTerminal(), fakeTerminal()];
			const host = fakeHost(a(), first);
			const target = DictationTarget.capture(host, true);
			host.state.terminal = second;

			await target.insert('ls', true);

			assert.ok(first.sendText.calledOnceWithExactly('ls', true));
			assert.ok(second.sendText.notCalled);
		});

		test('takes the terminal without an open editor, and the editor without a terminal', async () => {
			const terminal = fakeTerminal();
			await DictationTarget.capture(fakeHost(undefined, terminal), false).insert('x', false);
			assert.ok(terminal.sendText.calledOnce);

			const editor = a();
			await DictationTarget.capture(fakeHost(editor), true).insert('x', false);
			assert.ok(editor.edit.calledOnce);
		});
	});

	suite('target gone: inserts nowhere', () => {
		test('a closed file, even with another editor and a terminal open', async () => {
			const [start, other, terminal] = [a(), b(), fakeTerminal()];
			const host = fakeHost(start, terminal);
			const target = DictationTarget.capture(host, false);
			start.document.open = false;
			host.state.editor = other;
			host.state.visible = [other];

			assert.strictEqual((await target.insert('text', false)).status, 'unreachable');
			assert.ok(other.edit.notCalled);
			assert.ok(terminal.sendText.notCalled);
			assert.deepStrictEqual(host.backgroundEdits, []);
		});

		test('a closed terminal, even with an editor open', async () => {
			const [editor, terminal] = [a(), fakeTerminal()];
			const target = DictationTarget.capture(fakeHost(editor, terminal), true);
			terminal.exitStatus = { code: 0 };

			assert.strictEqual((await target.insert('text', false)).status, 'unreachable');
			assert.ok(terminal.sendText.notCalled);
			assert.ok(editor.edit.notCalled);
		});

		test('nothing open at the start, although an editor is open now', async () => {
			const host = fakeHost();
			const target = DictationTarget.capture(host, false);
			const later = a();
			host.state.editor = later;
			host.state.visible = [later];

			assert.strictEqual((await target.insert('text', false)).status, 'unreachable');
			assert.ok(later.edit.notCalled);
		});

		test('an edit VS Code refuses (e.g. a read-only file)', async () => {
			const start = a();
			start.edit = sinon.spy(async (_cb: (b: TargetEditBuilder) => void) => false);
			const target = DictationTarget.capture(fakeHost(start), false);

			assert.strictEqual((await target.insert('text', false)).status, 'unreachable');
		});
	});

	suite('edits during the dictation', () => {
		const cases: Array<[string, ReturnType<typeof sel>, TextChange[], string]> = [
			['lines added above', sel([5, 3]), [change([0, 0], [0, 0], 'x\ny\n')], 'insert 7:3 T'],
			['lines removed above', sel([5, 3]), [change([1, 0], [3, 0], '')], 'insert 3:3 T'],
			['text before it on the same line', sel([5, 3]), [change([5, 0], [5, 1], 'abc')], 'insert 5:5 T'],
			['a line break before it on the same line', sel([5, 3]), [change([5, 1], [5, 1], '\r\n')], 'insert 6:2 T'],
			['text after it', sel([5, 3]), [change([5, 4], [6, 0], 'abc')], 'insert 5:3 T'],
			['text typed at the cursor', sel([5, 3]), [change([5, 3], [5, 3], 'ab')], 'insert 5:5 T'],
			['text around the cursor replaced', sel([5, 3]), [change([5, 0], [5, 9], 'ab')], 'insert 5:2 T'],
			['text typed right before a selection', sel([5, 3], [5, 6]), [change([5, 3], [5, 3], 'ab')], 'replace 5:5-5:8 T'],
			['text typed right after a selection', sel([5, 3], [5, 6]), [change([5, 6], [5, 6], 'ab')], 'replace 5:3-5:6 T'],
			['the selection deleted', sel([5, 3], [5, 6]), [change([5, 3], [5, 6], '')], 'insert 5:3 T'],
			['several changes in one event, in any order', sel([5, 3]),
				[change([0, 0], [0, 0], '\n'), change([5, 0], [5, 0], 'ab'), change([2, 0], [3, 0], '')], 'insert 5:5 T'],
		];
		for (const [name, selection, changes, expected] of cases) {
			test(name, async () => {
				const editor = fakeEditor(fakeDocument('a.ts'), selection);
				const target = DictationTarget.capture(fakeHost(editor), false);
				target.documentChanged(editor.document, changes);
				await target.insert('T', false);
				assert.deepStrictEqual(editor.edits, [expected]);
			});
		}

		test('ignores changes in other documents', async () => {
			const editor = a();
			const target = DictationTarget.capture(fakeHost(editor), false);
			target.documentChanged(fakeDocument('b.md'), [change([0, 0], [0, 0], '\n\n')]);
			await target.insert('T', false);
			assert.deepStrictEqual(editor.edits, ['insert 1:2 T']);
		});

		test('puts the next utterance behind the previous one at every cursor', async () => {
			const editor = fakeEditor(fakeDocument('a.ts'), sel([1, 0]), sel([2, 0], [2, 4]));
			const target = DictationTarget.capture(fakeHost(editor), false);
			await target.insert('one', false);
			target.documentChanged(editor.document, [change([2, 0], [2, 4], 'one'), change([1, 0], [1, 0], 'one')]);
			editor.edits.length = 0;
			await target.insert('\ntwo', false);
			assert.deepStrictEqual(editor.edits, ['insert 2:3 \ntwo', 'insert 1:3 \ntwo']);
		});

		test('knows whether the start selection is still there, whatever is selected elsewhere', () => {
			const host = fakeHost(fakeEditor(fakeDocument('a.ts'), sel([0, 0], [0, 4])));
			const target = DictationTarget.capture(host, false);
			const { document } = host.state.editor!;
			assert.strictEqual(target.replacesSelection, true);
			target.documentChanged(document, [change([0, 0], [0, 4], 'new text')]);
			host.state.editor = b();
			assert.strictEqual(target.replacesSelection, false, 'replaced by an earlier utterance');
		});

		test('never replaces a selection edited meanwhile: the answer does not know the edit', async () => {
			const editor = a();
			editor.selections = [sel([5, 3], [5, 6])];
			let text = 'abc';
			editor.document.getText = () => text;
			const target = DictationTarget.capture(fakeHost(editor), false);
			target.documentChanged(editor.document, [change([5, 4], [5, 5], 'xyz')]);
			text = 'axyzc';
			assert.strictEqual((await target.insert('T', false)).status, 'unreachable');
			assert.deepStrictEqual(editor.edits, []);
		});

		test('inserts once where two cursors were merged by an edit', async () => {
			const editor = fakeEditor(fakeDocument('a.ts'), sel([1, 1]), sel([1, 4]));
			const target = DictationTarget.capture(fakeHost(editor), false);
			target.documentChanged(editor.document, [change([1, 0], [1, 9], '')]);
			await target.insert('T', false);
			assert.deepStrictEqual(editor.edits, ['insert 1:0 T']);
		});
	});
});

suite('UndeliveredText', () => {
	test('collects the texts on the clipboard and says so once', async () => {
		const copied: string[] = [];
		const warned: string[] = [];
		const kept = new UndeliveredText({ copy: async (t) => { copied.push(t); }, warn: (m) => { warned.push(m); } });
		await kept.keep('one', 'the file was closed');
		await kept.keep('two', 'the file was closed');
		assert.deepStrictEqual(copied, ['one', 'one\ntwo']);
		assert.deepStrictEqual(warned, ['Verba: Not inserted, the file was closed. The text is on the clipboard.']);
	});

	test('a failed copy never claims the clipboard; the next one brings both texts and the notice', async () => {
		const warned: string[] = [];
		const copied: string[] = [];
		let fails = true;
		const kept = new UndeliveredText({
			copy: async (t) => { if (fails) { throw new Error('denied'); } copied.push(t); },
			warn: (m) => { warned.push(m); },
		});
		await kept.keep('one', 'x');
		fails = false;
		await kept.keep('two', 'x');
		assert.match(warned[0], /history/);
		assert.match(warned[1], /on the clipboard/);
		assert.deepStrictEqual(copied, ['one\ntwo']);
	});
});

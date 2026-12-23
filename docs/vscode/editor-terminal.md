# Terminal Mode

When the VS Code integrated terminal is focused, Verba inserts dictated text directly into the terminal instead of the editor.

## How It Works

The same keybinding `Cmd+Alt+V` (Mac) / `Ctrl+Alt+V` (Windows/Linux) works in both contexts:

- **Editor focused** — Text is inserted at the cursor position of the editor that is active when you start.
- **Terminal focused** — Text is pasted into the terminal that is active when you start.

Verba uses VS Code's `when` clause to detect focus and routes to the appropriate command automatically.

## Where the Text Goes

The target is fixed when the recording starts: the file with its cursors and selections, or the terminal. You can open another file or terminal meanwhile; the text still goes to the start position, without switching back. If you edit the start file, the position moves along.

If the file or terminal has been closed, or you edited the text that was selected at the start, nothing is inserted: the text is copied to the clipboard, with a notice, and saved in the [history](history.md). Continuous dictation works the same way, for the whole session.

## Auto-Execute

By default, dictated text is pasted into the terminal without pressing Enter. To auto-execute:

```json
{
  "verba.terminal.executeCommand": true
}
```

With this setting enabled, Verba sends Enter after pasting — the dictated text is immediately executed as a terminal command.

!!! warning
    Use `executeCommand: true` with caution. The dictated text is executed immediately after post-processing, without a chance to review.

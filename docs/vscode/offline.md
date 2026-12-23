# Offline Transcription

By default, Verba sends recorded audio to the Deepgram Nova-3 API for transcription. As an alternative, the VS Code extension can transcribe entirely on-device via [whisper.cpp](https://github.com/ggml-org/whisper.cpp) — no audio ever leaves your machine, and there's no per-minute API cost.

!!! note "Platform support"
    Offline transcription works on **macOS**, **Linux** and **Windows**. Tested by running it: macOS (Apple Silicon) and Linux (Debian, arm64, in a container). **Windows has not been tried on a real machine yet** — the binary lookup and the process arguments are covered by unit tests only. Please [report](https://github.com/talent-factory/verba/issues) what you see there.

## When to Use It

- **Privacy** — sensitive dictation (credentials, proprietary code, confidential notes) never crosses the network.
- **Zero cost** — no Deepgram usage charges; only your one-time model download.
- **Offline environments** — works without an internet connection once a model is downloaded, though Claude post-processing still requires network access to the Anthropic API.

## Setup

1. Install whisper.cpp, which provides the `whisper-cli` binary:

    === "macOS"

        ```bash
        brew install whisper-cpp
        ```

    === "Linux"

        Debian (testing/unstable) and Ubuntu 26.04 have a package:

        ```bash
        sudo apt install whisper.cpp
        ```

        On other distributions, check that the whisper.cpp package contains `whisper-cli` (not every one does), or [build it from source](https://github.com/ggml-org/whisper.cpp#quick-start).

    === "Windows"

        ```powershell
        scoop install whisper-cpp
        ```

        Or unpack a `whisper-bin-x64.zip` from the [whisper.cpp releases](https://github.com/ggml-org/whisper.cpp/releases). Keep `whisper-cli.exe` next to the DLLs from the archive, then add the folder to `PATH` or set `verba.transcription.whisperPath`.

2. Download a model with the command **Verba: Download Whisper Model** (`dictation.downloadModel`). Models are fetched from [Hugging Face](https://huggingface.co/ggerganov/whisper.cpp) and stored in VS Code's global storage, shared across all workspaces.

3. Switch the transcription provider in `settings.json`:

    ```json
    {
      "verba.transcription.provider": "local",
      "verba.transcription.localModel": "base"
    }
    ```

An unknown `localModel` or `provider` value never switches to Deepgram: every dictation stops with a message naming the wrong value and the valid ones until you correct the setting (no restart needed). If the setting becomes invalid while you are recording, the recording is kept as long as the message is open: correct the setting and choose **Retry**. The text is inserted if the file (or terminal) you dictated into is in front again; otherwise it is copied to the clipboard. A continuous dictation that is already running stops; what you said until then is still inserted, or copied to the clipboard if another editor or the settings are in front.

!!! warning "Continuous dictation needs Deepgram"
    Continuous dictation (`dictation.startContinuous`) streams audio to Deepgram and has no local mode. With `provider: "local"` it does not start and says why: use single dictation, or set the provider to `"deepgram"`. If you switch to `local` during a continuous dictation, it stops; what you said until then is still inserted, or copied to the clipboard if another editor or the settings are in front. If cleaning up those last words hangs, press the shortcut: the raw transcript is then copied to the clipboard.

### Where Verba looks for whisper-cli

1. `verba.transcription.whisperPath`, if set: the absolute path of the binary (`~/` is allowed). If that file is missing or not executable, the dictation fails with a message; Verba does not pick another binary instead.
2. The usual install locations (Homebrew on macOS; `/usr/local/bin`, Homebrew and `/usr/bin` on Linux; Scoop on Windows) and the absolute folders in `PATH`. On Linux `PATH` comes first, so your own build wins over the distribution's package if its folder comes first there; on macOS and Windows the install locations come first. After changing `PATH`, restart VS Code completely.

`whisperPath` is a machine setting: a workspace's `.vscode/settings.json` cannot set it, because it names a program that Verba runs. For the same reason the current folder is never searched.

### Windows limitation

whisper.cpp receives its arguments in the system code page there. Glossary terms with non-ASCII characters (such as umlauts) would arrive garbled, so Verba leaves them out of whisper's prompt; the Claude cleanup still gets them. A temporary folder whose path contains characters outside that code page (for example a Cyrillic user name on a Western system) probably keeps `whisper-cli` from reading the recording.

## Available Models

| Model | Size | Speed | Quality |
|-------|------|-------|---------|
| `tiny` | ~75 MB | Fastest | Lower accuracy |
| `base` | ~148 MB | Fast | Good balance |
| `small` | ~488 MB | Moderate | Better accuracy |
| `medium` | ~1.5 GB | Slow | High accuracy |
| `large-v3-turbo` | ~1.6 GB | Slowest | Best accuracy |

!!! tip
    Start with `base`. If accuracy is insufficient, upgrade to `small` or `medium`. `large-v3-turbo` gives the best quality but needs the most disk space and processing time.

## Measured Quality and Latency

Measured on 2026-12-22 with the extension's own providers: 12 short developer dictations (six German, six English, 6–9 s each) containing 24 mentions of technical terms such as `Kubernetes`, `Keycloak` or `resolveConfig`. Local: whisper.cpp 1.8.3 (Homebrew, Metal) on an Apple M4 Pro. Deepgram: Nova-3, `multi`, from the same Mac, so its latency includes the network and varied between runs (the range covers two runs). A term counts only in its exact spelling, apart from case ("web hook" for `Webhook` is a miss).

| Backend | Word error rate | Terms right | Word error rate with glossary | Terms right with glossary | Median latency | Slowest |
|---------|------|------|------|------|------|------|
| `base` | 11.5 % | 11 of 24 | 7.0 % | 21 of 24 | 0.6 s | 0.8 s |
| `small` | 5.7 % | 16 of 24 | 1.8 % | 22 of 24 | 1.1 s | 1.2 s |
| `large-v3-turbo` | 3.1 % | 19 of 24 | 0.0 % | 24 of 24 | 1.6 s | 2.2 s |
| Deepgram Nova-3 | 4.8 % | 17 of 24 | 0.0 % | 24 of 24 | 0.9–1.7 s | 3.9 s |

- **Technical terms depend on the glossary more than on the model.** With them in the [glossary](../concepts/glossary.md), `large-v3-turbo` made no errors, like Deepgram, and `small` came close; without it, every backend misspelled some terms.
- **`base` is the weakest choice for technical dictation**, but fine for plain text and the fastest.
- **Latency is what you wait after a dictation**, before the cleanup. The local time includes loading the model, because the extension starts `whisper-cli` for each dictation. (The macOS app keeps the model in memory, so [its numbers](../macos/usage.md#offline-transcription-whispercpp) are lower.)
- **Without a GPU it is much slower.** `base` took about 5.5 s for one of these recordings on the CPU in a Linux container on the same Mac. Start with `base` or `small` there; a transcription is stopped after 120 s.

The recordings are synthetic (macOS `say`), so there is no background noise, hesitation or accent. Use the table to compare the backends; expect more errors with real speech. The testset and the runner are in [`packages/core/eval`](https://github.com/talent-factory/verba/tree/develop/packages/core/eval).

## How It Works

`TranscriptionService` uses a strategy pattern: `setProvider('deepgram' | 'local')` selects the active backend, and `process()` delegates to it. The cloud path goes through `core/deepgramProvider.ts`; the local path goes through `localWhisperProvider.ts`, which shells out to the `whisper-cli` binary and parses its output. Both implement the same `TranscriptionBackend` contract, so the rest of the pipeline — Claude post-processing, glossary, voice commands, course correction — is identical regardless of which provider transcribed the audio.

## Related Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `verba.transcription.provider` | `"deepgram"` | `"deepgram"` (cloud API) or `"local"` (whisper.cpp) |
| `verba.transcription.localModel` | `"base"` | `tiny`, `base`, `small`, `medium`, or `large-v3-turbo` |
| `verba.transcription.whisperPath` | `""` | Absolute path to `whisper-cli` / `whisper-cli.exe`; empty = search automatically. Machine setting |

See [Configuration](configuration.md) for the full settings reference.

# Tracedown

A cross-platform (macOS + Windows) markdown browser with **git-like version tracking**, **AI tagging & summaries**, **hybrid (keyword + vector) search**, a **knowledge graph**, and **AI-assisted folder organization**.

Built with [Tauri 2](https://tauri.app) (Rust) + a vanilla TypeScript / Vite frontend. No Electron, no Flutter — small binaries, native webview.

## Features

- **Reference + version history** — drag in `.md` files (or whole folders); Tracedown references the file on disk and snapshots a new version (with timestamp) whenever the content changes on refresh. Files over 100 MB are browsable but not tracked.
- **未整理 / 整理 (inbox / organized)** — everything imported lands in an inbox; you organize into folders as a layer on top. Folders are collapsible.
- **AI indexing** — per-document short summary + 10–20 location-aware tags, via any OpenAI-compatible or Anthropic endpoint. Batch with progress + live token metering; concurrency configurable.
- **Hybrid search** — SQLite **FTS5** (BM25) + **[sqlite-vec](https://github.com/asg017/sqlite-vec)** vector KNN over deduped keyword/summary embeddings, fused with RRF. Results show which keywords matched and whether a hit came from keyword vs vector.
- **Knowledge graph** — force-directed graph of documents + tags (Layer 0: tag co-occurrence + markdown links).
- **AI organize** — describe how you want things arranged; the AI proposes a folder tree (with descriptions + file placement), refine it in a Copilot-style chat, then apply.
- **Two black-and-white themes** — aggressive *cyber-industrial* and calm *Silicon-Valley-minimal*, each with light/dark. No emoji.
- **Fullscreen reading** (`Cmd+V`), **command-palette search** (`Cmd+K`).

## Develop

```bash
npm install
npm run tauri dev
```

## Build

```bash
npm run tauri build
```

Cross-platform release artifacts (macOS `.dmg`, Windows `.msi`/`.exe`) are produced by GitHub Actions on tag push — see `.github/workflows/release.yml`. Download from the [Releases](../../releases) page.

> Builds are unsigned. On macOS, right-click the app → **Open** the first time (Gatekeeper). On Windows, **More info → Run anyway** if SmartScreen prompts.

## AI configuration

Settings → AI: add one or more named profiles (OpenAI-compatible or Anthropic), set Base URL / API key / model, and optionally a separate embeddings endpoint + model. AI features are entirely optional; the app works as a plain version-tracking markdown browser without them.

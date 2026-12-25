# CongRead

[中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

[![CI](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml/badge.svg)](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml)

CongRead is an offline-first local ebook reader for Windows x64. Import TXT, EPUB, and PDF books into a local library, jump by chapter, in-book search result, or bookmark, and continue from the last reading position.

You can adjust font, size, line height, paragraph spacing, text width, and alignment. TXT and EPUB books can switch between vertical scrolling and pagination. Press `Ctrl+I` for immersive mode and `F11` for fullscreen. The keyboard button on the toolbar lists shortcuts.

**[Download installer](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.2-preview/CongRead-0.5.2.Setup.exe)** · [Download ZIP](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.2-preview/CongRead-win32-x64-0.5.2.zip) · [Release notes and checksums](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.2-preview)

Version `0.5.2` is an unsigned preview for Windows x64. Automatic updates are not enabled. Before upgrading, back up your library and download the new installer.

## What’s new in 0.5.2

- **Redesigned Porcelain Ink UI & themes** — Reworked the bookshelf, reader, side panels, dialogs, and secondary views with high-contrast Light, Sepia, and Dark palettes synced to native startup colors, plus swatch previews in the theme dialog.
- **Cleaner library & bookbinding covers** — Grouped top-bar tools, segmented status filters, hardbound geometric default covers, and calmer card hierarchy.
- **Steadier reading workspace** — Compact font-size capsule in the reader toolbar, stabilized task-row heights to prevent viewport shifts during indexing, alongside per-book typesetting (**仅本书** / **恢复继承全局**) and accurate resume.

![Library](docs/images/shelf.png)

![Reader](docs/images/reader.png)

![Notes](docs/images/notes.png)

## Install

1. Open [GitHub Releases](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.2-preview) and download `CongRead-0.5.2.Setup.exe`.
2. Compare the SHA-256 hash with the release page before running the installer.
3. Open CongRead from the Start menu.

You can also download `CongRead-win32-x64-0.5.2.zip`, extract it, and run `CongRead.exe`.

Requirements: 64-bit Windows 10 or later. CongRead stores imported copies and reading data locally. No account is required.

Run the command for your download in PowerShell from the download folder. Compare the SHA-256 with the matching file on the release page.

```powershell
Get-FileHash .\CongRead-0.5.2.Setup.exe -Algorithm SHA256
Get-FileHash .\CongRead-win32-x64-0.5.2.zip -Algorithm SHA256
```

## Features

- Import TXT, EPUB, and PDF; batch import, folder scan, and drag and drop
- TXT chapter detection, EPUB table of contents, and page-based PDF reading
- In-book search, library search, bookmarks, highlights and notes, and Markdown or TXT export
- Categories, tags, reading status, covers and metadata, trash and restore
- Reading statistics, local backup and restore
- Light, sepia, and dark themes, global and per-book typography settings, vertical scrolling or pagination
- Full keyboard navigation, high-contrast and display scaling support, and fast filtering and search for large libraries

Scanned PDFs can be viewed and resumed. CongRead does not provide OCR. DRM ebooks, account sync, and online bookstores are not supported.

### Fix garbled TXT text

Import tries UTF-8 and GB18030 automatically. If the text is garbled, open **Typesetting** on the reader toolbar, click **Encoding** next to the title, preview UTF-8, GB18030, or BIG5, then switch. The preview shows only the beginning of the book. Switching validates the whole book and rebuilds the table of contents and search index. The original file is left unchanged.

If the reading position or bookmarks cannot be matched reliably, CongRead explains the effect first. Cancel to keep the current version. After confirmation, unmatched bookmarks keep their excerpts, and unmatched progress starts from the beginning. Older books that lack original bytes and have no matching source file can still be read, but encoding cannot be switched.

### Browse the table of contents

The reader **Contents** button lists detected TXT volumes and chapters. Long lists can load more. Arrow keys, Home/End, Enter/Space, and Escape are supported. See the [chapter analysis notes](docs/chapter-analysis.md) for detection and navigation behavior.

The current chapter updates as you read. Analysis status and cancel controls appear in the contents panel. You can keep reading if analysis fails, is cancelled, or finds no chapters.

Use **Hide** to remove a false chapter and **Undo hide** immediately. **Manage hidden chapters** supports paging and restore. Hiding a parent volume keeps its child chapters and does not change the text or reading position.

## Data, backup, and uninstall

- After import, CongRead reads only its internal copy. It does not modify or delete your original files.
- You can restore books from Trash. Emptying Trash removes the internal copies and leaves your original files intact.
- Progress, bookmarks, notes, covers, and settings are stored in the current Windows user's app data folder, usually `%APPDATA%\CongRead`.
- You can export a local backup from the app. Backup files are not encrypted.
- Uninstall from Windows **Settings → Apps → Installed apps**. Uninstalling does not delete your original books.
- The app data folder (`%APPDATA%\CongRead`) remains after uninstall, so reinstalling CongRead resumes your existing library, bookmarks, and reading progress automatically. Delete that folder yourself if you no longer need the reading records.
- Development runs use the separate window title `CongRead Dev`, a DEV badge icon, and an isolated data folder (`%APPDATA%\CongRead Dev`) with automatic updates disabled by default so they never touch your release library.

## Limits

- 20 MiB (20,971,520 bytes) maximum per book; EPUB also enforces internal decompression, CSS, and XML safety limits
- Duplicate content is not imported twice
- The library always reads the internal copy created at import
- Delete, re-encode, and metadata edits affect only in-app data
- The current release and verification target is Windows x64

## Development

Requires Node.js 24.12 or newer. Packaging is not supported on Node.js 24.16.x; the repository scripts fail clearly instead of reporting a false success.

```bash
npm install
npm start
```

## Verification

```bash
npm run verify
```

This runs strict type checking, unit/component/integration tests, documentation tests, real Electron end-to-end tests, and a 10 MiB search first-page benchmark. Each benchmark round must stay at or under 300 ms. See the [search performance notes](docs/search-performance.md).

On Windows, test windows cannot take focus and stay below all regular application windows. They hide immediately if that protection fails. See the [test window notes](docs/test-window-behavior.md).

## Build

```bash
npm run build
npm run package
npm run make
```

- `build` produces production assets that Electron can load
- `package` produces an unpacked Windows x64 application directory
- `make` produces a Windows installer through Electron Forge

Without a release channel, `make` produces an unsigned installer and in-app updates stay off. Signed release steps are in the [Windows release plan](docs/windows-release.md).

## License and contributing

CongRead is released under the [MITNC-1.0 (MIT + NO CLAUDE) License](LICENSE) (source-available: standard MIT rights for everyone except Anthropic, its affiliates, and its training pipelines). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Product requirements](docs/V1_PRODUCT_REQUIREMENTS.md)
- [Technical design](docs/V1_TECHNICAL_DESIGN.md)

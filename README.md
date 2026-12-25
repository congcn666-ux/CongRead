# CongRead

**English** | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

[![CI](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml/badge.svg)](https://github.com/congcn666-ux/CongRead/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/congcn666-ux/CongRead?include_prereleases&label=preview)](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-1f5f61)](https://github.com/congcn666-ux/CongRead/releases)
[![Formats](https://img.shields.io/badge/formats-TXT%20%C2%B7%20EPUB%20%C2%B7%20PDF-295a55)](#features)
[![License](https://img.shields.io/badge/license-MITNC--1.0-374151)](LICENSE)

**An offline-first, privacy-respecting desktop ebook reader for Windows x64 — built for TXT, EPUB, and PDF.**
> **中文简介**：CongRead 是一款面向 Windows 的离线优先本地电子书阅读器，支持 TXT、EPUB 与 PDF，提供大文本自动分章与编码防乱码、毫秒级全书库全文检索、中文排版与单书覆盖、划线笔记导出 Markdown，无账号、无云端、无遥测。完整说明请阅读 [**简体中文 README**](README.zh-CN.md)。

Import your own books into a calm local library, jump by chapter, full-text search hit, or bookmark, and pick up on the exact sentence where you left off. No account, no cloud sync, no ads, and no telemetry.

**[Download Windows Installer (`.exe`)](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.3-preview/CongRead-0.5.3.Setup.exe)** · **[Download Portable ZIP](https://github.com/congcn666-ux/CongRead/releases/download/v0.5.3-preview/CongRead-win32-x64-0.5.3.zip)** · [Release Notes & SHA-256 Checksums](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview)

> Version `0.5.3` is an unsigned preview for Windows x64. Automatic updates are not enabled yet. Before upgrading, back up your library from the bookshelf and download the new installer.

---

## Why CongRead?

Most desktop ebook readers are either heavy library suites or cloud-tethered apps that struggle with large CJK TXT files, garbled encodings, or instant full-text search. CongRead focuses on fast, quiet, local-first reading:

| Area | What CongRead Provides |
| --- | --- |
| **Formats** | Local **TXT**, **EPUB**, and **PDF** (up to 20 MiB per book); batch import, folder scan, and drag & drop |
| **CJK & TXT Power** | Automatic **UTF-8 / GB18030** detection, non-destructive **UTF-8 / GB18030 / BIG5** re-encoding preview, and automatic volume/chapter detection |
| **Fast Full-Text Search** | SQLite FTS5 indexing across both single books and large libraries (1,000+ books); 10 MiB first-page search benchmark enforced at **≤ 300 ms** |
| **Typography & Themes** | Three high-contrast **Porcelain Ink** themes (Light, Sepia, Dark), vertical scroll or pagination, plus global defaults & per-book overrides (**仅本书** / **恢复继承全局**) |
| **Annotations & Export** | Bookmarks, text highlights, notes, jump-back-to-quote, and clean **Markdown / TXT** export |
| **Local-First Privacy** | 100% offline, zero telemetry, zero remote book fetches; reads internal copies without ever altering or deleting your original files |

---

## Screenshots

![CongRead Windows desktop ebook reader bookshelf view with Porcelain Ink light theme, hardbound default covers, tags, and reading status filters](docs/images/shelf-en.png)

![CongRead distraction-free desktop reading workspace for TXT and EPUB with custom typography and compact toolbar](docs/images/reader-en.png)

![CongRead reading annotations and notes side panel with inline highlights and Markdown or TXT export](docs/images/notes-en.png)

---

## What’s New in 0.5.3

- **Bilingual Chinese / English UI & automatic OS locale detection** — CongRead automatically launches in English on English/non-Chinese systems and Simplified Chinese on Chinese systems, and lets you freely switch between **Follow system**, **简体中文**, and **English** in **Language** settings (persisted across cold restarts with zero startup flicker).
- **MITNC-1.0 license & refreshed bilingual docs** — Updated to MITNC-1.0 (MIT + NO CLAUDE) and paired English and Chinese READMEs with matching native-language application screenshots.
- **Built on the 0.5.2 Porcelain Ink redesign** — Keeps the three high-contrast themes (Light, Sepia, Dark), hardbound geometric default covers, per-book typography (**仅本书** / **恢复继承全局**), and stabilized reader toolbar.

---

## Install (Windows 10 / 11 x64)

1. Open [GitHub Releases](https://github.com/congcn666-ux/CongRead/releases/tag/v0.5.3-preview) and download `CongRead-0.5.3.Setup.exe`.
2. Verify the SHA-256 hash in PowerShell before running the installer.
3. Launch **CongRead** from the Start menu (for SmartScreen on unsigned previews, click *More info* → *Run anyway*).

Or download the portable archive `CongRead-win32-x64-0.5.3.zip`, verify its SHA-256, extract it, and run `CongRead.exe` directly.

```powershell
Get-FileHash .\CongRead-0.5.3.Setup.exe -Algorithm SHA256
Get-FileHash .\CongRead-win32-x64-0.5.3.zip -Algorithm SHA256
```

Requirements: 64-bit Windows 10 or later. All books and reading records stay on your device; no account is required.

---

## Features

- **Flexible local import**: Import TXT, EPUB, and PDF via file picker, folder scan, batch import, or drag & drop; duplicate files are skipped automatically.
- **Structured navigation**: Automatic TXT volume/chapter detection, native EPUB table of contents, and page-based PDF reading.
- **Search & knowledge capture**: In-book search, full-library search across titles/authors/tags/chapters/body/notes, bookmarks, highlights, notes, and Markdown or TXT export.
- **Library organization**: Tags, reading status (`Unread`, `Reading`, `Finished`), cover & metadata editing, trash & restore, reading statistics, and local backup/restore.
- **Distraction-free reading**: Light, Sepia, and Dark themes, customizable font, size, line height, paragraph spacing, text width, and alignment, vertical scrolling or pagination, immersive mode (`Ctrl+I`), and fullscreen (`F11`).
- **Accessibility & scale**: Full keyboard navigation, Windows high-contrast & DPI scaling support, and cursor-based pagination for 1,000+ book libraries.

> Note: Scanned PDFs can be viewed and resumed, without OCR. DRM-protected ebooks, cloud account sync, and online bookstores are intentionally not supported.

### Fix garbled TXT text

CongRead automatically checks UTF-8 and GB18030 on import. If a TXT file looks garbled, open **Typesetting** on the reader toolbar, click **Encoding** next to the title, preview **UTF-8**, **GB18030**, or **BIG5**, and confirm the switch. The preview inspects the start of the text; switching validates the whole file and rebuilds the table of contents and search index while leaving your original source file untouched.

If your reading progress or bookmarks cannot be matched reliably after re-encoding, CongRead explains the impact first so you can cancel safely. After confirmation, unmatched bookmarks keep their original quotes and notes, and unmatched progress resets cleanly to the start.

### Browse and curate the table of contents

Open **Contents** in the reader toolbar to browse detected TXT volumes and chapters (long outlines load incrementally). Arrow keys, `Home`/`End`, `Enter`/`Space`, and `Escape` are supported. See the [chapter analysis notes](docs/chapter-analysis.md) for detection and navigation rules.

False-positive chapter entries can be removed with **Hide** (with instant **Undo hide**), and restored anytime from **Manage hidden chapters**. Hiding a parent volume keeps its child chapters intact without altering text or reading position.

---

## Data, Backup, and Uninstall

- **Source files stay untouched**: After import, CongRead reads only its internal copy and never modifies or deletes your original files.
- **Safe deletion**: Removing a book sends it to Trash where it can be restored. Emptying Trash deletes only internal copies.
- **Local storage path**: Reading progress, bookmarks, notes, covers, and preferences live in `%APPDATA%\CongRead`.
- **Portable local backups**: Export and restore complete library backups directly inside the app (backup archives are unencrypted; store them safely).
- **Uninstall**: Uninstall via Windows **Settings → Apps → Installed apps**. Your original books are never removed, and `%APPDATA%\CongRead` is preserved by default so reinstalling CongRead resumes your library automatically. Delete that folder manually if you want a clean wipe.
- **Isolated development mode**: Running from source uses a separate window title (`CongRead Dev`), a DEV icon, and an isolated data directory (`%APPDATA%\CongRead Dev`) with auto-update disabled so development never touches your personal library.

---

## FAQ

**Is CongRead completely offline and free of telemetry?**
Yes. CongRead does not require an account, does not phone home, and never fetches remote book assets.

**Why won't my old GBK / Big5 Chinese TXT novel display properly?**
Open the book, click **Typesetting → Encoding**, preview UTF-8 / GB18030 / BIG5, and apply the correct encoding without changing your original `.txt` file.

**How does CongRead handle large libraries and 10 MiB+ TXT files?**
Books are indexed in background worker threads with SQLite FTS5. The automated benchmark enforces a **≤ 300 ms** ceiling on 10 MiB first-page searches across all query classes.

**Does uninstalling CongRead delete my ebooks or notes?**
No. Original files are never touched, and `%APPDATA%\CongRead` stays intact across reinstalls unless you remove it yourself.

---

## Limits

- 20 MiB (20,971,520 bytes) maximum per book; EPUB also enforces decompression, CSS, and XML safety limits
- Duplicate content is not imported twice
- The library always reads the internal copy created at import
- Delete, re-encode, and metadata edits affect only in-app data
- Current supported and verified platform: Windows x64

---

## Development & Verification

Requires **Node.js 24.12 or newer** (packaging is not supported on Node.js 24.16.x due to an upstream Electron Packager regression; repository scripts fail explicitly if detected).

```bash
npm install
npm start
```

Run the full verification suite (strict TypeScript check, unit/component/integration tests, doc tests, real Electron end-to-end tests, and the 10 MiB ≤ 300 ms search benchmark):

```bash
npm run verify
```

See the [search performance notes](docs/search-performance.md) for benchmark methodology. On Windows, automated test windows stay non-focusable below regular desktop windows and hide immediately if that guard fails; see the [test window notes](docs/test-window-behavior.md).

### Build & package

```bash
npm run build
npm run package
npm run make
```

- `build` produces production assets for Electron
- `package` produces an unpacked Windows x64 app directory
- `make` builds the Windows installer and portable ZIP via Electron Forge

Without a configured release channel, `make` outputs unsigned preview artifacts with in-app auto-update disabled. See the [Windows release plan](docs/windows-release.md) for signed release procedures.

---

## License and Contributing

CongRead is released under the **[MITNC-1.0 (MIT + NO CLAUDE) License](LICENSE)** (source-available: standard MIT rights for everyone except Anthropic, its affiliates, and its training pipelines). Third-party notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

- [简体中文说明 (Chinese README)](README.zh-CN.md)
- [日本語ドキュメント (Japanese README)](README.ja.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Product Requirements](docs/V1_PRODUCT_REQUIREMENTS.md)
- [Technical Design](docs/V1_TECHNICAL_DESIGN.md)

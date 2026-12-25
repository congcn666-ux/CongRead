# Changelog

All notable changes to CongRead are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.3] - 2026-12-25

### Added

- Full Chinese / English bilingual UI with automatic OS locale detection (`Follow system` / `简体中文` / `English`), zero-flicker startup injection, SQLite v8 preference persistence, and dedicated **Language** settings dialog accessible from both the bookshelf and the reader theme dialog.
- Dedicated English application screenshots for the English primary README alongside refreshed Chinese screenshots for `README.zh-CN.md`.

### Changed

- Switched project license to **MITNC-1.0 (MIT + NO CLAUDE License)**.
- Promoted the English README to `README.md` with full Chinese (`README.zh-CN.md`) and Japanese (`README.ja.md`) translations, bilingual repository metadata, and hardened `.gitignore` rules for local workspace files.

## [0.5.2] - 2026-12-21

### Changed

- Redesigned the bookshelf, reader toolbar, side panels, dialogs, and secondary pages around a unified Porcelain Ink three-theme system (light, sepia, dark) synced with native window startup colors.
- Grouped library top-bar tools cleanly, replaced default book covers with hardbound bookbinding motifs, added theme swatch previews, and upgraded status filters into segmented controls.

### Fixed

- Removed paint-property button transitions that caused brief gray mid-frames during theme switches, and stabilized background task row heights to eliminate reader viewport shifts when indexing starts or finishes.

## [0.5.1] - 2026-12-21

### Added

- Per-book typography and reading mode overrides with a reset to global preferences.
- Navigation from library search to highlighted passages and recovery prompts for mismatched reading positions.

### Fixed

- TXT paragraph alignment after restarting, changing typography or resizing the reader.
- Book card actions could be clipped by the task panel on narrow Windows layouts.

### Changed

- Excluded local workspace notes and tool configurations from the public repository.

## [0.5.0] - 2026-12-19

### Added

- Public unsigned Windows x64 preview with TXT, EPUB, and PDF reading.
- Chapter navigation, in-book search, library search, bookmarks, notes, export, categories, tags, covers, trash, reading statistics, backup and restore.
- Vertical scrolling and pagination for TXT and EPUB, plus themes and typography controls.

### Notes

- This build is not code-signed. Windows may show an unknown publisher warning.
- Automatic updates are disabled until a signed 1.0.0 release is available.
- The previous public preview was tagged `v0.2.0-preview`.

## [0.2.0-preview] - 2026-12-19

### Added

- First public unsigned installer and portable ZIP.

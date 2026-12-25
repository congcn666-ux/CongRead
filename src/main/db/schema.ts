import type { SchemaMigration } from './migrations'
import { migrateHiddenChapterChoices } from './chapter-hidden-migration'

// For MVP TXT books, content_hash remains the SHA-256 of normalized decoded UTF-8 text.

const INITIAL_SCHEMA_SQL = String.raw`
CREATE TABLE books (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  format TEXT NOT NULL CHECK(format IN ('txt', 'epub', 'pdf')),
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 1000),
  author TEXT CHECK(author IS NULL OR length(author) <= 1000),
  description TEXT CHECK(description IS NULL OR length(description) <= 100000),
  imported_title TEXT NOT NULL CHECK(length(trim(imported_title)) BETWEEN 1 AND 1000),
  imported_author TEXT CHECK(imported_author IS NULL OR length(imported_author) <= 1000),
  imported_description TEXT CHECK(imported_description IS NULL OR length(imported_description) <= 100000),
  content_hash TEXT NOT NULL UNIQUE CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  source_encoding TEXT CHECK(source_encoding IS NULL OR length(source_encoding) BETWEEN 1 AND 64),
  original_file_name TEXT NOT NULL CHECK(length(original_file_name) BETWEEN 1 AND 1000),
  original_path TEXT CHECK(original_path IS NULL OR length(original_path) BETWEEN 1 AND 32767),
  content_length INTEGER NOT NULL CHECK(content_length >= 0),
  cover_asset_id TEXT,
  status TEXT NOT NULL DEFAULT 'unread' CHECK(status IN ('unread', 'reading', 'finished')),
  imported_at TEXT NOT NULL CHECK(length(imported_at) BETWEEN 20 AND 35),
  last_read_at TEXT CHECK(last_read_at IS NULL OR length(last_read_at) BETWEEN 20 AND 35),
  deleted_at TEXT CHECK(deleted_at IS NULL OR length(deleted_at) BETWEEN 20 AND 35),
  UNIQUE(id, format),
  FOREIGN KEY (cover_asset_id) REFERENCES assets(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE reading_progress (
  book_id TEXT PRIMARY KEY,
  locator_schema_version INTEGER NOT NULL CHECK(locator_schema_version > 0),
  locator_format TEXT NOT NULL CHECK(locator_format IN ('txt', 'epub', 'pdf')),
  locator_json TEXT NOT NULL CHECK(
    CASE WHEN json_valid(locator_json) THEN
      json_type(locator_json) = 'object'
      AND json_extract(locator_json, '$.schemaVersion') = locator_schema_version
      AND json_extract(locator_json, '$.format') = locator_format
    ELSE 0 END
  ),
  percentage REAL NOT NULL CHECK(percentage >= 0 AND percentage <= 100),
  updated_at TEXT CHECK(updated_at IS NULL OR length(updated_at) BETWEEN 20 AND 35),
  FOREIGN KEY (book_id, locator_format) REFERENCES books(id, format) ON DELETE CASCADE
) STRICT;

CREATE TABLE chapters (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  book_id TEXT NOT NULL,
  parent_id TEXT,
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 1000),
  level INTEGER NOT NULL CHECK(level >= 0),
  sort_order INTEGER NOT NULL CHECK(sort_order >= 0),
  locator_schema_version INTEGER NOT NULL CHECK(locator_schema_version > 0),
  locator_format TEXT NOT NULL CHECK(locator_format IN ('txt', 'epub', 'pdf')),
  start_locator_json TEXT NOT NULL CHECK(
    CASE WHEN json_valid(start_locator_json) THEN
      json_type(start_locator_json) = 'object'
      AND json_extract(start_locator_json, '$.schemaVersion') = locator_schema_version
      AND json_extract(start_locator_json, '$.format') = locator_format
    ELSE 0 END
  ),
  end_locator_json TEXT CHECK(end_locator_json IS NULL OR CASE WHEN json_valid(end_locator_json) THEN
    json_type(end_locator_json) = 'object'
    AND json_extract(end_locator_json, '$.schemaVersion') = locator_schema_version
    AND json_extract(end_locator_json, '$.format') = locator_format
  ELSE 0 END),
  rule_version INTEGER NOT NULL CHECK(rule_version > 0),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0, 1)),
  UNIQUE(book_id, id),
  UNIQUE(book_id, sort_order),
  FOREIGN KEY (book_id, locator_format) REFERENCES books(id, format) ON DELETE CASCADE,
  FOREIGN KEY (book_id, parent_id) REFERENCES chapters(book_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE annotations (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  book_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('bookmark', 'highlight', 'underline', 'note')),
  chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
  chapter_title TEXT CHECK(chapter_title IS NULL OR length(chapter_title) <= 1000),
  locator_schema_version INTEGER NOT NULL CHECK(locator_schema_version > 0),
  locator_format TEXT NOT NULL CHECK(locator_format IN ('txt', 'epub', 'pdf')),
  start_locator_json TEXT NOT NULL CHECK(
    CASE WHEN json_valid(start_locator_json) THEN
      json_type(start_locator_json) = 'object'
      AND json_extract(start_locator_json, '$.schemaVersion') = locator_schema_version
      AND json_extract(start_locator_json, '$.format') = locator_format
    ELSE 0 END
  ),
  end_locator_json TEXT CHECK(end_locator_json IS NULL OR CASE WHEN json_valid(end_locator_json) THEN
    json_type(end_locator_json) = 'object'
    AND json_extract(end_locator_json, '$.schemaVersion') = locator_schema_version
    AND json_extract(end_locator_json, '$.format') = locator_format
  ELSE 0 END),
  quote TEXT,
  note TEXT,
  orphaned INTEGER NOT NULL DEFAULT 0 CHECK(orphaned IN (0, 1)),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35),
  CHECK(kind = 'bookmark' OR end_locator_json IS NOT NULL),
  CHECK(kind != 'note' OR note IS NOT NULL),
  FOREIGN KEY (book_id, locator_format) REFERENCES books(id, format) ON DELETE CASCADE
) STRICT;

CREATE TABLE tags (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  name TEXT NOT NULL CHECK(name = trim(name) AND length(name) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35)
) STRICT;

CREATE TABLE book_tags (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  PRIMARY KEY(book_id, tag_id)
) STRICT;

CREATE TABLE reader_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  schema_version INTEGER NOT NULL CHECK(schema_version > 0),
  theme TEXT NOT NULL DEFAULT 'system' CHECK(theme IN ('system', 'light', 'eye-care', 'dark')),
  font_family TEXT CHECK(font_family IS NULL OR length(font_family) BETWEEN 1 AND 200),
  font_size INTEGER NOT NULL DEFAULT 20 CHECK(font_size BETWEEN 14 AND 34),
  line_height REAL NOT NULL DEFAULT 1.8 CHECK(line_height BETWEEN 1 AND 3),
  paragraph_spacing REAL NOT NULL DEFAULT 1 CHECK(paragraph_spacing BETWEEN 0 AND 4),
  content_width INTEGER NOT NULL DEFAULT 760 CHECK(content_width BETWEEN 320 AND 1600),
  text_align TEXT NOT NULL DEFAULT 'left' CHECK(text_align IN ('left', 'justify')),
  reading_mode TEXT NOT NULL DEFAULT 'scroll' CHECK(reading_mode IN ('scroll', 'paged')),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35)
) STRICT;

CREATE TABLE reading_sessions (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL CHECK(length(started_at) BETWEEN 20 AND 35),
  last_activity_at TEXT NOT NULL CHECK(length(last_activity_at) BETWEEN 20 AND 35),
  ended_at TEXT CHECK(ended_at IS NULL OR length(ended_at) BETWEEN 20 AND 35),
  active_seconds INTEGER NOT NULL DEFAULT 0 CHECK(active_seconds >= 0),
  estimated_characters INTEGER NOT NULL DEFAULT 0 CHECK(estimated_characters >= 0),
  CHECK(ended_at IS NULL OR ended_at >= started_at),
  CHECK(last_activity_at >= started_at)
) STRICT;

CREATE TABLE assets (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('cover', 'thumbnail', 'resource')),
  relative_path TEXT NOT NULL CHECK(
    length(relative_path) BETWEEN 1 AND 4096
    AND relative_path NOT LIKE '/%'
    AND relative_path NOT LIKE '\%'
    AND relative_path NOT GLOB '[A-Za-z]:*'
    AND instr(relative_path, ':') = 0
    AND instr(relative_path, char(0)) = 0
    AND replace(relative_path, '\', '/') != '..'
    AND replace(relative_path, '\', '/') NOT LIKE '../%'
    AND replace(relative_path, '\', '/') NOT LIKE '%/../%'
    AND replace(relative_path, '\', '/') NOT LIKE '%/..'
  ),
  media_type TEXT CHECK(media_type IS NULL OR length(media_type) BETWEEN 1 AND 255),
  byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
  content_hash TEXT CHECK(content_hash IS NULL OR (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*')),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  UNIQUE(book_id, relative_path)
) STRICT;

CREATE TABLE import_jobs (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  total_items INTEGER NOT NULL CHECK(total_items >= 0),
  completed_items INTEGER NOT NULL DEFAULT 0 CHECK(completed_items >= 0 AND completed_items <= total_items),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  started_at TEXT CHECK(started_at IS NULL OR length(started_at) BETWEEN 20 AND 35),
  finished_at TEXT CHECK(finished_at IS NULL OR length(finished_at) BETWEEN 20 AND 35),
  error_code TEXT CHECK(error_code IS NULL OR length(error_code) BETWEEN 1 AND 128)
) STRICT;

CREATE TABLE import_items (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  job_id TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  item_index INTEGER NOT NULL CHECK(item_index >= 0),
  source_name TEXT NOT NULL CHECK(length(source_name) BETWEEN 1 AND 1000),
  source_path TEXT CHECK(source_path IS NULL OR length(source_path) BETWEEN 1 AND 32767),
  format TEXT CHECK(format IS NULL OR format IN ('txt', 'epub', 'pdf')),
  state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'success', 'duplicate', 'failed', 'cancelled')),
  book_id TEXT REFERENCES books(id) ON DELETE SET NULL,
  content_hash TEXT CHECK(content_hash IS NULL OR (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*')),
  error_code TEXT CHECK(error_code IS NULL OR length(error_code) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35),
  UNIQUE(job_id, item_index)
) STRICT;

CREATE TRIGGER annotations_chapter_book_insert
BEFORE INSERT ON annotations
WHEN NEW.chapter_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.chapter_id AND book_id = NEW.book_id)
BEGIN
  SELECT RAISE(ABORT, 'annotation chapter belongs to another book');
END;

CREATE TRIGGER annotations_chapter_book_update
BEFORE UPDATE OF book_id, chapter_id ON annotations
WHEN NEW.chapter_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.chapter_id AND book_id = NEW.book_id)
BEGIN
  SELECT RAISE(ABORT, 'annotation chapter belongs to another book');
END;

CREATE TRIGGER books_cover_asset_insert
BEFORE INSERT ON books
WHEN NEW.cover_asset_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM assets WHERE id = NEW.cover_asset_id AND book_id = NEW.id AND kind IN ('cover', 'thumbnail'))
BEGIN
  SELECT RAISE(ABORT, 'cover asset belongs to another book');
END;

CREATE TRIGGER books_cover_asset_update
BEFORE UPDATE OF cover_asset_id ON books
WHEN NEW.cover_asset_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM assets WHERE id = NEW.cover_asset_id AND book_id = NEW.id AND kind IN ('cover', 'thumbnail'))
BEGIN
  SELECT RAISE(ABORT, 'cover asset belongs to another book');
END;

CREATE TRIGGER assets_cover_reference_update
BEFORE UPDATE OF book_id, kind ON assets
WHEN EXISTS (
  SELECT 1 FROM books
  WHERE cover_asset_id = OLD.id
    AND (id != NEW.book_id OR NEW.kind NOT IN ('cover', 'thumbnail'))
)
BEGIN
  SELECT RAISE(ABORT, 'referenced cover asset cannot change ownership or kind');
END;

CREATE INDEX books_library_order_idx ON books(deleted_at, last_read_at DESC, imported_at DESC, id);
CREATE INDEX books_imported_order_idx ON books(deleted_at, imported_at DESC, id);
CREATE INDEX books_author_order_idx ON books(deleted_at, author COLLATE NOCASE, id);
CREATE INDEX books_status_idx ON books(status, deleted_at);
CREATE INDEX books_title_idx ON books(title COLLATE NOCASE);
CREATE INDEX reading_progress_percentage_idx ON reading_progress(percentage);
CREATE INDEX chapters_book_order_idx ON chapters(book_id, hidden, sort_order);
CREATE INDEX chapters_parent_idx ON chapters(book_id, parent_id);
CREATE INDEX annotations_book_kind_order_idx ON annotations(book_id, kind, created_at DESC, id);
CREATE INDEX annotations_chapter_idx ON annotations(chapter_id);
CREATE UNIQUE INDEX annotations_bookmark_txt_position_idx
  ON annotations(book_id, locator_schema_version, json_extract(start_locator_json, '$.offset'))
  WHERE kind = 'bookmark' AND locator_format = 'txt';
CREATE UNIQUE INDEX annotations_bookmark_epub_position_idx
  ON annotations(book_id, locator_schema_version, json_extract(start_locator_json, '$.cfi'), json_extract(start_locator_json, '$.spineIndex'))
  WHERE kind = 'bookmark' AND locator_format = 'epub';
CREATE UNIQUE INDEX annotations_bookmark_pdf_position_idx
  ON annotations(
    book_id,
    locator_schema_version,
    json_extract(start_locator_json, '$.pageIndex'),
    coalesce(json_extract(start_locator_json, '$.x'), -1),
    coalesce(json_extract(start_locator_json, '$.y'), -1)
  )
  WHERE kind = 'bookmark' AND locator_format = 'pdf';
CREATE UNIQUE INDEX tags_name_idx ON tags(name COLLATE NOCASE);
CREATE INDEX book_tags_tag_idx ON book_tags(tag_id, book_id);
CREATE INDEX reading_sessions_book_time_idx ON reading_sessions(book_id, started_at DESC);
CREATE INDEX reading_sessions_time_idx ON reading_sessions(started_at, ended_at);
CREATE INDEX assets_book_kind_idx ON assets(book_id, kind);
CREATE INDEX assets_hash_idx ON assets(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX import_jobs_state_created_idx ON import_jobs(state, created_at);
CREATE INDEX import_items_job_state_idx ON import_items(job_id, state, item_index);
CREATE INDEX import_items_hash_idx ON import_items(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX import_items_book_idx ON import_items(book_id) WHERE book_id IS NOT NULL;
`

export const DATABASE_MIGRATIONS: readonly SchemaMigration[] = Object.freeze([
  Object.freeze({ version: 1, name: 'initial_schema', sql: INITIAL_SCHEMA_SQL }),
  Object.freeze({
    version: 2,
    name: 'legacy_migration_completion',
    sql: String.raw`
CREATE TABLE legacy_migration_completion (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  run_id TEXT NOT NULL UNIQUE CHECK(length(run_id) = 32 AND run_id NOT GLOB '*[^0-9a-f]*'),
  source_snapshot_hash TEXT NOT NULL CHECK(length(source_snapshot_hash) = 64 AND source_snapshot_hash NOT GLOB '*[^0-9a-f]*'),
  source_manifest_hash TEXT NOT NULL CHECK(length(source_manifest_hash) = 64 AND source_manifest_hash NOT GLOB '*[^0-9a-f]*'),
  migration_set_hash TEXT NOT NULL CHECK(length(migration_set_hash) = 64 AND migration_set_hash NOT GLOB '*[^0-9a-f]*'),
  completed_at TEXT NOT NULL CHECK(length(completed_at) BETWEEN 20 AND 35)
) STRICT;
`,
  }),
  Object.freeze({
    version: 3,
    name: 'chapter_analysis_state',
    sql: String.raw`
CREATE TABLE chapter_analyses (
  book_id TEXT PRIMARY KEY,
  locator_format TEXT NOT NULL CHECK(locator_format = 'txt'),
  content_hash TEXT NOT NULL CHECK(length(content_hash) = 64 AND instr(content_hash, char(0)) = 0 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  content_length INTEGER NOT NULL CHECK(content_length >= 0),
  rule_version INTEGER NOT NULL CHECK(rule_version > 0),
  generation TEXT NOT NULL CHECK(length(generation) = 36 AND instr(generation, char(0)) = 0
    AND generation GLOB '????????-????-????-????-????????????'
    AND replace(generation, '-', '') NOT GLOB '*[^0-9a-f]*'
    AND length(replace(generation, '-', '')) = 32),
  chapter_count INTEGER NOT NULL CHECK(chapter_count BETWEEN 0 AND 20000),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35),
  FOREIGN KEY (book_id, locator_format) REFERENCES books(id, format) ON DELETE CASCADE
) STRICT;
`,
  }),
  Object.freeze({
    version: 4,
    name: 'chapter_hidden_choices',
    data: Object.freeze({ id: 'chapter-hidden-backfill-v1', run: migrateHiddenChapterChoices }),
    sql: String.raw`
CREATE TABLE chapter_hidden_state (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  choice_count INTEGER NOT NULL CHECK(choice_count BETWEEN 0 AND 100000)
) STRICT;
CREATE TABLE chapter_hidden_choices (
  book_id TEXT NOT NULL,
  locator_format TEXT NOT NULL CHECK(locator_format = 'txt'),
  content_hash TEXT NOT NULL CHECK(length(content_hash) = 64 AND instr(content_hash, char(0)) = 0 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  content_length INTEGER NOT NULL CHECK(content_length BETWEEN 1 AND 41943040),
  start_offset INTEGER NOT NULL CHECK(start_offset >= 0 AND start_offset < content_length),
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL CHECK(length(created_at) BETWEEN 20 AND 35),
  PRIMARY KEY(book_id, content_hash, start_offset),
  FOREIGN KEY(book_id, locator_format) REFERENCES books(id, format) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER chapter_hidden_insert AFTER INSERT ON chapter_hidden_choices BEGIN
  INSERT INTO chapter_hidden_state(book_id, revision, choice_count) VALUES (NEW.book_id, 1, 1)
    ON CONFLICT(book_id) DO UPDATE SET revision = revision + 1, choice_count = choice_count + 1;
END;
CREATE TRIGGER chapter_hidden_delete AFTER DELETE ON chapter_hidden_choices BEGIN
  UPDATE chapter_hidden_state SET revision = revision + 1, choice_count = choice_count - 1 WHERE book_id = OLD.book_id;
END;
CREATE TRIGGER chapter_hidden_immutable BEFORE UPDATE ON chapter_hidden_choices BEGIN
  SELECT RAISE(ABORT, 'hidden choices must be removed and reinserted');
END;
`,
  }),
  Object.freeze({
    version: 5,
    name: 'update_check_on_startup',
    sql: 'ALTER TABLE reader_settings ADD COLUMN update_check_on_startup INTEGER NOT NULL DEFAULT 1 CHECK(update_check_on_startup IN (0, 1));\n',
  }),
  Object.freeze({
    version: 6,
    name: 'shelf_pagination_indexes',
    sql: 'CREATE INDEX books_deleted_id_idx ON books(deleted_at, id);\n',
  }),
  Object.freeze({
    version: 7,
    name: 'book_preferences_overrides',
    sql: String.raw`
CREATE TABLE book_preferences (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL CHECK(json_valid(preferences_json) AND json_type(preferences_json) = 'object'),
  updated_at TEXT NOT NULL CHECK(length(updated_at) BETWEEN 20 AND 35)
) STRICT;
`,
  }),
  Object.freeze({
    version: 8,
    name: 'language_preference',
    sql: "ALTER TABLE reader_settings ADD COLUMN language TEXT NOT NULL DEFAULT 'system' CHECK(language IN ('system', 'zh-CN', 'en'));\n",
  }),
])

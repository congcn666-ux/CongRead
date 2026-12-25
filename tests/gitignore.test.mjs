import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const privatePaths = [
  'covers/local.png', 'profile/covers/123-thumb.png', 'custom/covers/123.jpg', 'custom/covers/photo.JPEG',
  'custom/.congread-123.tmp', '阅读笔记-长夜.md', 'custom/阅读笔记-样书.MD',
  'custom/search/id.sqlite.encoding', 'custom/search/id.sqlite.previous',
  'custom/books/id/.source-123.tmp', 'custom/books/id/.encoding-123/metadata.json',
  '.env', '.env.production', '.npmrc', 'certs/sign.pfx', 'certs/private.key',
  'certs/sign.p12', 'certs/private.pem', 'certs/private.p8', 'certs/private.pvk',
  'certs/private.snk', 'certs/private.pkcs12', 'release-secrets/signing.json',
  'user-data/Preferences', 'books/book/source.bin', 'library.json', 'settings.json',
  'profile/congread.sqlite', 'profile/congread.sqlite-wal', 'profile/congread.sqlite-shm',
  'exports/annotations.json', 'backups/library.zip', 'old.bundle', 'novel.epub',
  'novel.pdf', 'personal.txt', 'tests/fixtures/unreviewed.txt', 'out/CongRead.exe',
  'test-results/screenshot.png', 'playwright-report/index.html', '.codex/config.toml',
  'AGENTS.md', 'src/AGENTS.md', 'AGENTS.override.md',
  'HANDOFF.md', 'docs/HANDOFF.md', 'HANDOFF.local.md',
  'CLAUDE.md', 'src/CLAUDE.md', 'CLAUDE.local.md',
  'GEMINI.md', 'docs/GEMINI.md', 'CODEX.md', 'COPILOT.md',
  'PROMPT.md', 'PROMPTS.md', 'notes/review.prompt.md', 'docs/helper.agent.md', 'local.handoff.md',
  'docs/prompt.md', 'docs/prompt-v2.md', 'docs/prompts/task.md', 'prompts/system.md',
  'docs/tasks/progress.md', 'docs/tasks/README.md', 'docs/tasks/quality/q01.md',
  'docs/agents/plan.md', 'docs/ai-notes/scratch.md',
  '.ai/state.json', '.grok/settings.json', '.claude/settings.json', '.cursor/rules.md',
  '.agents/skills/example.md', '.antigravity/config.json', '.gemini/settings.json',
  '.windsurf/rules.md', '.cursorrules', '.cursorignore', '.windsurfrules',
  '.github/copilot-instructions.md', '.github/instructions/ts.instructions.md',
  '.github/prompts/fix.prompt.md', '.github/agents/reviewer.agent.md',
  '.cline/config.json', '.clinerules', '.clinerules/default.md',
  '.roo/rules.md', '.roorules', '.roomodes', '.continue/config.json',
  '.opencode/settings.json', '.orca/state.json', '.swarm/board.json',
  '.trae/rules.md', '.kiro/specs/plan.md', '.qoder/config.json',
  '.mcp.json', 'mcp.json', '.aider.chat.history.md', '.aider.input.history',
]
const publicPaths = [
  'src/main/services/covers/select.ts', 'src/main/services/covers/store.ts',
  'src/main/services/tasks/coordinator.ts', 'src/main/services/updates/prompt.ts',
  '.github/workflows/ci.yml', '.env.example', 'package-lock.json', 'src/main/app.ts',
  'README.md', 'README.zh-CN.md', 'README.ja.md',
  'docs/V1_PRODUCT_REQUIREMENTS.md', 'docs/V1_TECHNICAL_DESIGN.md',
  'docs/chapter-analysis.md', 'docs/release-checklist.md',
  'tests/fixtures/长夜样书.txt', 'tests/fixtures/legacy-0.1.0/library.json',
  'tests/fixtures/legacy-0.1.0/books/11111111-1111-4111-8111-111111111111/content.txt',
  'assets/icon.png', 'assets/icon.ico', 'docs/images/shelf.png', 'docs/images/reader.png', 'docs/images/notes.png', 'LICENSE',
  'CONTRIBUTING.md', 'CHANGELOG.md',
]
const ignored = execFileSync('git', ['-c', 'core.excludesFile=', 'check-ignore', '--no-index', '--stdin', '-z'], {
  cwd, encoding: 'utf8', input: [...privatePaths, ...publicPaths, ''].join('\0'),
})
assert.deepEqual(ignored.split('\0').filter(Boolean), privatePaths)
assert.equal(execFileSync('git', ['ls-files', '-ci', '--exclude-per-directory=.gitignore'], { cwd, encoding: 'utf8' }), '')

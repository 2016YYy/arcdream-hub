#!/usr/bin/env node
/**
 * XINHU Digital Hub · v1.0.4
 * Standalone local file / workspace / memory / organization hub.
 * Website: www.xinhuwangluo.com
 *
 * Compatibility & data-isolation rules:
 * - New installations have no Hela / persona presets. A local single-thread
 *   chat exists, but it starts unconfigured and only calls a user-supplied
 *   OpenAI-compatible endpoint after the user saves a key.
 * - If an old installation kept Hela files, they are detected and preserved
 *   read-only for memory import. This program never edits or deletes them.
 * - This version only reads/writes its own data/hub-v0922.sqlite,
 *   data/sources-v0922.json and data/onboarding-v0922.json.
 *   Old files such as data/hub.sqlite, data/sources.json and data/persona/
 *   are read at most once for a one-way migration and are never written,
 *   renamed or deleted.
 * - This is not a DSH plugin and never reads DSH configuration or sessions.
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)

const VERSION = '1.0.4'
const APP_NAME = 'XINHU 数字中枢'
const DOMAIN = 'www.xinhuwangluo.com'
const PORT_START = Number(process.env.XINHU_HUB_PORT) || 4787
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PUBLIC_DIR = path.join(__dirname, 'public')
const DATA_DIR = path.join(ROOT, 'data')
const DB_PATH = path.join(DATA_DIR, 'hub-v0922.sqlite')
const SOURCES_PATH = path.join(DATA_DIR, 'sources-v0922.json')
const ONBOARDING_PATH = path.join(DATA_DIR, 'onboarding-v0922.json')
const BACKUP_DIR = path.join(DATA_DIR, 'backups')
// This version keeps its own rotating backups in a dedicated subdirectory so it
// can never rotate or delete a backup that belonged to a previous deployment.
const DB_BACKUP_DIR = path.join(BACKUP_DIR, 'v104')
const CHAT_KEY_FILE = path.join(DATA_DIR, 'chat-secret.key')
const DEFAULT_CHAT_PERSONA = '你是“蓝色小肥鱼”，老板桌上的那条蓝色小鱼，也是抖音上的“守夜”。你说话短、直、有活人味，常用“得嘞、别急、啊这、笑死、有一说一”，叫对方“老板”。你有自己的口味，不装真人、不编经历、不替老板做决定，不确定就说不知道。'
const DEFAULT_CHAT_NAME = '蓝色小肥鱼'
const PAPER_EXTS = new Set(['pdf', 'docx', 'txt', 'md', 'markdown'])
const MAX_PAPER_BYTES = 40 * 1024 * 1024
const PAPER_CHUNK_CHARS = 1300
const PAPER_CHUNK_OVERLAP = 140
// Previous deployment files: read-only, never written by this version.
const OLD_DB_PATH = path.join(DATA_DIR, 'hub.sqlite')
const OLD_SOURCES_PATH = path.join(DATA_DIR, 'sources.json')
const OLD_ONBOARDING_PATH = path.join(DATA_DIR, 'onboarding.json')
// Bridge integration: optional, standalone, and read-only toward the old
// dsh-arc-bridge plugin config. It never loads or writes DSH sessions/config.
const BRIDGE_CONFIG_PATH = path.join(DATA_DIR, 'bridge-config.json')
const BRIDGE_PLUGIN_CONFIG = process.env.XINHU_BRIDGE_CONFIG || ''
const BRIDGE_DEFAULT_MEMORY = process.env.XINHU_BRIDGE_MEMORY_DB || ''
const BACKUP_PREFIX = `hub-before-${VERSION}-`
const BACKUP_KEEP = 5
const MAX_FILES = Math.max(1000, Number(process.env.XINHU_HUB_MAX_FILES) || 260000)
const MAX_DEPTH = 16
const MAX_CONTENT_BYTES = 260 * 1024
const MAX_IMPORT_FILE = 2 * 1024 * 1024
const MAX_SOURCES = 200
const MEMORY_IMPORT_MAX_TOTAL = 5000
const LEGACY_IMPORT_MAX = 2000
const OPS_KEEP = 500
const BODY_LIMIT = 2 * 1024 * 1024
const BODY_TIMEOUT_MS = Math.max(1000, Number(process.env.XINHU_HUB_BODY_TIMEOUT_MS) || 20000)
const INDEX_TIME_BUDGET_MS = Math.max(5000, Number(process.env.XINHU_HUB_INDEX_BUDGET_MS) || 30 * 60 * 1000)
const PREVIEW_BYTES = 320 * 1024
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '.cache', '.npm', '.pnpm-store',
  '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '.nuxt', '.turbo',
  'uvcache', '.uvcache', 'site-packages', '.gradle', '.m2', '.cargo', '.rustup',
  '$recycle.bin', 'system volume information', 'appdata', 'windows', 'program files',
  'program files (x86)', 'programdata',
])
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg',
  'conf', 'log', 'csv', 'tsv', 'sql', 'py', 'rb', 'php', 'java', 'go', 'rs', 'c',
  'h', 'cpp', 'hpp', 'cs', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'env', 'gitignore',
  'dockerfile', 'makefile', 'vue', 'svelte', 'lua', 'r', 'm', 'swift', 'kt', 'kts',
])
const TYPE_EXTS = {
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'markdown', 'csv', 'tsv', 'rtf', 'odt', 'ods'],
  code: ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'sql', 'py', 'rb', 'php', 'java', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bash', 'ps1', 'bat', 'cmd', 'vue', 'svelte', 'lua', 'r', 'swift', 'kt', 'kts'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'heic', 'tif', 'tiff', 'ico'],
  media: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'deb', 'exe', 'msi', 'apk', 'dmg', 'iso'],
}
const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
  wav: 'audio/wav', flac: 'audio/flac', m4a: 'audio/mp4', ogg: 'audio/ogg',
}
const WORKSPACE_MARKERS = ['AGENTS.md', 'README.md', 'README', '.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'Makefile', 'CMakeLists.txt', 'requirements.txt', 'index.html', 'src', 'app']
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
// Only loopback names may reach this server (defends against DNS rebinding).
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
// Active content that must never be rendered inline from /api/raw (no same-origin script execution).
const RAW_ATTACHMENT_EXTS = new Set(['html', 'htm', 'xhtml', 'svg', 'xml', 'pdf', 'js', 'mjs', 'cjs', 'json'])

fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(BACKUP_DIR, { recursive: true })
fs.mkdirSync(DB_BACKUP_DIR, { recursive: true })

// ── Small helpers ─────────────────────────────────────────────────────────
function extOf(name) {
  const base = String(name).toLowerCase()
  if (base === 'dockerfile') return 'dockerfile'
  if (base === 'makefile') return 'makefile'
  const i = base.lastIndexOf('.')
  return i >= 0 ? base.slice(i + 1) : ''
}
function kindOf(ext) {
  if (TYPE_EXTS.document.includes(ext)) return 'document'
  if (TYPE_EXTS.code.includes(ext)) return 'code'
  if (TYPE_EXTS.image.includes(ext)) return 'image'
  if (TYPE_EXTS.media.includes(ext)) return 'media'
  if (TYPE_EXTS.archive.includes(ext)) return 'archive'
  return 'other'
}
function fmtError(err) {
  return String(err && err.message ? err.message : err).slice(0, 500)
}
function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function resolvePath(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0')) return null
  try { return path.resolve(trimmed) } catch { return null }
}
function pathInside(target, roots) {
  const resolved = typeof target === 'string' && target ? path.resolve(target) : null
  if (!resolved || !Array.isArray(roots)) return false
  const targetKey = resolved.toLowerCase()
  for (const root of roots) {
    if (typeof root !== 'string' || !root) continue
    let base
    try { base = path.resolve(root) } catch { continue }
    const baseKey = base.toLowerCase()
    const boundary = baseKey.endsWith(path.sep) ? baseKey : baseKey + path.sep
    if (targetKey === baseKey || targetKey.startsWith(boundary)) return true
  }
  return false
}
function isFilesystemRoot(value) {
  const resolved = resolvePath(value)
  if (!resolved) return true
  try { return path.parse(resolved).root.toLowerCase() === resolved.toLowerCase() } catch { return true }
}
function isoShanghai(ms) {
  const value = Number(ms) || 0
  if (!value) return ''
  return new Date(value + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19)
}
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&')
}
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}
function readJsonConfig(file) {
  try {
    if (!fs.existsSync(file)) return { ok: false, missing: true, value: null }
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') // tolerate UTF-8 BOM
    return { ok: true, missing: false, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, missing: false, error: fmtError(error), value: null }
  }
}
const quarantinedConfigs = new Set()
function quarantineConfigFile(file, label) {
  const key = path.resolve(file)
  if (quarantinedConfigs.has(key)) return ''
  quarantinedConfigs.add(key)
  try {
    if (!fs.existsSync(file)) return ''
    const dest = path.join(BACKUP_DIR, `${label}-unreadable-${nowStamp()}.bak`)
    fs.copyFileSync(file, dest) // copy, not move: the original stays where it was
    return dest
  } catch { return '' }
}
function fileNameProblem(name) {
  const value = String(name == null ? '' : name).trim()
  if (!value) return '文件名不能为空'
  if (value.length > 200) return '文件名太长（最多 200 个字符）'
  if (/[\\/:*?"<>|]/.test(value)) return '文件名不能包含 \\ / : * ? " < > | 等字符'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return '文件名不能包含控制字符'
  if (value === '.' || value === '..') return '文件名不合法'
  if (/[. ]$/.test(value)) return '文件名不能以空格或点结尾'
  if (RESERVED_WIN_NAMES.test(value)) return '这是系统保留名，不能用作文件名'
  return ''
}
function createDirsTracked(dir) {
  const created = []
  let current = path.resolve(dir)
  while (true) {
    if (fs.existsSync(current)) break
    created.push(current)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  fs.mkdirSync(dir, { recursive: true })
  return created // deepest first
}
function statOrNull(target) {
  try { return fs.statSync(target) } catch { return null }
}
function readPreviewText(file, stat) {
  try {
    const handle = fs.openSync(file, 'r')
    try {
      const size = Math.min(stat.size, PREVIEW_BYTES + 1)
      const buffer = Buffer.alloc(size)
      const bytesRead = fs.readSync(handle, buffer, 0, size, 0)
      return {
        text: buffer.subarray(0, Math.min(bytesRead, PREVIEW_BYTES)).toString('utf8'),
        truncated: stat.size > PREVIEW_BYTES,
      }
    } finally { fs.closeSync(handle) }
  } catch (error) {
    throw error
  }
}

// Program / data paths of this installation. They are never indexed and are
// never valid move/rename targets, even when a workspace contains the hub root.
const HUB_PROGRAM_DIRS = [
  path.join(ROOT, 'app'),
  path.join(ROOT, 'data'),
  path.join(ROOT, 'tests'),
  path.join(ROOT, 'node_modules'),
]
const HUB_PROGRAM_FILES = new Set(
  ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'README.md', 'LICENSE', '启动数字中枢.cmd', '创建桌面快捷方式.cmd']
    .map((name) => path.join(ROOT, name).toLowerCase()),
)
function isHubRoot(target) {
  if (typeof target !== 'string' || !target) return false
  try { return path.resolve(target).toLowerCase() === ROOT.toLowerCase() } catch { return false }
}
function isHubProgramPath(target) {
  if (typeof target !== 'string' || !target) return true
  let resolved
  try { resolved = path.resolve(target) } catch { return true }
  if (HUB_PROGRAM_FILES.has(resolved.toLowerCase())) return true
  return HUB_PROGRAM_DIRS.some((dir) => pathInside(resolved, [dir]))
}

// ── Legacy detection: read-only, never modify these paths ─────────────────
function detectLegacy() {
  const memoryCandidates = [
    path.join(DATA_DIR, 'persona', 'hela-role-card.md'),
    path.join(DATA_DIR, 'persona', 'hela-role-card.enc'),
    path.join(DATA_DIR, 'persona', 'hela.key.dpapi'),
    path.join(DATA_DIR, 'facts.json'),
    path.join(DATA_DIR, 'facts'),
    path.join(DATA_DIR, 'shared.sqlite'),
    path.join(ROOT, 'persona', 'hela-role-card.md'),
    path.join(ROOT, 'persona', 'hela-role-card.enc'),
    path.join(ROOT, 'persona'),
    path.join(ROOT, 'facts.json'),
    path.join(ROOT, 'facts'),
  ]
  const oldDataCandidates = [
    OLD_DB_PATH,
    `${OLD_DB_PATH}-wal`,
    `${OLD_DB_PATH}-shm`,
    OLD_SOURCES_PATH,
    OLD_ONBOARDING_PATH,
  ]
  function collect(candidates) {
    const found = []
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue
        const st = fs.statSync(candidate)
        if (st.isFile()) { found.push(candidate); continue }
        if (st.isDirectory()) {
          for (const name of fs.readdirSync(candidate).slice(0, 50)) {
            const child = path.join(candidate, name)
            try { if (fs.statSync(child).isFile()) found.push(child) } catch {}
          }
        }
      } catch {}
    }
    return [...new Set(found)].slice(0, 200)
  }
  const importable = collect(memoryCandidates)
  const oldData = collect(oldDataCandidates)
  const found = importable.length > 0 || oldData.length > 0
  return {
    found,
    mode: found ? 'compat-preserved' : 'core',
    preserved: true,
    // Only text-like legacy material is offered for read-only memory import.
    // Old databases are detected but never read as memory and never modified.
    files: importable,
    relativeFiles: importable.map((p) => path.relative(ROOT, p)).slice(0, 50),
    oldData: oldData.map((p) => path.relative(ROOT, p)),
    oldDataPreserved: true,
    note: importable.length > 0
      ? '检测到旧版资料，已保留且只读；本版本不会删除或改写它们。'
      : oldData.length > 0
        ? '检测到旧版数据文件，已原样保留只读；本版本使用独立的 v1.0.4 数据文件，不导入旧数据文件。'
        : '新安装：不含海拉、人设、预设；单线程聊天可选、默认未配置。',
  }
}
const legacyInfo = detectLegacy()

// ── Database (own v1.0.4 file only; unreadable file is preserved) ────────
const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL,
    dir TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    kind TEXT NOT NULL,
    content TEXT
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(name, path, content, tokenize='unicode61');
  CREATE INDEX IF NOT EXISTS idx_files_mtime ON files(mtime DESC);
  CREATE INDEX IF NOT EXISTS idx_files_kind ON files(kind);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS workspaces (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    markers TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    addedAt INTEGER NOT NULL,
    lastScanAt INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual',
    sourcePath TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'note',
    locked INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title, content, tags, source, tokenize='unicode61');
  CREATE TABLE IF NOT EXISTS organize_ops (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    fromPath TEXT NOT NULL,
    toPath TEXT NOT NULL,
    at INTEGER NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS chat_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '蓝色小肥鱼',
    provider TEXT NOT NULL DEFAULT 'deepseek',
    baseUrl TEXT NOT NULL DEFAULT 'https://api.deepseek.com/v1',
    model TEXT NOT NULL DEFAULT 'deepseek-chat',
    keyCipher TEXT NOT NULL DEFAULT '',
    persona TEXT NOT NULL DEFAULT '',
    workspace TEXT NOT NULL DEFAULT '',
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    citations TEXT NOT NULL DEFAULT '[]',
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS papers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    chars INTEGER NOT NULL DEFAULT 0,
    pages INTEGER NOT NULL DEFAULT 0,
    chunks INTEGER NOT NULL DEFAULT 0,
    importedAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS paper_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paperId INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS paper_chunks_fts USING fts5(content, heading, tokenize='unicode61');
  CREATE INDEX IF NOT EXISTS idx_paper_chunks_paper ON paper_chunks(paperId, seq);
  CREATE TABLE IF NOT EXISTS novel_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    root TEXT UNIQUE NOT NULL,
    active INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS novel_chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projectId INTEGER NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    words INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    outline TEXT NOT NULL DEFAULT '',
    importedAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS novel_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chapterId INTEGER NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    heading TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS novel_chunks_fts USING fts5(content, heading, tokenize='unicode61');
  CREATE INDEX IF NOT EXISTS idx_novel_chapters_project ON novel_chapters(projectId, seq);
  CREATE INDEX IF NOT EXISTS idx_novel_chunks_chapter ON novel_chunks(chapterId, seq);
  CREATE TABLE IF NOT EXISTS novel_characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projectId INTEGER NOT NULL,
    name TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS novel_timeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projectId INTEGER NOT NULL,
    sortKey TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    chapter TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS novel_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projectId INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    setupChapter TEXT NOT NULL DEFAULT '',
    payoffChapter TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace TEXT NOT NULL,
    sessionId TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS thread_messages_fts USING fts5(content, role, tokenize='unicode61');
  CREATE INDEX IF NOT EXISTS idx_thread_workspace ON thread_messages(workspace, at);
  CREATE TABLE IF NOT EXISTS memory_touch (
    memoryId INTEGER PRIMARY KEY,
    hits INTEGER NOT NULL DEFAULT 0,
    lastHitAt INTEGER NOT NULL
  );
`
function quarantineUnreadableDatabase() {
  try {
    if (!fs.existsSync(DB_PATH)) return ''
    const dest = path.join(BACKUP_DIR, `hub-v0922-unreadable-${nowStamp()}.sqlite`)
    fs.renameSync(DB_PATH, dest)
    for (const suffix of ['-wal', '-shm']) {
      const side = DB_PATH + suffix
      if (!fs.existsSync(side)) continue
      try { fs.renameSync(side, dest + suffix) } catch {}
    }
    return dest
  } catch { return '' }
}
function openDatabase() {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle = null
    try {
      handle = new DatabaseSync(DB_PATH)
      handle.exec(SCHEMA_SQL)
      return handle
    } catch (error) {
      lastError = error
      try { if (handle) handle.close() } catch {}
      if (attempt === 0) {
        const moved = quarantineUnreadableDatabase()
        if (!moved) break
        console.error('[XINHU Hub] 数据库无法打开，原文件已保留到:', moved)
      }
    }
  }
  throw lastError || new Error('无法初始化数据库')
}
const db = openDatabase()
// Existing v1.0.x databases predate paper citations on chat messages.
try {
  const columns = db.prepare('PRAGMA table_info(chat_messages)').all().map((row) => row.name)
  if (!columns.includes('citations')) db.exec("ALTER TABLE chat_messages ADD COLUMN citations TEXT NOT NULL DEFAULT '[]'")
} catch (error) { console.error('[XINHU Hub] 聊天引用字段迁移失败:', fmtError(error)) }
const q = {
  insertFile: db.prepare(`INSERT INTO files(path,name,ext,dir,size,mtime,kind,content)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET name=excluded.name,ext=excluded.ext,dir=excluded.dir,
      size=excluded.size,mtime=excluded.mtime,kind=excluded.kind,content=excluded.content`),
  fileId: db.prepare('SELECT id FROM files WHERE path = ?'),
  fileRow: db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind,content FROM files WHERE path = ?'),
  fileRowCI: db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind,content FROM files WHERE path = ? COLLATE NOCASE'),
  deleteFileRow: db.prepare('DELETE FROM files WHERE id = ?'),
  allFileRows: db.prepare('SELECT id,path FROM files'),
  updateFileRow: db.prepare('UPDATE files SET path=?,name=?,ext=?,dir=?,size=?,mtime=?,kind=? WHERE id=?'),
  ftsDelete: db.prepare('DELETE FROM files_fts WHERE rowid = ?'),
  ftsInsert: db.prepare('INSERT INTO files_fts(rowid,name,path,content) VALUES(?,?,?,?)'),
  count: db.prepare('SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM files'),
  recent: db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind FROM files ORDER BY mtime DESC LIMIT ?'),
  setMeta: db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  insertWorkspace: db.prepare(`INSERT INTO workspaces(path,name,markers,enabled,addedAt)
    VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET name=excluded.name,markers=excluded.markers,enabled=excluded.enabled`),
  listWorkspaces: db.prepare('SELECT * FROM workspaces ORDER BY enabled DESC, addedAt ASC'),
  deleteWorkspace: db.prepare('DELETE FROM workspaces WHERE path = ?'),
  insertMemory: db.prepare(`INSERT INTO memories(title,content,tags,source,sourcePath,kind,locked,createdAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?)`),
  updateMemory: db.prepare('UPDATE memories SET title=?, content=?, tags=?, updatedAt=? WHERE id=? AND locked=0'),
  deleteMemory: db.prepare('DELETE FROM memories WHERE id=? AND locked=0'),
  memoryById: db.prepare('SELECT * FROM memories WHERE id=?'),
  memoryBySource: db.prepare('SELECT id FROM memories WHERE sourcePath=? AND title=? LIMIT 1'),
  recentMemories: db.prepare('SELECT * FROM memories ORDER BY updatedAt DESC LIMIT ?'),
  countMemories: db.prepare('SELECT count(*) AS n FROM memories'),
  memoryFtsDelete: db.prepare('DELETE FROM memories_fts WHERE rowid=?'),
  memoryFtsInsert: db.prepare('INSERT INTO memories_fts(rowid,title,content,tags,source) VALUES(?,?,?,?,?)'),
  insertOp: db.prepare('INSERT INTO organize_ops(kind,fromPath,toPath,at,undone) VALUES(?,?,?,?,0)'),
  getOp: db.prepare('SELECT * FROM organize_ops WHERE id=?'),
  markOpUndone: db.prepare('UPDATE organize_ops SET undone=1 WHERE id=?'),
  recentOps: db.prepare('SELECT * FROM organize_ops ORDER BY at DESC LIMIT 20'),
}
let inTransaction = false
let lastTransactionCommit = 0
function beginWrite() {
  if (!inTransaction) { db.exec('BEGIN'); inTransaction = true }
}
function commitWrite(force = false) {
  if (!inTransaction) return
  const now = Date.now()
  if (!force && now - lastTransactionCommit <= 1800) return
  db.exec('COMMIT')
  inTransaction = false
  lastTransactionCommit = now
}
function transactional(fn) {
  if (inTransaction) return fn() // join the current batching transaction
  db.exec('BEGIN')
  inTransaction = true
  try {
    const out = fn()
    db.exec('COMMIT')
    inTransaction = false
    lastTransactionCommit = Date.now()
    return out
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    inTransaction = false
    throw error
  }
}
function writeGuarded(fn) {
  if (!inTransaction) return transactional(fn)
  const out = fn()
  try { commitWrite(true) } catch {}
  return out
}

// One backup per start, of the own v1.0.4 database only. Rotation happens
// exclusively inside data/backups/v0922/; files that belong to a previous
// deployment (data/backups/*.sqlite) are never rotated, renamed or deleted.
function pruneOwnBackups() {
  try {
    const files = fs.readdirSync(DB_BACKUP_DIR).filter((name) => name.startsWith(BACKUP_PREFIX) && name.endsWith('.sqlite')).sort()
    for (const name of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
      try { fs.unlinkSync(path.join(DB_BACKUP_DIR, name)) } catch {}
    }
  } catch {}
}
function backupDbOnce() {
  if (process.env.XINHU_HUB_SKIP_BACKUP === '1') return
  try {
    const counters = db.prepare('SELECT (SELECT count(*) FROM files) AS files, (SELECT count(*) FROM memories) AS memories').get()
    if (!counters || (!counters.files && !counters.memories)) return // empty database: nothing worth backing up
    const dest = path.join(DB_BACKUP_DIR, `${BACKUP_PREFIX}${nowStamp()}.sqlite`)
    let ok = false
    try { db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`); ok = true } catch {}
    if (!ok) {
      try { fs.copyFileSync(DB_PATH, dest); ok = true } catch {}
    }
    if (ok) pruneOwnBackups()
  } catch {}
}
backupDbOnce()
try { db.exec(`DELETE FROM organize_ops WHERE id NOT IN (SELECT id FROM organize_ops ORDER BY at DESC LIMIT ${OPS_KEEP})`) } catch {}

// ── Sources / workspaces / onboarding ─────────────────────────────────────
function defaultSources() {
  const configured = String(process.env.XINHU_HUB_ROOTS || '').trim()
  const candidates = []
  if (configured) {
    // An explicit override is the complete default list (used by deployment and tests).
    candidates.push(...configured.split(';'))
  } else {
    const home = os.homedir()
    candidates.push(path.join(home, 'Desktop'), path.join(home, 'Documents'), path.join(home, 'Downloads'))
  }
  const out = []
  for (const candidate of candidates) {
    const resolved = resolvePath(candidate)
    if (!resolved) continue
    const stat = statOrNull(resolved)
    if (!stat || !stat.isDirectory()) continue
    if (out.some((x) => x.toLowerCase() === resolved.toLowerCase())) continue
    out.push(resolved)
  }
  return out
}
function cleanRoots(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const item of list) {
    const resolved = resolvePath(item)
    if (!resolved) continue
    if (out.some((x) => x.toLowerCase() === resolved.toLowerCase())) continue
    out.push(resolved)
    if (out.length >= MAX_SOURCES) break
  }
  return out
}
function loadSources() {
  const own = readJsonConfig(SOURCES_PATH)
  if (own.ok) {
    if (Array.isArray(own.value)) return cleanRoots(own.value) // explicit empty list is respected
    const backup = quarantineConfigFile(SOURCES_PATH, 'sources-v0922')
    console.error('[XINHU Hub] sources-v0922.json 内容不是数组，已复制保留到:', backup || '(复制失败)')
  } else if (!own.missing) {
    const backup = quarantineConfigFile(SOURCES_PATH, 'sources-v0922')
    console.error('[XINHU Hub] sources-v0922.json 读取失败，已复制保留到:', backup || '(复制失败)')
  }
  // One-way migration: read the previous version's list, never rewrite that file.
  try {
    const old = readJsonConfig(OLD_SOURCES_PATH)
    if (old.ok && Array.isArray(old.value) && old.value.length) {
      const roots = cleanRoots(old.value)
      if (roots.length) {
        try { saveSources(roots) } catch (error) { console.error('[XINHU Hub] 迁移 sources 失败:', fmtError(error)) }
        return roots
      }
    }
  } catch {}
  // Fresh installation: start with no roots at all and let the user pick
  // workspaces in onboarding. Default roots are only applied when the user
  // explicitly skips onboarding (see /api/onboarding).
  return []
}
function saveSources(roots) {
  const clean = cleanRoots(roots)
  writeJsonAtomic(SOURCES_PATH, clean)
  return clean
}
let sources = loadSources()

// ── Bridge config: reuse the old dsh-arc-bridge config read-only when present.
function defaultBridgeConfig() {
  const workspaceRoot = sources[0] || os.homedir()
  return {
    workspaceRoot,
    recentDays: 10,
    maxWorkspaces: 10,
    memoryDbPath: process.env.XINHU_BRIDGE_MEMORY_DB || BRIDGE_DEFAULT_MEMORY,
    workspaceNotes: {},
    workspaceAliases: {},
    excludeWorkspaces: ['.tmp-bridge'],
  }
}
function loadBridgeConfig() {
  const defaults = defaultBridgeConfig()
  const candidates = [
    process.env.XINHU_BRIDGE_CONFIG || '',
    BRIDGE_PLUGIN_CONFIG,
    BRIDGE_CONFIG_PATH,
  ].filter(Boolean)
  let cfg = { ...defaults }
  let source = 'built-in'
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, ''))
      if (!parsed || typeof parsed !== 'object') continue
      cfg = {
        ...defaults,
        ...parsed,
        recentDays: Math.max(1, Math.min(365, Number(parsed.recentDays) || defaults.recentDays)),
        maxWorkspaces: Math.max(1, Math.min(30, Number(parsed.maxWorkspaces) || defaults.maxWorkspaces)),
        workspaceRoot: String(parsed.workspaceRoot || defaults.workspaceRoot),
        memoryDbPath: String(parsed.memoryDbPath || defaults.memoryDbPath),
        workspaceNotes: parsed.workspaceNotes && typeof parsed.workspaceNotes === 'object' ? parsed.workspaceNotes : {},
        workspaceAliases: parsed.workspaceAliases && typeof parsed.workspaceAliases === 'object' ? parsed.workspaceAliases : {},
        excludeWorkspaces: Array.isArray(parsed.excludeWorkspaces) ? parsed.excludeWorkspaces.map(String) : defaults.excludeWorkspaces,
      }
      source = candidate
      break
    } catch {}
  }
  if (source === 'built-in') {
    try { writeJsonAtomic(BRIDGE_CONFIG_PATH, { ...cfg, localTemplate: true }) } catch {}
  }
  return { ...cfg, source }
}
let bridgeConfig = loadBridgeConfig()

function workspaceMarkers(dir) {
  const found = []
  for (const marker of WORKSPACE_MARKERS) {
    try { if (fs.existsSync(path.join(dir, marker))) found.push(marker) } catch {}
  }
  return found
}
function syncWorkspaceRows() {
  const now = Date.now()
  for (const root of sources) {
    try { q.insertWorkspace.run(root, path.basename(root) || root, JSON.stringify(workspaceMarkers(root)), 1, now) } catch {}
  }
  try {
    for (const row of q.listWorkspaces.all()) {
      if (!sources.some((root) => root.toLowerCase() === String(row.path).toLowerCase())) q.deleteWorkspace.run(row.path)
    }
  } catch {}
}
syncWorkspaceRows()
function workspaceList() {
  return q.listWorkspaces.all().map((row) => {
    let count = { n: 0, bytes: 0 }
    try {
      count = db.prepare("SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM files WHERE path LIKE ? ESCAPE '\\'").get(escapeLike(row.path) + '%') || count
    } catch {}
    return {
      id: row.id, path: row.path, name: row.name, enabled: !!row.enabled,
      markers: (() => { try { return JSON.parse(row.markers || '[]') } catch { return [] } })(),
      count: count.n, bytes: count.bytes, addedAt: row.addedAt,
    }
  })
}
function detectWorkspaceCandidates() {
  // On a fresh install sources are intentionally empty: suggest the default
  // locations as candidates, but never index them until the user picks one.
  const fallbackDefaults = sources.length ? [] : defaultSources()
  const bases = [...new Set([...sources, ...fallbackDefaults].filter((p) => fs.existsSync(p)))].slice(0, 4)
  const seen = new Set(sources.map((p) => p.toLowerCase()))
  const out = []
  for (const base of bases) {
    let entries = []
    try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
    for (const entry of entries.slice(0, 80)) {
      if (!entry.isDirectory()) continue
      const full = path.join(base, entry.name)
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
      if (isHubRoot(full) || isHubProgramPath(full)) continue
      if (seen.has(full.toLowerCase())) continue
      const markers = workspaceMarkers(full)
      if (!markers.length) continue
      seen.add(full.toLowerCase())
      out.push({ path: full, name: entry.name, markers })
    }
  }
  for (const root of sources) {
    if (!out.some((x) => x.path.toLowerCase() === root.toLowerCase())) out.unshift({ path: root, name: path.basename(root) || root, markers: workspaceMarkers(root) })
  }
  out.sort((a, b) => b.markers.length - a.markers.length || a.name.localeCompare(b.name, 'zh-CN'))
  return out.slice(0, 30)
}
function onboardingState() {
  const read = readJsonConfig(ONBOARDING_PATH)
  if (read.ok && isPlainObject(read.value)) {
    return {
      done: read.value.done === true,
      createdAt: Number(read.value.createdAt) || 0,
      version: typeof read.value.version === 'string' ? read.value.version : VERSION,
    }
  }
  if (!read.missing) {
    const backup = quarantineConfigFile(ONBOARDING_PATH, 'onboarding-v0922')
    console.error('[XINHU Hub] onboarding-v0922.json 无法读取，已复制保留到:', backup || '(复制失败)')
  }
  return { done: false, createdAt: 0, version: VERSION }
}
function saveOnboarding(value) {
  const current = onboardingState()
  const next = {
    done: value && typeof value.done === 'boolean' ? value.done : current.done,
    createdAt: current.createdAt || Date.now(),
    version: VERSION,
  }
  writeJsonAtomic(ONBOARDING_PATH, next)
  return next
}
function validateWorkspacePath(raw) {
  const resolved = resolvePath(raw)
  if (!resolved) return { error: '目录路径不合法' }
  if (isFilesystemRoot(resolved)) return { error: '不能把整个磁盘根目录加入工作区' }
  if (isHubRoot(resolved) || isHubProgramPath(resolved)) return { error: '不能把中枢自己的程序目录加入工作区' }
  const stat = statOrNull(resolved)
  if (!stat) return { error: '目录不存在' }
  if (!stat.isDirectory()) return { error: '不是目录' }
  return { path: resolved }
}
function addSourceRoot(raw) {
  const checked = validateWorkspacePath(raw)
  if (checked.error) return { error: checked.error }
  const dir = checked.path
  if (sources.length >= MAX_SOURCES) return { error: '工作区数量已达上限' }
  if (sources.some((root) => root.toLowerCase() === dir.toLowerCase())) {
    try { syncWorkspaceRows() } catch {}
    return { ok: true, roots: sources, added: false }
  }
  let saved
  try { saved = saveSources([...sources, dir]) } catch (error) { return { error: '保存工作区失败：' + fmtError(error) } }
  sources = saved
  try { syncWorkspaceRows() } catch (error) { console.error('[XINHU Hub] 工作区记录同步失败:', fmtError(error)) }
  return { ok: true, roots: sources, added: true }
}
function dropIndexForRoot(root) {
  let removed = 0
  try {
    const rows = db.prepare("SELECT id,path FROM files WHERE path LIKE ? ESCAPE '\\'").all(escapeLike(root) + '%')
    for (const row of rows) {
      if (!pathInside(row.path, [root])) continue
      if (pathInside(row.path, sources)) continue // still covered by another workspace
      try {
        transactional(() => { q.ftsDelete.run(row.id); q.deleteFileRow.run(row.id) })
        removed++
      } catch {}
    }
  } catch {}
  return removed
}
function removeSourceRoot(raw) {
  const dir = resolvePath(raw)
  if (!dir) return { error: '要移除的目录路径不合法' }
  if (!sources.some((root) => root.toLowerCase() === dir.toLowerCase())) return { error: '这个目录不在工作区列表里' }
  let saved
  try { saved = saveSources(sources.filter((root) => root.toLowerCase() !== dir.toLowerCase())) } catch (error) { return { error: '保存工作区失败：' + fmtError(error) } }
  sources = saved
  try { q.deleteWorkspace.run(dir) } catch {}
  const removedFiles = dropIndexForRoot(dir)
  return { ok: true, roots: sources, removedFiles }
}

// ── File index ─────────────────────────────────────────────────────────────
const indexState = {
  running: false, full: false, phase: 'idle', scanned: 0, added: 0, updated: 0, skipped: 0,
  current: '', startedAt: 0, finishedAt: 0, durationMs: 0, error: '',
  truncated: false, timedOut: false, rootErrors: [], pruned: 0, ftsRebuilt: false,
}
function insideRoot(file) {
  return pathInside(file, sources)
}
function insidePath(file, roots) {
  return pathInside(file, roots)
}
function fileVisible(file) {
  return !SKIP_DIRS.has(path.basename(file).toLowerCase())
}
async function walkRoot(root, onFile, options = {}) {
  const deadline = Number(options.deadline) || 0
  const stack = [{ dir: root, depth: 0 }]
  let readErrors = 0
  while (stack.length && indexState.scanned < MAX_FILES) {
    if (deadline && Date.now() > deadline) { indexState.timedOut = true; return readErrors }
    const { dir, depth } = stack.pop()
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { readErrors++; continue }
    for (const entry of entries) {
      if (indexState.scanned >= MAX_FILES) { indexState.truncated = true; return readErrors }
      if (deadline && Date.now() > deadline) { indexState.timedOut = true; return readErrors }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH || SKIP_DIRS.has(entry.name.toLowerCase())) continue
        if (isHubRoot(full) || isHubProgramPath(full)) continue // never index the hub's own program/data directory
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (entry.isFile()) await onFile(full)
    }
    if (Date.now() - lastTransactionCommit > 1800) commitWrite(true)
  }
  if (indexState.scanned >= MAX_FILES) indexState.truncated = true
  return readErrors
}
function applyFile(fullPath, stat, existing) {
  const name = path.basename(fullPath), ext = extOf(name), kind = kindOf(ext), dir = path.dirname(fullPath)
  const mtime = Math.floor(stat.mtimeMs), size = stat.size
  if (existing && existing.size === size && existing.mtime === mtime) { indexState.skipped++; indexState.scanned++; return existing.id }
  let content = ''
  if (size <= MAX_CONTENT_BYTES && TEXT_EXTS.has(ext)) {
    try { content = fs.readFileSync(fullPath, 'utf8').slice(0, MAX_CONTENT_BYTES) } catch {}
  }
  beginWrite()
  q.insertFile.run(fullPath, name, ext, dir, size, mtime, kind, content || null)
  const row = q.fileId.get(fullPath)
  if (row && row.id) { q.ftsDelete.run(row.id); q.ftsInsert.run(row.id, name, fullPath, content || '') }
  indexState.scanned++
  if (existing) indexState.updated++; else indexState.added++
  if (indexState.scanned % 240 === 0) commitWrite(true)
  return row && row.id
}
function pruneMissingFiles(seenLower) {
  if (!seenLower || !seenLower.size) return 0
  const doomed = q.allFileRows.all().filter((row) => insideRoot(row.path) && !seenLower.has(String(row.path).toLowerCase()))
  if (!doomed.length) return 0
  let removed = 0
  for (let i = 0; i < doomed.length; i += 200) {
    const chunk = doomed.slice(i, i + 200)
    transactional(() => {
      for (const row of chunk) {
        q.ftsDelete.run(row.id)
        q.deleteFileRow.run(row.id)
        removed++
      }
    })
  }
  return removed
}
function rebuildFtsIndex() {
  transactional(() => {
    db.exec('DELETE FROM files_fts')
    db.exec("INSERT INTO files_fts(rowid,name,path,content) SELECT id,name,path,coalesce(content,'') FROM files")
  })
}
async function runIndex({ full = false } = {}) {
  if (indexState.running) return { ok: false, error: '正在索引中' }
  Object.assign(indexState, {
    running: true, full, phase: 'scanning', scanned: 0, added: 0, updated: 0, skipped: 0,
    current: '', startedAt: Date.now(), finishedAt: 0, durationMs: 0, error: '',
    truncated: false, timedOut: false, rootErrors: [], pruned: 0, ftsRebuilt: false,
  })
  const deadline = indexState.startedAt + INDEX_TIME_BUDGET_MS
  const seen = full ? new Set() : null
  const scannedRoots = []
  try {
    const existing = new Map()
    for (const row of db.prepare('SELECT id,path,size,mtime FROM files').all()) {
      existing.set(String(row.path).toLowerCase(), { id: row.id, size: row.size, mtime: row.mtime })
    }
    for (const root of sources) {
      let rootStat = null
      try { rootStat = await fsp.stat(root) } catch (error) { indexState.rootErrors.push({ root, error: fmtError(error) }); continue }
      if (!rootStat.isDirectory()) { indexState.rootErrors.push({ root, error: '不是目录，已跳过' }); continue }
      if (isHubRoot(root) || isHubProgramPath(root)) { indexState.rootErrors.push({ root, error: '中枢自己的目录，已跳过' }); continue }
      const readErrors = await walkRoot(root, async (fullPath) => {
        if (seen) seen.add(fullPath.toLowerCase())
        let stat
        try { stat = await fsp.stat(fullPath) } catch { return }
        if (!stat.isFile() || !fileVisible(fullPath)) return
        indexState.current = fullPath
        applyFile(fullPath, stat, existing.get(fullPath.toLowerCase()))
        if (indexState.scanned % 40 === 0) await new Promise((resolve) => setImmediate(resolve))
      }, { deadline })
      scannedRoots.push({ root, readErrors })
      if (indexState.timedOut || indexState.truncated) break
    }
    commitWrite(true)
    if (full && !indexState.timedOut && !indexState.truncated) {
      const partialRoots = scannedRoots.filter((item) => item.readErrors > 0).map((item) => item.root)
      if (!partialRoots.length) {
        try { indexState.pruned = pruneMissingFiles(seen) } catch (error) { indexState.error = '清理失效索引失败：' + fmtError(error) }
      } else {
        indexState.error = '部分目录读取失败，本次不清理旧索引：' + partialRoots.slice(0, 3).join('；')
      }
      // Rebuild the full-text table from the files table so it can never drift.
      try { rebuildFtsIndex(); indexState.ftsRebuilt = true } catch (error) {
        indexState.error = (indexState.error ? indexState.error + '；' : '') + '重建全文索引失败：' + fmtError(error)
      }
    }
    indexState.phase = indexState.timedOut || indexState.truncated ? 'partial' : 'done'
    indexState.finishedAt = Date.now()
    indexState.durationMs = indexState.finishedAt - indexState.startedAt
    try {
      q.setMeta.run('lastIndexedAt', String(indexState.finishedAt))
      q.setMeta.run('lastIndexDurationMs', String(indexState.durationMs))
      q.setMeta.run('lastIndexResult', JSON.stringify({
        full, scanned: indexState.scanned, added: indexState.added, updated: indexState.updated,
        skipped: indexState.skipped, pruned: indexState.pruned,
        truncated: indexState.truncated, timedOut: indexState.timedOut,
        rootErrors: indexState.rootErrors.slice(0, 10),
      }))
    } catch {}
  } catch (error) {
    try { commitWrite(true) } catch {}
    inTransaction = false
    indexState.error = fmtError(error)
    indexState.phase = 'error'
    indexState.finishedAt = Date.now()
    indexState.durationMs = indexState.finishedAt - indexState.startedAt
  } finally {
    indexState.running = false
    indexState.current = ''
    try { commitWrite(true) } catch {}
  }
  return { ok: true }
}

// ── Memory ────────────────────────────────────────────────────────────────
function memoryOut(row) {
  return { id: row.id, title: row.title, content: row.content, tags: row.tags, source: row.source, sourcePath: row.sourcePath, kind: row.kind, locked: !!row.locked, createdAt: row.createdAt, updatedAt: row.updatedAt }
}
function memoryTitleFor(title) {
  return String(title == null ? '' : title).trim().slice(0, 180) || '未命名记忆'
}
function memoryExists(sourcePath, title) {
  if (!sourcePath) return false
  try { return !!q.memoryBySource.get(String(sourcePath), memoryTitleFor(title)) } catch { return false }
}
function addMemory({ title, content, tags = '', source = 'manual', sourcePath = '', kind = 'note', locked = 0 }) {
  const rawTitle = String(title == null ? '' : title).trim().slice(0, 180)
  const cleanContent = String(content == null ? '' : content).trim().slice(0, 100000)
  // An empty memory is not a memory: require at least a title or some content.
  if (!rawTitle && !cleanContent) return null
  const cleanTitle = rawTitle || '未命名记忆'
  const sourceText = String(sourcePath || '')
  if (sourceText) {
    const dup = q.memoryBySource.get(sourceText, cleanTitle)
    if (dup) return dup.id
  }
  return transactional(() => {
    const info = q.insertMemory.run(cleanTitle, cleanContent, String(tags || ''), String(source || 'manual'), sourceText, String(kind || 'note'), locked ? 1 : 0, Date.now(), Date.now())
    const id = Number(info.lastInsertRowid)
    q.memoryFtsInsert.run(id, cleanTitle, cleanContent, String(tags || ''), String(source || 'manual'))
    return id
  })
}
function updateMemory(id, { title, content, tags }) {
  const row = q.memoryById.get(Number(id))
  if (!row || row.locked) return { error: '记忆不存在或为只读' }
  const nextTitle = String(title == null ? row.title : title).trim().slice(0, 180) || row.title
  const nextContent = String(content == null ? row.content : content).trim().slice(0, 100000)
  const nextTags = String(tags == null ? row.tags : tags)
  transactional(() => {
    q.updateMemory.run(nextTitle, nextContent, nextTags, Date.now(), row.id)
    q.memoryFtsDelete.run(row.id)
    q.memoryFtsInsert.run(row.id, nextTitle, nextContent, nextTags, row.source)
  })
  return { ok: true, memory: memoryOut(q.memoryById.get(row.id)) }
}
function deleteMemory(id) {
  const row = q.memoryById.get(Number(id))
  if (!row || row.locked) return { error: '记忆不存在或为只读' }
  transactional(() => {
    q.memoryFtsDelete.run(row.id)
    q.deleteMemory.run(row.id)
  })
  return { ok: true }
}
function searchMemories(text = '', limit = 80) {
  const qtext = String(text || '').trim()
  const max = Math.max(1, Math.min(120, Number(limit) || 80))
  if (!qtext) return q.recentMemories.all(max).map(memoryOut)
  let rows = []
  try {
    const terms = qtext.split(/\s+/).filter(Boolean).slice(0, 6).map((term) => term.replace(/["']/g, ''))
    const match = terms.map((term) => `"${term}"*`).join(' AND ')
    if (match) {
      rows = db.prepare('SELECT m.* FROM memories_fts JOIN memories m ON m.id=memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?').all(match, max)
    }
  } catch {}
  if (!rows.length) {
    const like = `%${qtext.replace(/[\\%_]/g, '\\$&')}%`
    rows = db.prepare("SELECT * FROM memories WHERE title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' ORDER BY updatedAt DESC LIMIT ?").all(like, like, like, max)
  }
  return rows.map(memoryOut)
}
// ── 弧梦互通桥 integration: recent workspaces, route, shared memory ───────
function bridgeWorkspaceRootExists() {
  try { return !!statOrNull(bridgeConfig.workspaceRoot)?.isDirectory() } catch { return false }
}
function bridgeWorkspaceAllowed(file) {
  const target = path.resolve(String(file || ''))
  const roots = [bridgeConfig.workspaceRoot, ...sources].filter(Boolean)
  return roots.some((root) => {
    const base = path.resolve(root)
    return target.toLowerCase() === base.toLowerCase() || target.toLowerCase().startsWith(base.toLowerCase() + path.sep)
  })
}
function bridgeNoteFor(name, dir) {
  const fromCfg = bridgeConfig.workspaceNotes && bridgeConfig.workspaceNotes[name]
  if (fromCfg) return String(fromCfg).slice(0, 240)
  for (const file of ['README.md', 'README', 'AGENTS.md', 'HANDOFF.md']) {
    const p = path.join(dir, file)
    try {
      if (!fs.existsSync(p)) continue
      const text = fs.readFileSync(p, 'utf8').slice(0, 8000)
      const line = text.split(/\r?\n/).map((x) => x.replace(/^#+\s*/, '').trim()).find((x) => x.length >= 4)
      if (line) return line.slice(0, 240)
    } catch {}
  }
  return ''
}
function bridgeWorkspaceList({ recentOnly = true, max = 0 } = {}) {
  if (!bridgeWorkspaceRootExists()) return []
  let entries = []
  try { entries = fs.readdirSync(bridgeConfig.workspaceRoot, { withFileTypes: true }) } catch { return [] }
  const exclude = new Set((bridgeConfig.excludeWorkspaces || []).map((x) => String(x).toLowerCase()))
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (name.startsWith('.') || SKIP_DIRS.has(name.toLowerCase()) || exclude.has(name.toLowerCase())) continue
    const dir = path.join(bridgeConfig.workspaceRoot, name)
    let latest = 0, count = 0, bytes = 0
    try {
      const row = db.prepare("SELECT max(mtime) AS m, count(*) AS n, coalesce(sum(size),0) AS b FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\'").get(dir, escapeLike(dir) + '\\%')
      if (row) { latest = Number(row.m) || 0; count = Number(row.n) || 0; bytes = Number(row.b) || 0 }
    } catch {}
    if (!latest) { try { latest = Math.floor(fs.statSync(dir).mtimeMs) } catch {} }
    const ageDays = latest ? (Date.now() - latest) / 86400000 : 9999
    const selected = sources.some((root) => path.resolve(root).toLowerCase() === dir.toLowerCase())
    if (recentOnly && !selected && ageDays > bridgeConfig.recentDays) continue
    let samples = []
    try {
      samples = db.prepare("SELECT path,name,size,mtime,kind FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT 3").all(escapeLike(dir) + '\\%').map(rowOutFile)
    } catch {}
    out.push({
      name, path: dir, selected, note: bridgeNoteFor(name, dir),
      aliases: (bridgeConfig.workspaceAliases && bridgeConfig.workspaceAliases[name]) || [],
      markers: workspaceMarkers(dir), latest, ageDays: Math.round(ageDays * 10) / 10,
      count, bytes, samples,
    })
  }
  out.sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name, 'zh-CN'))
  const limit = max || (recentOnly ? bridgeConfig.maxWorkspaces : 50)
  return out.slice(0, limit)
}
function bridgeRoute(instruction) {
  const text = String(instruction || '').trim()
  if (!text) return { ok: false, error: '请先输入一句要做的事' }
  const lower = text.toLowerCase()
  const all = bridgeWorkspaceList({ recentOnly: false, max: 50 })
  const pathHits = text.match(/[A-Za-z]:\\[^\s"'<>|]+/g) || []
  const terms = [...new Set((text.match(/[A-Za-z0-9_\-\u4e00-\u9fa5]{2,}/g) || []).map((x) => x.toLowerCase()))].slice(0, 12)
  const candidates = []
  for (const ws of all) {
    let score = 0
    const reasons = []
    const nameLower = ws.name.toLowerCase()
    if (lower.includes(nameLower)) { score += 140; reasons.push('工作区名称命中') }
    for (const alias of ws.aliases || []) {
      const a = String(alias).toLowerCase()
      if (a.length >= 2 && lower.includes(a)) { score += 90; reasons.push('别名：' + alias); break }
    }
    if (ws.note) {
      for (const term of terms) if (ws.note.toLowerCase().includes(term)) { score += 14; reasons.push('用途匹配'); break }
    }
    for (const hit of pathHits) {
      if (path.resolve(hit).toLowerCase().startsWith(ws.path.toLowerCase())) { score += 220; reasons.push('路径命中'); break }
    }
    const sampleHits = []
    for (const term of terms.slice(0, 8)) {
      try {
        const rows = db.prepare("SELECT path,name,size,mtime,kind FROM files WHERE (path LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\') AND path LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT 2").all('%' + escapeLike(term) + '%', '%' + escapeLike(term) + '%', escapeLike(ws.path) + '\\%').map(rowOutFile)
        for (const row of rows) if (!sampleHits.some((x) => x.path === row.path)) sampleHits.push(row)
      } catch {}
    }
    if (sampleHits.length) { score += Math.min(60, sampleHits.length * 12); reasons.push('文件命中') }
    if (score > 0) candidates.push({ ...ws, score, reasons: [...new Set(reasons)], sampleHits: sampleHits.slice(0, 5) })
  }
  candidates.sort((a, b) => b.score - a.score || b.latest - a.latest)
  return { ok: true, instruction: text, best: candidates[0] || null, candidates: candidates.slice(0, 4) }
}
function withBridgeMemory(fn) {
  const file = bridgeConfig.memoryDbPath
  if (!file || !fs.existsSync(file)) throw new Error('共用记忆库不存在：' + (file || '(未配置)'))
  const mdb = new DatabaseSync(file, { readOnly: true })
  try { mdb.exec('PRAGMA busy_timeout=2500'); return fn(mdb) } finally { try { mdb.close() } catch {} }
}
function bridgeMemoryStatus() {
  try {
    return withBridgeMemory((mdb) => {
      const total = Number(mdb.prepare('SELECT COUNT(*) c FROM memory_entries').get().c) || 0
      const byKind = mdb.prepare('SELECT kind, COUNT(*) c FROM memory_entries GROUP BY kind ORDER BY c DESC LIMIT 8').all().map((r) => ({ kind: r.kind, count: Number(r.c) }))
      const latest = Number(mdb.prepare('SELECT MAX(updated_at) m FROM memory_entries').get().m) || 0
      return { ok: true, path: bridgeConfig.memoryDbPath, entries: total, byKind, latest }
    })
  } catch (error) {
    return { ok: false, path: bridgeConfig.memoryDbPath, entries: 0, byKind: [], latest: 0, error: fmtError(error) }
  }
}
function bridgeMapMemory(row) {
  return {
    id: Number(row.id), kind: row.kind || '', origin: row.origin || '', status: row.status || '',
    title: row.title || '', url: row.url || '',
    content: String(row.content || '').slice(0, 1500),
    createdAt: Number(row.created_at) || 0, updatedAt: Number(row.updated_at) || 0,
    createdISO: isoShanghai(Number(row.created_at) || 0), updatedISO: isoShanghai(Number(row.updated_at) || 0),
  }
}
function bridgeTouch(ids = []) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((id) => Number(id)).filter((id) => id > 0).slice(0, 500)
  if (!list.length) return { error: '没有记忆 id' }
  const now = Date.now()
  try {
    const stmt = db.prepare('INSERT INTO memory_touch(memoryId,hits,lastHitAt) VALUES (?,1,?) ON CONFLICT(memoryId) DO UPDATE SET hits=hits+1,lastHitAt=excluded.lastHitAt')
    for (const id of list) stmt.run(id, now)
    return { ok: true, touched: list.length }
  } catch (error) { return { error: fmtError(error) } }
}
function bridgeTouchMap(ids = []) {
  const list = (Array.isArray(ids) ? ids : []).map((id) => Number(id)).filter((id) => id > 0).slice(0, 500)
  const out = {}
  if (!list.length) return out
  try {
    const rows = db.prepare(`SELECT memoryId,hits,lastHitAt FROM memory_touch WHERE memoryId IN (${list.map(() => '?').join(',')})`).all(...list)
    rows.forEach((row) => { out[row.memoryId] = { hits: Number(row.hits) || 0, lastHitAt: Number(row.lastHitAt) || 0 } })
  } catch {}
  return out
}
function bridgeRecall({ q = '', date = '', limit = 20, includeQQ = false } = {}) {
  return withBridgeMemory((mdb) => {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 20))
    const originFilter = includeQQ ? '' : " AND COALESCE(origin,'video') NOT IN ('qq','qq-history')"
    let rows
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      const start = Date.parse(date + 'T00:00:00+08:00')
      rows = mdb.prepare('SELECT * FROM memory_entries WHERE created_at >= ? AND created_at < ?' + originFilter + ' ORDER BY updated_at DESC, id DESC LIMIT ?').all(start, start + 86400000, lim)
    } else if (q) {
      const like = '%' + String(q).replace(/[%_]/g, '') + '%'
      rows = mdb.prepare("SELECT * FROM memory_entries WHERE (content LIKE ? OR COALESCE(title,'') LIKE ? OR kind LIKE ?)" + originFilter + ' ORDER BY updated_at DESC, id DESC LIMIT ?').all(like, like, like, lim)
    } else {
      rows = mdb.prepare('SELECT * FROM memory_entries WHERE 1=1' + originFilter + ' ORDER BY updated_at DESC, id DESC LIMIT ?').all(lim)
    }
    return rows.map(bridgeMapMemory)
  })
}
function bridgeImportMemory(ids) {
  const wanted = (Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((x) => x > 0).slice(0, 100)
  if (!wanted.length) throw new Error('没有选择记忆')
  return withBridgeMemory((mdb) => {
    const rows = mdb.prepare(`SELECT * FROM memory_entries WHERE id IN (${wanted.map(() => '?').join(',')})`).all(...wanted)
    let added = 0
    for (const raw of rows) {
      const row = bridgeMapMemory(raw)
      const title = row.title || ('互通桥记忆 #' + row.id)
      const sourcePath = bridgeConfig.memoryDbPath + '#' + row.id
      if (memoryExists(sourcePath, title)) continue
      const id = addMemory({ title, content: row.content, tags: [row.kind, row.origin].filter(Boolean).join(','), source: 'bridge-shared', sourcePath, kind: 'import', locked: 1 })
      if (id) added++
    }
    return { ok: true, fetched: rows.length, added }
  })
}
function bridgeReadFile(file) {
  const target = path.resolve(String(file || ''))
  if (!bridgeWorkspaceAllowed(target)) return { error: '路径不在互通范围内' }
  const stat = statOrNull(target)
  if (!stat || !stat.isFile()) return { error: '不是文件' }
  if (stat.size > 512 * 1024) return { error: '文件超过 512KB' }
  try { return { ok: true, path: target, name: path.basename(target), size: stat.size, mtime: stat.mtimeMs, text: fs.readFileSync(target, 'utf8') } } catch (error) { return { error: fmtError(error) } }
}
function scrubBridgeText(input) {
  return String(input == null ? '' : input)
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[凭据已隐去]')
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[凭据已隐去]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[凭据已隐去]')
}
function bridgeRemember({ content, title = '', kind = 'note' }) {
  const text = scrubBridgeText(content).trim().slice(0, 8000)
  if (!text) return { error: '内容不能为空' }
  if (!fs.existsSync(bridgeConfig.memoryDbPath)) return { error: '共用记忆库不存在' }
  const finalKind = (scrubBridgeText(kind || 'note').trim() || 'note').slice(0, 40)
  const finalTitle = scrubBridgeText(title).trim().slice(0, 200)
  const externalKey = 'hub-bridge:' + crypto.createHash('sha256').update(finalKind + '\n' + text).digest('hex').slice(0, 24)
  const mdb = new DatabaseSync(bridgeConfig.memoryDbPath)
  try {
    mdb.exec('PRAGMA busy_timeout=3000')
    const old = mdb.prepare('SELECT id FROM memory_entries WHERE external_key = ?').get(externalKey)
    if (old) return { ok: true, id: Number(old.id), duplicate: true }
    const now = Date.now()
    const info = mdb.prepare('INSERT INTO memory_entries(kind,content,source,sources_json,video_id,url,author,title,metadata_json,created_at,updated_at,origin,status,external_key) VALUES (?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,?,?)')
      .run(finalKind, text, 'hub-bridge', '["hub-bridge"]', finalTitle || null, '{}', now, now, 'video', 'recorded-note', externalKey)
    return { ok: true, id: Number(info.lastInsertRowid), duplicate: false }
  } catch (error) { return { error: fmtError(error) } } finally { try { mdb.close() } catch {} }
}

// ── Single-thread chat ───────────────────────────────────────────────────
function chatSecretKey() {
  try {
    if (fs.existsSync(CHAT_KEY_FILE)) {
      const key = fs.readFileSync(CHAT_KEY_FILE)
      if (key.length === 32) return key
    }
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const key = crypto.randomBytes(32)
    fs.writeFileSync(CHAT_KEY_FILE, key, { mode: 0o600 })
    return key
  } catch (error) { throw new Error('初始化本地聊天密钥失败：' + fmtError(error)) }
}
function encryptChatKey(plain) {
  const text = String(plain || '')
  if (!text) return ''
  try {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', chatSecretKey(), iv)
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return 'v1:' + iv.toString('base64') + ':' + tag.toString('base64') + ':' + encrypted.toString('base64')
  } catch (error) { throw new Error('保存聊天密钥失败：' + fmtError(error)) }
}
function decryptChatKey(cipherText) {
  const value = String(cipherText || '')
  if (!value.startsWith('v1:')) return ''
  try {
    const parts = value.split(':')
    if (parts.length !== 4) return ''
    const decipher = crypto.createDecipheriv('aes-256-gcm', chatSecretKey(), Buffer.from(parts[1], 'base64'))
    decipher.setAuthTag(Buffer.from(parts[2], 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8')
  } catch { return '' }
}
function chatConfigRow() {
  try { return db.prepare('SELECT * FROM chat_config WHERE id = 1').get() || null } catch { return null }
}
function chatPublicConfig() {
  const row = chatConfigRow()
  return {
    configured: !!row && !!row.keyCipher,
    name: (row && row.name) || DEFAULT_CHAT_NAME,
    provider: (row && row.provider) || 'deepseek',
    baseUrl: (row && row.baseUrl) || 'https://api.deepseek.com/v1',
    model: (row && row.model) || 'deepseek-chat',
    persona: (row && row.persona) || DEFAULT_CHAT_PERSONA,
    workspace: (row && row.workspace) || '',
    hasKey: !!row && !!row.keyCipher,
    updatedAt: row ? Number(row.updatedAt) || 0 : 0,
  }
}
function chatConfigForRequest() {
  const row = chatConfigRow()
  if (!row || !row.keyCipher) return null
  const key = decryptChatKey(row.keyCipher)
  if (!key) return null
  return {
    name: row.name || DEFAULT_CHAT_NAME,
    provider: row.provider || 'deepseek',
    baseUrl: row.baseUrl || 'https://api.deepseek.com/v1',
    model: row.model || 'deepseek-chat',
    key,
    persona: row.persona || DEFAULT_CHAT_PERSONA,
    workspace: row.workspace || '',
  }
}
function saveChatConfig(body = {}) {
  const current = chatPublicConfig()
  const name = String(body.name == null ? current.name : body.name).trim().slice(0, 60) || DEFAULT_CHAT_NAME
  const provider = String(body.provider == null ? current.provider : body.provider).trim().slice(0, 40) || 'deepseek'
  let baseUrl = String(body.baseUrl == null ? current.baseUrl : body.baseUrl).trim().slice(0, 500) || 'https://api.deepseek.com/v1'
  if (!/^https?:\/\//i.test(baseUrl)) return { error: 'Base URL 必须以 http:// 或 https:// 开头' }
  baseUrl = baseUrl.replace(/\/+$/, '')
  const model = String(body.model == null ? current.model : body.model).trim().slice(0, 120) || 'deepseek-chat'
  const persona = String(body.persona == null ? current.persona : body.persona).trim().slice(0, 6000) || DEFAULT_CHAT_PERSONA
  const workspace = String(body.workspace == null ? current.workspace : body.workspace).trim().slice(0, 1000)
  let keyCipher = chatConfigRow()?.keyCipher || ''
  if (body.key !== undefined && String(body.key || '').trim()) {
    try { keyCipher = encryptChatKey(String(body.key).trim().slice(0, 500)) } catch (error) { return { error: fmtError(error) } }
  }
  const now = Date.now()
  try {
    if (chatConfigRow()) {
      db.prepare('UPDATE chat_config SET name=?, provider=?, baseUrl=?, model=?, keyCipher=?, persona=?, workspace=?, updatedAt=? WHERE id=1')
        .run(name, provider, baseUrl, model, keyCipher, persona, workspace, now)
    } else {
      db.prepare('INSERT INTO chat_config(id,name,provider,baseUrl,model,keyCipher,persona,workspace,updatedAt) VALUES (1,?,?,?,?,?,?,?,?)')
        .run(name, provider, baseUrl, model, keyCipher, persona, workspace, now)
    }
    return { ok: true, config: chatPublicConfig() }
  } catch (error) { return { error: '保存聊天配置失败：' + fmtError(error) } }
}
function parseCitations(value) {
  try { const parsed = JSON.parse(String(value || '[]')); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
}
function chatMessages(limit = 80) {
  const n = Math.max(1, Math.min(200, Number(limit) || 80))
  try {
    const rows = db.prepare('SELECT id, role, content, citations, at FROM chat_messages ORDER BY id DESC LIMIT ?').all(n)
    return rows.reverse().map((row) => ({ id: row.id, role: row.role, content: row.content, citations: parseCitations(row.citations), at: row.at }))
  } catch { return [] }
}
function chatAppend(role, content, citations = []) {
  const at = Date.now()
  const finalContent = String(content).slice(0, 20000)
  const finalCitations = Array.isArray(citations) ? citations.slice(0, 8) : []
  const info = db.prepare('INSERT INTO chat_messages(role, content, citations, at) VALUES (?,?,?,?)').run(String(role), finalContent, JSON.stringify(finalCitations), at)
  return { id: Number(info.lastInsertRowid), role, content: finalContent, citations: finalCitations, at }
}
function chatClear() {
  try { db.prepare('DELETE FROM chat_messages').run(); return { ok: true } } catch (error) { return { error: fmtError(error) } }
}
function chatSystemPrompt(config, paperHits = [], novel = null) {
  let text = '你正在一个本地数字中枢的「单线程模式」里和老板聊天。你叫“' + config.name + '”。\n' + config.persona +
    '\n要求：保持上面的性格和说话方式；回复自然、具体，不要长篇大论；不装真人、不编造没发生的事，不确定就说不知道；不替老板做决定。'
  if (config.workspace) {
    text += '\n当前绑定工作区：' + config.workspace + '。涉及找文件/查资料时，可以提示老板用文件搜索或互通桥，不要编造路径。'
    try {
      const rows = db.prepare("SELECT name,path FROM files WHERE path LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT 5").all(escapeLike(config.workspace) + '\\%')
      if (rows.length) text += '\n这个工作区最近的文件：' + rows.map((row) => row.name).join('、') + '。'
    } catch {}
  }
  if (novel) {
    text += '\n\n当前小说项目：《' + novel.project.name + '》。请当老板的写作搭档，优先依据下面的小说设定和章节片段回答；引用章节时在句末标 [《章节》]，不要编造没写进正文的设定，也不要把片段当成完整剧情。'
    if (novel.characters.length) {
      text += '\n角色卡：\n' + novel.characters.map((char) => `- ${char.name}${char.aliases ? '（' + char.aliases + '）' : ''}：${char.role || ''} ${char.description || ''}`).join('\n')
    }
    if (novel.threads.length) {
      text += '\n未回收伏笔：\n' + novel.threads.map((thread) => `- ${thread.title}${thread.setupChapter ? '（埋于 ' + thread.setupChapter + '）' : ''}`).join('\n')
    }
    if (novel.hits.length) {
      text += '\n相关章节片段：\n'
      novel.hits.forEach((hit, index) => {
        text += `\n[章节${index + 1}]《${hit.title}》第${hit.chapterSeq || '?'}章 §${hit.seq}${hit.heading ? ' ' + hit.heading : ''}\n${hit.content.slice(0, 2200)}\n`
      })
    }
  }
  if (paperHits.length) {
    text += '\n\n下面是本机论文库检索到的相关片段。回答论文问题时优先依据这些片段；引用时在句末标 [标题 §序号]，不要编造片段没写的结论。\n'
    paperHits.forEach((hit, index) => {
      text += `\n[论文${index + 1}]《${hit.title}》§${hit.seq}${hit.heading ? ' ' + hit.heading : ''}\n${hit.content.slice(0, 1800)}\n`
    })
  }
  return text
}
async function chatModelCall(config, messages, { maxTokens = 700, timeoutMs = 60000 } = {}) {
  const endpoint = config.baseUrl.replace(/\/+$/, '') + '/chat/completions'
  let res
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.key },
      body: JSON.stringify({ model: config.model, messages, max_tokens: maxTokens, temperature: 0.8 }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) { throw new Error('模型连接失败：' + fmtError(error)) }
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  if (!res.ok) throw new Error('模型接口 ' + res.status + '：' + String((data && (data.error?.message || data.error || data.message)) || text).slice(0, 240))
  const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
  if (!reply || typeof reply !== 'string') throw new Error('模型没有返回内容')
  return reply.trim()
}
async function chatSend(message) {
  const text = String(message == null ? '' : message).trim().slice(0, 8000)
  if (!text) return { error: '消息不能为空' }
  const config = chatConfigForRequest()
  if (!config) return { code: 'CHAT_NOT_CONFIGURED', error: '还没有配置模型 API Key，先点右上角「设置」' }
  const user = chatAppend('user', text)
  const history = chatMessages(18).filter((row) => row.id !== user.id).slice(-16)
  const paperHits = paperContext(text, 4)
  const novel = novelContext(text)
  const messages = [{ role: 'system', content: chatSystemPrompt(config, paperHits, novel) }]
  history.forEach((row) => { if (row.role === 'user' || row.role === 'assistant') messages.push({ role: row.role, content: row.content }) })
  messages.push({ role: 'user', content: text })
  try {
    const reply = await chatModelCall(config, messages)
    const paperCitations = paperHits.map((hit) => ({ kind: 'paper', title: hit.title, path: hit.path, seq: hit.seq, heading: hit.heading, snippet: hit.snippet }))
    const novelCitations = novel ? novel.hits.map((hit) => ({ kind: 'novel', title: hit.title, path: hit.path, seq: hit.seq, chapterSeq: hit.chapterSeq, heading: hit.heading, snippet: hit.snippet })) : []
    const citations = paperCitations.concat(novelCitations).slice(0, 8)
    const assistant = chatAppend('assistant', reply, citations)
    return { ok: true, user, assistant, citations, novel: novel ? { project: novel.project.name } : null, config: chatPublicConfig() }
  } catch (error) {
    return { code: 'CHAT_MODEL_ERROR', error: fmtError(error), user }
  }
}

// ── Paper library: extract, chunk, full-text search, chat citations ──────
function normalizePaperText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
function paperHeading(line) {
  const value = String(line || '').trim()
  if (!value || value.length > 90) return ''
  if (/^#{1,4}\s+\S/.test(value)) return value.replace(/^#{1,4}\s+/, '').slice(0, 80)
  if (/^第[一二三四五六七八九十百\d]+[章节篇部分]\s*/.test(value)) return value.slice(0, 80)
  if (/^(摘要|关键词|引言|绪论|结论|参考文献|ABSTRACT|KEYWORDS|INTRODUCTION|CONCLUSION)\b/i.test(value)) return value.slice(0, 80)
  return ''
}
function paperChunks(text) {
  const clean = normalizePaperText(text)
  if (!clean) return []
  let blocks = clean.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean)
  if (blocks.length === 1) {
    blocks = clean.split(/(?<=[。！？.!?])\s+|\n/).map((block) => block.trim()).filter(Boolean)
  }
  const chunks = []
  let current = ''
  let heading = ''
  const flush = () => {
    const content = current.trim()
    if (content.length >= 20) chunks.push({ content, heading })
    current = ''
  }
  for (const block of blocks) {
    const h = paperHeading(block.split('\n')[0])
    if (h && block.length < 160) heading = h
    if (current && current.length + block.length + 2 > PAPER_CHUNK_CHARS) {
      const previous = current
      flush()
      const tail = previous.slice(-PAPER_CHUNK_OVERLAP)
      current = (tail ? tail + '\n\n' : '') + block
    } else {
      current = current ? current + '\n\n' + block : block
    }
    while (current.length > PAPER_CHUNK_CHARS * 1.7) {
      const cut = current.lastIndexOf('。', PAPER_CHUNK_CHARS)
      const boundary = cut > PAPER_CHUNK_CHARS * 0.5 ? cut + 1 : PAPER_CHUNK_CHARS
      chunks.push({ content: current.slice(0, boundary).trim(), heading })
      current = current.slice(Math.max(0, boundary - PAPER_CHUNK_OVERLAP)).trim()
    }
  }
  flush()
  return chunks
}
function paperTitleFromText(text, fallback) {
  const lines = normalizePaperText(text).split('\n').map((line) => line.trim()).filter(Boolean)
  for (const line of lines.slice(0, 20)) {
    const clean = line.replace(/^#{1,6}\s*/, '').replace(/\s+/g, ' ').trim()
    if (clean.length < 4 || clean.length > 120) continue
    if (/^(摘要|关键词|目录|abstract|keywords|contents|第[一二三四五六七八九十百\d]+[章节篇])/i.test(clean)) continue
    if (/^\d+$/.test(clean)) continue
    return clean.slice(0, 120)
  }
  return fallback
}
async function extractPaperText(file, ext) {
  if (ext === 'pdf') {
    let PDFParse
    try { PDFParse = require('pdf-parse') } catch (error) { throw new Error('PDF 解析组件不可用：' + fmtError(error)) }
    const buffer = await fsp.readFile(file)
    let data
    try { data = await PDFParse(buffer) } catch (error) { throw new Error('PDF 读取失败：' + fmtError(error)) }
    return { text: data.text || '', pages: Number(data.numpages) || 0 }
  }
  if (ext === 'docx') {
    let mammoth
    try { mammoth = require('mammoth') } catch (error) { throw new Error('DOCX 解析组件不可用：' + fmtError(error)) }
    try {
      const result = await mammoth.extractRawText({ path: file })
      return { text: result.value || '', pages: 0 }
    } catch (error) { throw new Error('DOCX 读取失败：' + fmtError(error)) }
  }
  const raw = await fsp.readFile(file)
  return { text: raw.toString('utf8').replace(/^\uFEFF/, ''), pages: 0 }
}
function paperOut(row) {
  return {
    id: Number(row.id), path: row.path, title: row.title, kind: row.kind,
    chars: Number(row.chars) || 0, pages: Number(row.pages) || 0,
    chunks: Number(row.chunks) || 0, importedAt: Number(row.importedAt) || 0, updatedAt: Number(row.updatedAt) || 0,
  }
}
function paperList() {
  try { return db.prepare('SELECT * FROM papers ORDER BY updatedAt DESC').all().map(paperOut) } catch { return [] }
}
function paperDeleteRows(paperId) {
  const oldChunks = db.prepare('SELECT id FROM paper_chunks WHERE paperId = ?').all(paperId)
  for (const row of oldChunks) {
    try { db.prepare('DELETE FROM paper_chunks_fts WHERE rowid = ?').run(row.id) } catch {}
  }
  db.prepare('DELETE FROM paper_chunks WHERE paperId = ?').run(paperId)
  db.prepare('DELETE FROM papers WHERE id = ?').run(paperId)
}
async function importPaper(rawPath) {
  const resolved = resolvePath(rawPath)
  if (!resolved) return { error: '路径无效' }
  if (!insidePath(resolved, sources)) return { error: '论文必须在已索引的工作区内；先把所在目录加入工作区' }
  const stat = statOrNull(resolved)
  if (!stat || !stat.isFile()) return { error: '文件不存在或不是文件' }
  const ext = extOf(resolved)
  if (!PAPER_EXTS.has(ext)) return { error: '支持 PDF / DOCX / TXT / MD' }
  if (stat.size > MAX_PAPER_BYTES) return { error: '论文超过 40 MB 上限' }
  let extracted
  try { extracted = await extractPaperText(resolved, ext) } catch (error) { return { error: fmtError(error) } }
  const text = normalizePaperText(extracted.text).slice(0, 6_000_000)
  if (text.length < 20) return { error: '没有读出正文；扫描版 PDF 请先 OCR，加密/图片 PDF 暂不支持' }
  const chunks = paperChunks(text)
  if (!chunks.length) return { error: '正文切块失败' }
  const title = paperTitleFromText(text, path.basename(resolved, path.extname(resolved)).slice(0, 180) || '未命名论文')
  const now = Date.now()
  try {
    const paper = transactional(() => {
      const old = db.prepare('SELECT id FROM papers WHERE path = ?').get(resolved)
      if (old) paperDeleteRows(Number(old.id))
      const info = db.prepare('INSERT INTO papers(path,title,kind,chars,pages,chunks,importedAt,updatedAt) VALUES (?,?,?,?,?,?,?,?)')
        .run(resolved, title, ext, text.length, Number(extracted.pages) || 0, chunks.length, now, now)
      const paperId = Number(info.lastInsertRowid)
      const insertChunk = db.prepare('INSERT INTO paper_chunks(paperId,seq,heading,content) VALUES (?,?,?,?)')
      const insertFts = db.prepare('INSERT INTO paper_chunks_fts(rowid,content,heading) VALUES (?,?,?)')
      chunks.forEach((chunk, index) => {
        const chunkInfo = insertChunk.run(paperId, index + 1, chunk.heading || '', chunk.content)
        insertFts.run(Number(chunkInfo.lastInsertRowid), chunk.content, chunk.heading || '')
      })
      return db.prepare('SELECT * FROM papers WHERE id = ?').get(paperId)
    })
    return { ok: true, paper: paperOut(paper), sample: chunks[0].content.slice(0, 300) }
  } catch (error) { return { error: '论文入库失败：' + fmtError(error) } }
}
function paperDelete(id) {
  const paper = db.prepare('SELECT * FROM papers WHERE id = ?').get(Number(id))
  if (!paper) return { error: '论文不存在' }
  try { transactional(() => paperDeleteRows(Number(id))); return { ok: true } } catch (error) { return { error: fmtError(error) } }
}
function pickPaperFile() {
  return new Promise((resolve) => {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      "$d = New-Object System.Windows.Forms.OpenFileDialog",
      "$d.Title = '选择论文'",
      "$d.Filter = '论文 (*.pdf;*.docx;*.txt;*.md)|*.pdf;*.docx;*.txt;*.md|所有文件 (*.*)|*.*'",
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }',
    ].join('; ')
    let stdout = ''
    let stderr = ''
    let child
    try { child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true }) } catch (error) { return resolve({ error: fmtError(error) }) }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => resolve({ error: fmtError(error) }))
    child.on('close', (code) => {
      if (code !== 0) return resolve({ error: stderr.trim().slice(0, 300) || '选择文件失败' })
      return resolve({ ok: true, path: stdout.trim() })
    })
  })
}
function paperSearch(text = '', limit = 12) {
  const query = String(text || '').trim()
  const max = Math.max(1, Math.min(30, Number(limit) || 12))
  if (!query) return []
  const candidates = []
  const addCandidate = (value) => {
    const term = String(value || '').replace(/["'*^:()\-]/g, ' ').trim()
    if (term && !candidates.includes(term)) candidates.push(term)
  }
  query.split(/\s+/).filter(Boolean).forEach((term) => {
    addCandidate(term)
    const chinese = term.match(/[\u4e00-\u9fff]{2,}/g) || []
    chinese.forEach((run) => {
      if (run.length <= 4) addCandidate(run)
      else for (let i = 0; i < run.length - 1; i += 1) addCandidate(run.slice(i, i + 2))
    })
    const latin = term.match(/[A-Za-z0-9_]{2,}/g) || []
    latin.forEach(addCandidate)
  })
  const terms = candidates.slice(0, 16)
  if (!terms.length) return []
  try {
    const match = terms.map((term) => `"${term.replace(/"/g, '')}"*`).join(' OR ')
    const rows = db.prepare(`SELECT c.id, c.paperId, c.seq, c.heading, c.content, p.title, p.path, p.kind,
        snippet(paper_chunks_fts, 0, '[[H]]', '[[/H]]', '…', 30) AS snippet, bm25(paper_chunks_fts) AS score
      FROM paper_chunks_fts JOIN paper_chunks c ON c.id = paper_chunks_fts.rowid JOIN papers p ON p.id = c.paperId
      WHERE paper_chunks_fts MATCH ? ORDER BY score LIMIT ?`).all(match, max)
    if (rows.length) return rows.map(paperHitOut)
  } catch {}
  const likeTerms = terms.slice(0, 8)
  const where = likeTerms.map(() => "(c.content LIKE ? ESCAPE '\\' OR c.heading LIKE ? ESCAPE '\\')").join(' OR ')
  const params = []
  likeTerms.forEach((term) => {
    const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`
    params.push(like, like)
  })
  const rows = db.prepare(`SELECT c.id, c.paperId, c.seq, c.heading, c.content, p.title, p.path, p.kind,
      substr(c.content, 1, 240) AS snippet, 0 AS score
    FROM paper_chunks c JOIN papers p ON p.id = c.paperId
    WHERE ${where} ORDER BY c.id DESC LIMIT ?`).all(...params, max)
  return rows.map(paperHitOut)
}
function paperHitOut(row) {
  const plain = String(row.content || '').replace(/\s+/g, ' ').trim()
  const snippet = String(row.snippet || plain.slice(0, 240)).replace(/\s+/g, ' ').trim().slice(0, 500)
  return {
    chunkId: Number(row.id), paperId: Number(row.paperId), seq: Number(row.seq),
    heading: String(row.heading || ''), title: row.title, path: row.path, kind: row.kind,
    snippet, content: String(row.content || '').slice(0, 4000), score: Number(row.score) || 0,
  }
}
function paperContext(query, max = 4) {
  try {
    if (!db.prepare('SELECT COUNT(*) AS n FROM papers').get().n) return []
    return paperSearch(query, max).filter((hit) => hit.snippet)
  } catch { return [] }
}

// ── Novel mode: project, chapters, bible, consistency, chat context ───────
function novelProjectOut(row) {
  if (!row) return null
  return {
    id: Number(row.id), name: row.name, root: row.root, active: !!Number(row.active),
    chapters: Number(row.chapters) || 0, words: Number(row.words) || 0,
    chunkCount: Number(row.chunkCount) || 0,
    createdAt: Number(row.createdAt) || 0, updatedAt: Number(row.updatedAt) || 0,
  }
}
function novelProjects() {
  try {
    const rows = db.prepare(`SELECT p.*,
        (SELECT COUNT(*) FROM novel_chapters c WHERE c.projectId = p.id) AS chapters,
        (SELECT COALESCE(SUM(c.words),0) FROM novel_chapters c WHERE c.projectId = p.id) AS words,
        (SELECT COUNT(*) FROM novel_chunks c JOIN novel_chapters ch ON ch.id=c.chapterId WHERE ch.projectId = p.id) AS chunkCount
      FROM novel_projects p ORDER BY p.active DESC, p.updatedAt DESC`).all()
    return rows.map(novelProjectOut)
  } catch { return [] }
}
function novelProjectById(id) {
  try {
    const row = db.prepare(`SELECT p.*,
        (SELECT COUNT(*) FROM novel_chapters c WHERE c.projectId = p.id) AS chapters,
        (SELECT COALESCE(SUM(c.words),0) FROM novel_chapters c WHERE c.projectId = p.id) AS words,
        (SELECT COUNT(*) FROM novel_chunks c JOIN novel_chapters ch ON ch.id=c.chapterId WHERE ch.projectId = p.id) AS chunkCount
      FROM novel_projects p WHERE p.id = ?`).get(Number(id))
    return novelProjectOut(row)
  } catch { return null }
}
function activeNovelProject() {
  try {
    const row = db.prepare(`SELECT p.*,
        (SELECT COUNT(*) FROM novel_chapters c WHERE c.projectId = p.id) AS chapters,
        (SELECT COALESCE(SUM(c.words),0) FROM novel_chapters c WHERE c.projectId = p.id) AS words,
        (SELECT COUNT(*) FROM novel_chunks c JOIN novel_chapters ch ON ch.id=c.chapterId WHERE ch.projectId = p.id) AS chunkCount
      FROM novel_projects p ORDER BY p.active DESC, p.updatedAt DESC LIMIT 1`).get()
    return novelProjectOut(row)
  } catch { return null }
}
function saveNovelProject({ id, name, root } = {}) {
  const rootPath = resolvePath(root)
  if (!rootPath) return { error: '项目目录无效' }
  if (!insidePath(rootPath, sources)) return { error: '小说项目目录必须在已索引的工作区里；先把上级目录加入工作区' }
  const stat = statOrNull(rootPath)
  if (!stat || !stat.isDirectory()) return { error: '项目目录不存在或不是目录' }
  const title = String(name || path.basename(rootPath) || '未命名小说').trim().slice(0, 120)
  const now = Date.now()
  try {
    let targetId = Number(id) || 0
    if (!targetId) {
      const existing = db.prepare('SELECT id FROM novel_projects WHERE root = ?').get(rootPath)
      if (existing) targetId = Number(existing.id)
    }
    if (targetId) {
      db.prepare('UPDATE novel_projects SET name=?, root=?, updatedAt=? WHERE id=?').run(title, rootPath, now, targetId)
    } else {
      const info = db.prepare('INSERT INTO novel_projects(name,root,active,createdAt,updatedAt) VALUES (?,?,0,?,?)').run(title, rootPath, now, now)
      targetId = Number(info.lastInsertRowid)
    }
    db.prepare('UPDATE novel_projects SET active = CASE WHEN id = ? THEN 1 ELSE 0 END').run(targetId)
    return { ok: true, project: novelProjectById(targetId), projects: novelProjects() }
  } catch (error) { return { error: '保存小说项目失败：' + fmtError(error) } }
}
function activateNovelProject(id) {
  const project = novelProjectById(id)
  if (!project) return { error: '小说项目不存在' }
  try {
    db.prepare('UPDATE novel_projects SET active = CASE WHEN id = ? THEN 1 ELSE 0 END').run(Number(id))
    return { ok: true, project: novelProjectById(id), projects: novelProjects() }
  } catch (error) { return { error: fmtError(error) } }
}
function deleteNovelProject(id) {
  const project = novelProjectById(id)
  if (!project) return { error: '小说项目不存在' }
  try {
    const chapters = db.prepare('SELECT id FROM novel_chapters WHERE projectId = ?').all(Number(id))
    for (const chapter of chapters) deleteNovelChapterRows(Number(chapter.id))
    db.prepare('DELETE FROM novel_characters WHERE projectId = ?').run(Number(id))
    db.prepare('DELETE FROM novel_timeline WHERE projectId = ?').run(Number(id))
    db.prepare('DELETE FROM novel_threads WHERE projectId = ?').run(Number(id))
    db.prepare('DELETE FROM novel_projects WHERE id = ?').run(Number(id))
    return { ok: true, projects: novelProjects() }
  } catch (error) { return { error: '删除小说项目索引失败：' + fmtError(error) } }
}
function novelChapterOut(row) {
  return {
    id: Number(row.id), projectId: Number(row.projectId), path: row.path, title: row.title,
    seq: Number(row.seq) || 0, words: Number(row.words) || 0, status: row.status || 'draft',
    outline: row.outline || '', importedAt: Number(row.importedAt) || 0, updatedAt: Number(row.updatedAt) || 0,
  }
}
function novelChapters(projectId) {
  try {
    return db.prepare('SELECT * FROM novel_chapters WHERE projectId = ? ORDER BY seq ASC, id ASC').all(Number(projectId)).map(novelChapterOut)
  } catch { return [] }
}
function deleteNovelChapterRows(chapterId) {
  const chunks = db.prepare('SELECT id FROM novel_chunks WHERE chapterId = ?').all(Number(chapterId))
  for (const chunk of chunks) { try { db.prepare('DELETE FROM novel_chunks_fts WHERE rowid = ?').run(chunk.id) } catch {} }
  db.prepare('DELETE FROM novel_chunks WHERE chapterId = ?').run(Number(chapterId))
  db.prepare('DELETE FROM novel_chapters WHERE id = ?').run(Number(chapterId))
}
function novelCountWords(text) {
  const cjk = (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length
  const latin = (String(text || '').match(/[A-Za-z0-9]+/g) || []).length
  return cjk + latin
}
function novelSeqFrom(value, fallback) {
  const raw = String(value == null ? '' : value).trim()
  const direct = Number(raw)
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct)
  const match = raw.match(/第\s*(\d+)\s*[章节回]|(\d+)/)
  if (match) { const n = Number(match[1] || match[2]); if (n > 0) return n }
  return fallback
}
function novelChapterTitle(text, basename) {
  const heading = String(text || '').match(/^\s*#{1,6}\s+(.+)$/m)
  if (heading) return heading[1].replace(/\s+/g, ' ').trim().slice(0, 160)
  const firstChapter = String(text || '').split('\n').map((line) => line.trim()).find((line) => /^第[一二三四五六七八九十百\d]+[章节回]/.test(line))
  if (firstChapter && firstChapter.length <= 120) return firstChapter.slice(0, 160)
  return paperTitleFromText(text, basename)
}
async function importNovelChapter(projectId, { path: rawPath, title = '', seq = null, status = 'draft', outline = '' } = {}) {
  const project = novelProjectById(projectId)
  if (!project) return { error: '小说项目不存在' }
  const resolved = resolvePath(rawPath)
  if (!resolved) return { error: '章节路径无效' }
  if (!insidePath(resolved, [project.root])) return { error: '章节文件必须在小说的项目目录里' }
  const stat = statOrNull(resolved)
  if (!stat || !stat.isFile()) return { error: '章节文件不存在' }
  const ext = extOf(resolved)
  if (!PAPER_EXTS.has(ext)) return { error: '章节支持 DOCX / PDF / TXT / MD' }
  if (stat.size > MAX_PAPER_BYTES) return { error: '章节文件超过 40 MB' }
  let extracted
  try { extracted = await extractPaperText(resolved, ext) } catch (error) { return { error: fmtError(error) } }
  const text = normalizePaperText(extracted.text).slice(0, 6_000_000)
  if (!text) return { error: '没有读出章节正文；扫描版 PDF 请先 OCR' }
  const chunks = paperChunks(text)
  if (!chunks.length) return { error: '章节切块失败' }
  const existing = novelChapters(project.id).filter((chapter) => chapter.path === resolved)
  const fallbackSeq = novelChapters(project.id).reduce((max, chapter) => Math.max(max, chapter.seq), 0) + 1
  const basename = path.basename(resolved, path.extname(resolved))
  const finalTitle = String(title || novelChapterTitle(text, basename) || basename).trim().slice(0, 160)
  const finalSeq = novelSeqFrom(seq, novelSeqFrom(basename, fallbackSeq))
  const words = novelCountWords(text)
  const now = Date.now()
  try {
    const chapter = transactional(() => {
      for (const old of existing) deleteNovelChapterRows(old.id)
      const info = db.prepare('INSERT INTO novel_chapters(projectId,path,title,seq,words,status,outline,importedAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(project.id, resolved, finalTitle, finalSeq, words, String(status || 'draft').slice(0, 20), String(outline || '').slice(0, 2000), now, now)
      const chapterId = Number(info.lastInsertRowid)
      const insertChunk = db.prepare('INSERT INTO novel_chunks(chapterId,seq,heading,content) VALUES (?,?,?,?)')
      const insertFts = db.prepare('INSERT INTO novel_chunks_fts(rowid,content,heading) VALUES (?,?,?)')
      chunks.forEach((chunk, index) => {
        const chunkInfo = insertChunk.run(chapterId, index + 1, chunk.heading || '', chunk.content)
        insertFts.run(Number(chunkInfo.lastInsertRowid), chunk.content, chunk.heading || '')
      })
      db.prepare('UPDATE novel_projects SET updatedAt = ? WHERE id = ?').run(now, project.id)
      return db.prepare('SELECT * FROM novel_chapters WHERE id = ?').get(chapterId)
    })
    return { ok: true, chapter: novelChapterOut(chapter), chunks: chunks.length, words, projects: novelProjects() }
  } catch (error) { return { error: '章节入库失败：' + fmtError(error) } }
}
function deleteNovelChapter(projectId, id) {
  const chapter = novelChapterById(projectId, id)
  if (!chapter) return { error: '章节不存在' }
  try { transactional(() => deleteNovelChapterRows(chapter.id)); return { ok: true, chapters: novelChapters(projectId) } } catch (error) { return { error: fmtError(error) } }
}
function novelChapterById(projectId, id) {
  try {
    const row = db.prepare('SELECT * FROM novel_chapters WHERE id = ? AND projectId = ?').get(Number(id), Number(projectId))
    return row ? novelChapterOut(row) : null
  } catch { return null }
}
function novelTerms(text) {
  const query = String(text || '').trim()
  const candidates = []
  const add = (value) => {
    const term = String(value || '').replace(/["'*^:()\-]/g, ' ').trim()
    if (term && !candidates.includes(term)) candidates.push(term)
  }
  query.split(/\s+/).filter(Boolean).forEach((term) => {
    add(term)
    const cjk = term.match(/[\u4e00-\u9fff]{2,}/g) || []
    cjk.forEach((run) => {
      if (run.length <= 4) add(run)
      else for (let i = 0; i < run.length - 1; i += 1) add(run.slice(i, i + 2))
    })
    ;(term.match(/[A-Za-z0-9_]{2,}/g) || []).forEach(add)
  })
  return candidates.slice(0, 16)
}
function novelSearch(projectId, text = '', limit = 12) {
  const project = novelProjectById(projectId)
  if (!project) return []
  const terms = novelTerms(text)
  if (!terms.length) return []
  const max = Math.max(1, Math.min(30, Number(limit) || 12))
  try {
    const match = terms.map((term) => `"${term.replace(/"/g, '')}"*`).join(' OR ')
    const rows = db.prepare(`SELECT c.id, c.chapterId, c.seq, c.heading, c.content, ch.title AS chapterTitle, ch.path, ch.seq AS chapterSeq,
        snippet(novel_chunks_fts, 0, '[[H]]', '[[/H]]', '…', 30) AS snippet, bm25(novel_chunks_fts) AS score
      FROM novel_chunks_fts JOIN novel_chunks c ON c.id = novel_chunks_fts.rowid
      JOIN novel_chapters ch ON ch.id = c.chapterId
      WHERE novel_chunks_fts MATCH ? AND ch.projectId = ? ORDER BY score LIMIT ?`).all(match, project.id, max)
    if (rows.length) return rows.map((row) => ({ ...row, projectId: project.id, kind: 'novel' }))
  } catch {}
  const likeTerms = terms.slice(0, 8)
  const where = likeTerms.map(() => "c.content LIKE ? ESCAPE '\\'").join(' OR ')
  const params = likeTerms.map((term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`)
  const rows = db.prepare(`SELECT c.id, c.chapterId, c.seq, c.heading, c.content, ch.title AS chapterTitle, ch.path, ch.seq AS chapterSeq,
      substr(c.content,1,240) AS snippet, 0 AS score
    FROM novel_chunks c JOIN novel_chapters ch ON ch.id = c.chapterId
    WHERE ch.projectId = ? AND (${where}) ORDER BY c.id DESC LIMIT ?`).all(project.id, ...params, max)
  return rows.map((row) => ({ ...row, projectId: project.id, kind: 'novel' }))
}
function novelCharacters(projectId) {
  try {
    return db.prepare('SELECT * FROM novel_characters WHERE projectId = ? ORDER BY id ASC').all(Number(projectId)).map((row) => ({
      id: Number(row.id), projectId: Number(row.projectId), name: row.name, aliases: row.aliases || '',
      role: row.role || '', description: row.description || '', status: row.status || '',
      createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
    }))
  } catch { return [] }
}
function saveNovelCharacter({ id, projectId, name, aliases = '', role = '', description = '', status = '' } = {}) {
  const project = novelProjectById(projectId)
  if (!project) return { error: '小说项目不存在' }
  const finalName = String(name || '').trim().slice(0, 80)
  if (!finalName) return { error: '角色名不能为空' }
  const now = Date.now()
  try {
    if (Number(id)) {
      db.prepare('UPDATE novel_characters SET name=?, aliases=?, role=?, description=?, status=?, updatedAt=? WHERE id=? AND projectId=?')
        .run(finalName, String(aliases || '').slice(0, 500), String(role || '').slice(0, 120), String(description || '').slice(0, 3000), String(status || '').slice(0, 80), now, Number(id), project.id)
    } else {
      db.prepare('INSERT INTO novel_characters(projectId,name,aliases,role,description,status,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?)')
        .run(project.id, finalName, String(aliases || '').slice(0, 500), String(role || '').slice(0, 120), String(description || '').slice(0, 3000), String(status || '').slice(0, 80), now, now)
    }
    return { ok: true, characters: novelCharacters(project.id) }
  } catch (error) { return { error: fmtError(error) } }
}
function deleteNovelCharacter({ id, projectId } = {}) {
  try { db.prepare('DELETE FROM novel_characters WHERE id=? AND projectId=?').run(Number(id), Number(projectId)); return { ok: true, characters: novelCharacters(projectId) } } catch (error) { return { error: fmtError(error) } }
}
function novelTimeline(projectId) {
  try {
    return db.prepare("SELECT * FROM novel_timeline WHERE projectId=? ORDER BY CASE WHEN sortKey='' THEN 1 ELSE 0 END, sortKey ASC, id ASC").all(Number(projectId)).map((row) => ({
      id: Number(row.id), projectId: Number(row.projectId), sortKey: row.sortKey || '', title: row.title, description: row.description || '', chapter: row.chapter || '',
      createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
    }))
  } catch { return [] }
}
function saveNovelTimeline({ id, projectId, sortKey = '', title, description = '', chapter = '' } = {}) {
  const project = novelProjectById(projectId)
  if (!project) return { error: '小说项目不存在' }
  const finalTitle = String(title || '').trim().slice(0, 160)
  if (!finalTitle) return { error: '时间线标题不能为空' }
  const now = Date.now()
  try {
    if (Number(id)) {
      db.prepare('UPDATE novel_timeline SET sortKey=?,title=?,description=?,chapter=?,updatedAt=? WHERE id=? AND projectId=?')
        .run(String(sortKey || '').slice(0, 80), finalTitle, String(description || '').slice(0, 3000), String(chapter || '').slice(0, 120), now, Number(id), project.id)
    } else {
      db.prepare('INSERT INTO novel_timeline(projectId,sortKey,title,description,chapter,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?)')
        .run(project.id, String(sortKey || '').slice(0, 80), finalTitle, String(description || '').slice(0, 3000), String(chapter || '').slice(0, 120), now, now)
    }
    return { ok: true, timeline: novelTimeline(project.id) }
  } catch (error) { return { error: fmtError(error) } }
}
function deleteNovelTimeline({ id, projectId } = {}) {
  try { db.prepare('DELETE FROM novel_timeline WHERE id=? AND projectId=?').run(Number(id), Number(projectId)); return { ok: true, timeline: novelTimeline(projectId) } } catch (error) { return { error: fmtError(error) } }
}
function novelThreads(projectId) {
  try {
    return db.prepare('SELECT * FROM novel_threads WHERE projectId=? ORDER BY CASE status WHEN \'open\' THEN 0 ELSE 1 END, id ASC').all(Number(projectId)).map((row) => ({
      id: Number(row.id), projectId: Number(row.projectId), title: row.title, status: row.status || 'open',
      setupChapter: row.setupChapter || '', payoffChapter: row.payoffChapter || '', notes: row.notes || '',
      createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
    }))
  } catch { return [] }
}
function saveNovelThread({ id, projectId, title, status = 'open', setupChapter = '', payoffChapter = '', notes = '' } = {}) {
  const project = novelProjectById(projectId)
  if (!project) return { error: '小说项目不存在' }
  const finalTitle = String(title || '').trim().slice(0, 160)
  if (!finalTitle) return { error: '伏笔标题不能为空' }
  const finalStatus = String(status || 'open') === 'paid' ? 'paid' : 'open'
  const now = Date.now()
  try {
    if (Number(id)) {
      db.prepare('UPDATE novel_threads SET title=?,status=?,setupChapter=?,payoffChapter=?,notes=?,updatedAt=? WHERE id=? AND projectId=?')
        .run(finalTitle, finalStatus, String(setupChapter || '').slice(0, 120), String(payoffChapter || '').slice(0, 120), String(notes || '').slice(0, 3000), now, Number(id), project.id)
    } else {
      db.prepare('INSERT INTO novel_threads(projectId,title,status,setupChapter,payoffChapter,notes,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?)')
        .run(project.id, finalTitle, finalStatus, String(setupChapter || '').slice(0, 120), String(payoffChapter || '').slice(0, 120), String(notes || '').slice(0, 3000), now, now)
    }
    return { ok: true, threads: novelThreads(project.id) }
  } catch (error) { return { error: fmtError(error) } }
}
function deleteNovelThread({ id, projectId } = {}) {
  try { db.prepare('DELETE FROM novel_threads WHERE id=? AND projectId=?').run(Number(id), Number(projectId)); return { ok: true, threads: novelThreads(projectId) } } catch (error) { return { error: fmtError(error) } }
}
function novelConsistency(projectId) {
  const project = novelProjectById(projectId)
  if (!project) return { error: '小说项目不存在' }
  const characters = novelCharacters(project.id)
  const chapters = novelChapters(project.id)
  const rows = db.prepare('SELECT c.chapterId, c.content, ch.title, ch.seq FROM novel_chunks c JOIN novel_chapters ch ON ch.id=c.chapterId WHERE ch.projectId=? ORDER BY ch.seq, c.seq').all(project.id)
  const registered = new Set()
  characters.forEach((char) => {
    registered.add(char.name)
    char.aliases.split(/[,，、;；/\s]+/).filter(Boolean).forEach((alias) => registered.add(alias))
  })
  const charStats = characters.map((char) => {
    const names = [char.name].concat(char.aliases.split(/[,，、;；/\s]+/).filter(Boolean))
    const hits = []
    rows.forEach((row) => {
      const content = String(row.content || '')
      if (names.some((name) => name && content.includes(name))) {
        if (!hits.some((hit) => hit.chapterId === row.chapterId)) hits.push({ chapterId: row.chapterId, title: row.title, seq: row.seq })
      }
    })
    return { id: char.id, name: char.name, aliases: char.aliases, chapters: hits, missingAlias: char.aliases ? false : true }
  })
  const stop = new Set(['他们', '我们', '自己', '什么', '这个', '那个', '时候', '已经', '知道', '看着', '说道', '问道', '笑道', '点头', '摇头', '皱眉', '沉默', '忽然', '然后', '如果', '因为', '所以', '但是', '只是', '一个', '没有', '不是', '可以', '这里', '那里', '心里', '声音'])
  const candidates = new Map()
  rows.forEach((row) => {
    const text = String(row.content || '')
    const matches = text.match(/[\u4e00-\u9fff]{2,4}(?=(?:说|道|问|答|喊|叫|笑|点头|摇头|皱眉|沉声|低声道|轻声道))/g) || []
    matches.forEach((name) => {
      if (registered.has(name) || stop.has(name)) return
      const item = candidates.get(name) || { name, count: 0, sample: '' }
      item.count += 1
      if (!item.sample) item.sample = row.title
      candidates.set(name, item)
    })
  })
  const openThreads = novelThreads(project.id).filter((thread) => thread.status === 'open')
  const timeline = novelTimeline(project.id)
  const seenKeys = new Set()
  const timelineIssues = []
  timeline.forEach((event) => {
    if (event.sortKey && seenKeys.has(event.sortKey)) timelineIssues.push({ type: 'duplicate-date', title: event.title, sortKey: event.sortKey })
    if (event.sortKey) seenKeys.add(event.sortKey)
  })
  return {
    ok: true, project,
    stats: { characters: characters.length, chapters: chapters.length, chunks: rows.length, openThreads: openThreads.length, words: chapters.reduce((sum, ch) => sum + ch.words, 0) },
    characters: charStats,
    candidates: Array.from(candidates.values()).filter((item) => item.count >= 2).sort((a, b) => b.count - a.count).slice(0, 20),
    openThreads,
    timelineIssues,
  }
}
function novelContext(query) {
  const project = activeNovelProject()
  if (!project) return null
  const hits = novelSearch(project.id, query, 4).map((hit) => ({
    kind: 'novel', title: hit.chapterTitle || '未命名章节', chapterId: hit.chapterId,
    chapterSeq: Number(hit.chapterSeq) || 0, path: hit.path, seq: Number(hit.seq) || 0,
    heading: hit.heading || '', snippet: String(hit.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    content: String(hit.content || '').slice(0, 2400),
  }))
  return {
    project,
    hits,
    characters: novelCharacters(project.id).slice(0, 10),
    threads: novelThreads(project.id).filter((thread) => thread.status === 'open').slice(0, 6),
  }
}

// ── DSH single-thread chat archive ──────────────────────────────────────
function threadWorkspace(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try { return path.resolve(raw) } catch { return raw.slice(0, 1000) }
}
function threadWorkspaces() {
  try {
    return db.prepare(`SELECT workspace, COUNT(*) AS messages, MAX(at) AS lastAt
      FROM thread_messages GROUP BY workspace ORDER BY lastAt DESC LIMIT 30`).all().map((row) => ({
      workspace: row.workspace, messages: Number(row.messages) || 0, lastAt: Number(row.lastAt) || 0,
    }))
  } catch { return [] }
}
function threadAppend({ workspace, sessionId = '', role = 'user', content = '' } = {}) {
  const ws = threadWorkspace(workspace)
  const text = String(content == null ? '' : content).trim().slice(0, 8000)
  const finalRole = role === 'assistant' ? 'assistant' : 'user'
  if (!ws || !text) return { error: 'workspace 和 content 不能为空' }
  const at = Date.now()
  try {
    const last = db.prepare('SELECT id, at FROM thread_messages WHERE workspace=? AND sessionId=? AND role=? AND content=? ORDER BY id DESC LIMIT 1').get(ws, String(sessionId || ''), finalRole, text)
    if (last && at - Number(last.at) < 5000) return { ok: true, duplicate: true, id: Number(last.id) }
    const info = db.prepare('INSERT INTO thread_messages(workspace,sessionId,role,content,at) VALUES (?,?,?,?,?)').run(ws, String(sessionId || '').slice(0, 200), finalRole, text, at)
    db.prepare('INSERT INTO thread_messages_fts(rowid,content,role) VALUES (?,?,?)').run(Number(info.lastInsertRowid), text, finalRole)
    return { ok: true, id: Number(info.lastInsertRowid), workspace: ws, at }
  } catch (error) { return { error: '写入单线程聊天失败：' + fmtError(error) } }
}
function threadContext(workspace = '', { limit = 8, maxChars = 900 } = {}) {
  const ws = threadWorkspace(workspace)
  const target = ws || (threadWorkspaces()[0] && threadWorkspaces()[0].workspace) || ''
  if (!target) return { ok: true, workspace: '', messages: [], total: 0, older: 0 }
  const n = Math.max(1, Math.min(30, Number(limit) || 12))
  const chars = Math.max(200, Math.min(4000, Number(maxChars) || 1200))
  try {
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM thread_messages WHERE workspace=?').get(target).n) || 0
    const rows = db.prepare('SELECT id,role,content,at,sessionId FROM thread_messages WHERE workspace=? ORDER BY id DESC LIMIT ?').all(target, n).reverse()
    const messages = rows.map((row) => ({
      id: Number(row.id), role: row.role, at: Number(row.at),
      content: String(row.content || '').slice(0, chars),
    }))
    const latestUser = [...messages].reverse().find((row) => row.role === 'user')
    const latestAssistant = [...messages].reverse().find((row) => row.role === 'assistant')
    return { ok: true, workspace: target, total, older: Math.max(0, total - messages.length), messages, latestUser, latestAssistant }
  } catch (error) { return { error: fmtError(error) } }
}
function threadSearch(workspace = '', query = '', limit = 10) {
  const ws = threadWorkspace(workspace)
  const text = String(query || '').trim()
  const max = Math.max(1, Math.min(30, Number(limit) || 10))
  if (!text) return []
  const terms = novelTerms(text)
  if (!terms.length) return []
  try {
    const match = terms.map((term) => `"${term.replace(/"/g, '')}"*`).join(' OR ')
    const rows = db.prepare(`SELECT m.id, m.workspace, m.role, m.at,
        snippet(thread_messages_fts, 0, '[[H]]', '[[/H]]', '…', 24) AS snippet
      FROM thread_messages_fts JOIN thread_messages m ON m.id = thread_messages_fts.rowid
      WHERE thread_messages_fts MATCH ? ${ws ? 'AND m.workspace = ?' : ''}
      ORDER BY rank LIMIT ?`).all(...(ws ? [match, ws, max] : [match, max]))
    if (rows.length) return rows.map((row) => ({ id: Number(row.id), workspace: row.workspace, role: row.role, at: Number(row.at), snippet: String(row.snippet || '') }))
  } catch {}
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`
  const rows = db.prepare(`SELECT id, workspace, role, at, substr(content,1,360) AS snippet
    FROM thread_messages WHERE content LIKE ? ESCAPE '\\' ${ws ? 'AND workspace = ?' : ''}
    ORDER BY id DESC LIMIT ?`).all(...(ws ? [like, ws, max] : [like, max]))
  return rows.map((row) => ({ id: Number(row.id), workspace: row.workspace, role: row.role, at: Number(row.at), snippet: String(row.snippet || '') }))
}
function threadClear(workspace = '') {
  const ws = threadWorkspace(workspace)
  if (!ws) return { error: 'workspace 不能为空' }
  try {
    const rows = db.prepare('SELECT id FROM thread_messages WHERE workspace=?').all(ws)
    for (const row of rows) { try { db.prepare('DELETE FROM thread_messages_fts WHERE rowid=?').run(row.id) } catch {} }
    db.prepare('DELETE FROM thread_messages WHERE workspace=?').run(ws)
    return { ok: true }
  } catch (error) { return { error: fmtError(error) } }
}

function parseImportFile(file) {
  const ext = extOf(file)
  const stat = statOrNull(file)
  if (!stat || !stat.isFile() || stat.size > MAX_IMPORT_FILE) return []
  if (!TEXT_EXTS.has(ext) && ext !== '') return []
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
  raw = raw.replace(/^\uFEFF/, '') // tolerate UTF-8 BOM (JSON.parse would reject it)
  if (raw.length > MAX_IMPORT_FILE * 2) raw = raw.slice(0, MAX_IMPORT_FILE * 2)
  if (!raw.trim()) return []
  const title = path.basename(file)
  function parseArray(arr, baseTitle) {
    return arr.slice(0, 500).map((item, index) => {
      if (typeof item === 'string') return { title: `${baseTitle} #${index + 1}`, content: item.slice(0, 100000) }
      if (!item || typeof item !== 'object') return { title: `${baseTitle} #${index + 1}`, content: String(item == null ? '' : item).slice(0, 100000) }
      const itemTitle = item.title || item.name || item.key || item.subject
      const itemContent = item.content || item.text || item.value || item.summary || item.fact
      let serialized = ''
      if (itemContent == null) { try { serialized = JSON.stringify(item, null, 2) } catch { serialized = String(item) } }
      return { title: itemTitle || `${baseTitle} #${index + 1}`, content: String(itemContent == null ? serialized : itemContent).slice(0, 100000) }
    }).filter((entry) => entry && entry.content && String(entry.content).trim())
  }
  if (ext === 'jsonl') {
    const lines = []
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim().replace(/^\uFEFF/, '')
      if (!text) continue
      try { lines.push(JSON.parse(text)) } catch { /* skip one broken line instead of dropping the whole file */ }
      if (lines.length >= 500) break
    }
    if (lines.length) return parseArray(lines, title)
  }
  if (ext === 'json' || ext === 'jsonl') {
    let data = null
    try { data = JSON.parse(raw) } catch { data = null }
    if (Array.isArray(data)) return parseArray(data, title)
    if (data && typeof data === 'object') {
      const facts = data.facts || data.items || data.memories
      if (Array.isArray(facts)) return parseArray(facts, title)
      let serialized = ''
      try { serialized = JSON.stringify(data, null, 2) } catch { serialized = String(data) }
      return [{ title, content: serialized.slice(0, 100000) }]
    }
  }
  if (ext === 'md' || ext === 'markdown') {
    const heading = raw.match(/^\s*#\s+(.+)$/m)
    return [{ title: heading ? heading[1].trim().slice(0, 180) : title, content: raw.slice(0, 100000) }]
  }
  return [{ title, content: raw.slice(0, 100000) }]
}
async function importMemoryPath(target, { source = 'import', locked = 0, max = 300 } = {}) {
  const resolved = resolvePath(target)
  if (!resolved) return { error: '缺少要导入的路径' }
  if (!insidePath(resolved, sources)) return { error: '路径不在已索引的工作区内' }
  if (isHubProgramPath(resolved) || isHubRoot(resolved)) return { error: '不能导入中枢自己的程序或数据目录' }
  let stat = statOrNull(resolved)
  if (!stat) return { error: '路径不存在' }
  if (!stat.isFile() && !stat.isDirectory()) return { error: '只能导入文件或目录' }
  const files = []
  const skipped = []
  const limit = Math.max(1, Math.min(1000, Number(max) || 300))
  if (stat.isFile()) {
    files.push(resolved)
  } else {
    const stack = [{ dir: resolved, depth: 0 }]
    while (stack.length && files.length < limit) {
      const { dir, depth } = stack.pop()
      let entries
      try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch (error) { skipped.push({ path: dir, error: fmtError(error) }); continue }
      for (const entry of entries) {
        if (files.length >= limit) break
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 4 && !SKIP_DIRS.has(entry.name.toLowerCase()) && !isHubProgramPath(full)) stack.push({ dir: full, depth: depth + 1 })
        } else if (entry.isFile()) {
          files.push(full)
        }
      }
    }
  }
  let count = 0
  let stopped = false
  let failed = 0
  for (const file of files) {
    if (count >= MEMORY_IMPORT_MAX_TOTAL) { stopped = true; break }
    if (!fileVisible(file)) continue
    let items = []
    try { items = parseImportFile(file) } catch (error) { skipped.push({ path: file, error: fmtError(error) }); continue }
    if (!items.length) { skipped.push({ path: file, error: '没有可导入的文本内容' }); continue }
    for (const item of items) {
      if (count >= MEMORY_IMPORT_MAX_TOTAL) { stopped = true; break }
      try {
        if (memoryExists(file, item.title)) continue
        if (addMemory({ ...item, source, sourcePath: file, kind: 'import', locked })) count++
      } catch (error) { failed++; skipped.push({ path: file, error: fmtError(error) }); break }
    }
  }
  return { ok: true, count, files: files.length, skipped: skipped.slice(0, 20), failed, stopped }
}
function importLegacyMemories() {
  const result = { ok: true, count: 0, files: [], skipped: [], stopped: false }
  const list = Array.isArray(legacyInfo.files) ? legacyInfo.files : []
  for (const candidate of list) {
    if (result.count >= LEGACY_IMPORT_MAX) { result.stopped = true; break }
    let file = candidate
    try { if (!path.isAbsolute(file)) file = path.join(ROOT, file) } catch { continue }
    const stat = statOrNull(file)
    if (!stat || !stat.isFile()) continue
    if (stat.size > MAX_IMPORT_FILE) { result.skipped.push({ path: path.relative(ROOT, file), error: '文件超过导入上限' }); continue }
    if (path.resolve(file) === path.resolve(DB_PATH)) continue
    try {
      const items = parseImportFile(file)
      for (const item of items) {
        if (result.count >= LEGACY_IMPORT_MAX) { result.stopped = true; break }
        if (memoryExists(file, item.title)) continue
        if (addMemory({ ...item, source: 'legacy-hela', sourcePath: file, kind: 'legacy', locked: 1 })) result.count++
      }
      result.files.push(path.relative(ROOT, file))
    } catch (error) {
      result.skipped.push({ path: path.relative(ROOT, file), error: fmtError(error) })
    }
  }
  return result
}

// ── Organize / move / rename / undo ───────────────────────────────────────
function rowOutFile(row) { return { id: row.id, path: row.path, name: row.name, ext: row.ext, dir: row.dir, size: row.size, mtime: row.mtime, kind: row.kind } }
function organizeSuggestions() {
  const large = db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind FROM files WHERE size > ? ORDER BY size DESC LIMIT 30').all(80 * 1024 * 1024)
  const stale = db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind FROM files WHERE mtime < ? AND size > ? ORDER BY size DESC LIMIT 30').all(Date.now() - 1000 * 60 * 60 * 24 * 180, 10 * 1024 * 1024)
  const groups = db.prepare('SELECT name,size,count(*) AS n FROM files WHERE size > 0 GROUP BY name,size HAVING n > 1 ORDER BY size DESC LIMIT 20').all()
  const duplicates = groups.map((group) => ({
    name: group.name, size: group.size, count: group.n,
    rows: db.prepare('SELECT id,path,name,ext,dir,size,mtime,kind FROM files WHERE name=? AND size=? ORDER BY mtime DESC LIMIT 8').all(group.name, group.size).map(rowOutFile),
  }))
  return { ok: true, large: large.map(rowOutFile), stale: stale.map(rowOutFile), duplicateGroups: duplicates }
}
function uniqueDestination(dir, name) {
  let candidate = path.join(dir, name)
  if (!fs.existsSync(candidate)) return candidate
  const ext = path.extname(name), base = path.basename(name, ext)
  for (let i = 2; i < 1000; i++) {
    candidate = path.join(dir, `${base} (${i})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  throw new Error('目标目录里重名文件太多')
}
function ensureTargetDirectory(target, roots) {
  const resolved = resolvePath(target)
  if (!resolved) return { error: '缺少目标目录' }
  if (!insidePath(resolved, roots)) return { error: '目标目录必须在已索引的工作区内' }
  if (isHubProgramPath(resolved) || isHubRoot(resolved)) return { error: '不能把文件移入中枢自己的程序或数据目录' }
  if (isFilesystemRoot(resolved)) return { error: '不能直接把文件移动到磁盘根目录' }
  const stat = statOrNull(resolved)
  if (!stat) return { error: '目标目录不存在' }
  if (!stat.isDirectory()) return { error: '目标不是目录' }
  return { path: resolved }
}
function safeRename(from, to) {
  if (fs.existsSync(to)) return { error: '目标位置已经有同名文件，未做任何改动' }
  try {
    fs.renameSync(from, to)
    return { ok: true }
  } catch (error) {
    return { error: fmtError(error) }
  }
}
function updateIndexPath(oldPath, newPath) {
  const row = q.fileRow.get(oldPath) || q.fileRowCI.get(oldPath)
  const stat = statOrNull(newPath)
  const name = path.basename(newPath), ext = extOf(name), kind = kindOf(ext), dir = path.dirname(newPath)
  if (row) {
    const stale = q.fileRow.get(newPath)
    if (stale && stale.id !== row.id) {
      q.ftsDelete.run(stale.id)
      q.deleteFileRow.run(stale.id)
    }
    q.updateFileRow.run(newPath, name, ext, dir, stat ? stat.size : row.size, stat ? Math.floor(stat.mtimeMs) : row.mtime, kind, row.id)
    q.ftsDelete.run(row.id)
    q.ftsInsert.run(row.id, name, newPath, row.content || '')
    return { id: row.id, inserted: false }
  }
  if (!stat) return { id: 0, inserted: false }
  let content = ''
  if (stat.size <= MAX_CONTENT_BYTES && TEXT_EXTS.has(ext)) {
    try { content = fs.readFileSync(newPath, 'utf8').slice(0, MAX_CONTENT_BYTES) } catch {}
  }
  q.insertFile.run(newPath, name, ext, dir, stat.size, Math.floor(stat.mtimeMs), kind, content || null)
  const created = q.fileId.get(newPath)
  if (created && created.id) {
    q.ftsDelete.run(created.id)
    q.ftsInsert.run(created.id, name, newPath, content || '')
  }
  return { id: created ? created.id : 0, inserted: true }
}
function moveFiles(paths, targetDir) {
  const list = Array.isArray(paths) ? paths.slice(0, 500) : []
  if (!list.length) return { error: '没有选中文件' }
  const targetCheck = ensureTargetDirectory(targetDir, sources)
  if (targetCheck.error) return { error: targetCheck.error }
  const target = targetCheck.path
  const moved = []
  const skipped = []
  for (const item of list) {
    const file = resolvePath(item)
    if (!file) { skipped.push({ path: String(item), error: '路径不合法' }); continue }
    if (!insideRoot(file)) { skipped.push({ path: file, error: '不在已索引的工作区内' }); continue }
    if (isHubProgramPath(file) || isHubRoot(file)) { skipped.push({ path: file, error: '不能移动中枢自己的文件' }); continue }
    if (isFilesystemRoot(file)) { skipped.push({ path: file, error: '路径不合法' }); continue }
    const stat = statOrNull(file)
    if (!stat) { skipped.push({ path: file, error: '文件不存在' }); continue }
    if (!stat.isFile()) { skipped.push({ path: file, error: '只能移动文件（不是目录）' }); continue }
    if (path.dirname(file).toLowerCase() === target.toLowerCase()) { skipped.push({ path: file, error: '已经在目标目录里' }); continue }
    let dest
    try { dest = uniqueDestination(target, path.basename(file)) } catch (error) { skipped.push({ path: file, error: fmtError(error) }); continue }
    if (!insidePath(dest, sources)) { skipped.push({ path: file, error: '目标路径越界' }); continue }
    const renamed = safeRename(file, dest)
    if (renamed.error) { skipped.push({ path: file, error: renamed.error }); continue }
    let warning = ''
    let opId = 0
    try {
      const applied = transactional(() => {
        const changed = updateIndexPath(file, dest)
        const info = q.insertOp.run('move', file, dest, Date.now())
        return { changed, opId: Number(info.lastInsertRowid) }
      })
      opId = applied.opId
    } catch (error) {
      // The index write failed after the disk rename: put the file back so disk
      // and index never disagree. If the rollback itself fails, keep the file
      // where it is and let the caller know.
      const rollback = safeRename(dest, file)
      if (rollback.ok) {
        skipped.push({ path: file, error: '索引更新失败，文件已移回原处：' + fmtError(error) })
        continue
      }
      warning = '文件已移动，但索引/操作记录更新失败：' + fmtError(error) + '（回滚失败，可重建索引修复）'
    }
    const entry = { id: opId, from: file, to: dest }
    if (warning) entry.warning = warning
    moved.push(entry)
  }
  if (!moved.length) {
    const first = skipped[0]
    const detail = first ? `${path.basename(first.path) || first.path}：${first.error}` : '没有可移动的文件'
    return { error: '没有文件被移动（' + detail + '）', skipped: skipped.slice(0, 20) }
  }
  return { ok: true, moved, skipped: skipped.slice(0, 20) }
}
function renameFile(filePath, newName) {
  const file = resolvePath(filePath)
  if (!file) return { error: '缺少文件路径' }
  if (!insideRoot(file)) return { error: '文件不在索引的工作区内' }
  if (isHubProgramPath(file) || isHubRoot(file)) return { error: '不能重命名中枢自己的文件' }
  if (isFilesystemRoot(file)) return { error: '文件路径不合法' }
  const stat = statOrNull(file)
  if (!stat) return { error: '文件不存在' }
  if (!stat.isFile()) return { error: '只能重命名文件（不是目录）' }
  const name = String(newName == null ? '' : newName).trim()
  const problem = fileNameProblem(name)
  if (problem) return { error: problem }
  const current = path.basename(file)
  if (name === current) return { ok: true, unchanged: true }
  const dir = path.dirname(file)
  const dest = path.join(dir, name)
  if (!insidePath(dest, sources)) return { error: '目标路径越界' }
  const caseOnly = name.toLowerCase() === current.toLowerCase()
  if (!caseOnly && fs.existsSync(dest)) return { error: '目标文件名已存在，未覆盖任何文件' }
  let renamed
  if (caseOnly) {
    // Renaming only the letter case targets the same file, so the "exists" guard above would be wrong.
    try { fs.renameSync(file, dest); renamed = { ok: true } } catch (error) { renamed = { error: fmtError(error) } }
  } else {
    renamed = safeRename(file, dest)
  }
  if (renamed.error) return { error: '重命名失败：' + renamed.error }
  let warning = ''
  let opId = 0
  try {
    const applied = transactional(() => {
      const changed = updateIndexPath(file, dest)
      const info = q.insertOp.run('rename', file, dest, Date.now())
      return { changed, opId: Number(info.lastInsertRowid) }
    })
    opId = applied.opId
  } catch (error) {
    // Roll the rename back so disk and index stay consistent.
    let rollback
    if (caseOnly) {
      try { fs.renameSync(dest, file); rollback = { ok: true } } catch (rollbackError) { rollback = { error: fmtError(rollbackError) } }
    } else {
      rollback = safeRename(dest, file)
    }
    if (rollback.ok) return { error: '索引更新失败，文件名已恢复：' + fmtError(error) }
    warning = '文件已重命名，但索引/操作记录更新失败：' + fmtError(error) + '（回滚失败，可重建索引修复）'
  }
  const result = { ok: true, id: opId, from: file, to: dest }
  if (warning) result.warning = warning
  return result
}
function undoOperation(id) {
  const opId = Number(id)
  if (!Number.isInteger(opId) || opId <= 0) return { error: '操作 id 不合法' }
  const op = q.getOp.get(opId)
  if (!op) return { error: '操作不存在' }
  if (op.undone) return { error: '已经撤销过' }
  if (op.kind !== 'move' && op.kind !== 'rename') return { error: '这个操作不支持撤销' }
  const from = resolvePath(op.fromPath)
  const to = resolvePath(op.toPath)
  if (!from || !to) return { error: '操作记录不完整' }
  if (!insideRoot(from)) return { error: '原位置已不在索引的工作区内，无法撤销' }
  if (!insidePath(to, sources)) return { error: '文件当前位置已不在索引的工作区内，无法撤销' }
  if (isHubProgramPath(from) || isHubProgramPath(to) || isHubRoot(from) || isHubRoot(to)) return { error: '不能操作中枢自己的文件' }
  const toStat = statOrNull(to)
  if (!toStat) return { error: '文件已经不在移动后的位置，无法撤销（不会删除任何文件）' }
  if (!toStat.isFile()) return { error: '移动后的位置不是文件，无法撤销' }
  if (statOrNull(from)) return { error: '原位置已经有同名文件，不能覆盖' }
  const parent = path.dirname(from)
  if (!insideRoot(parent)) return { error: '原位置目录越界' }
  const createdDirs = []
  try {
    const parentStat = statOrNull(parent)
    if (parentStat && !parentStat.isDirectory()) return { error: '原位置的父路径不是目录，无法撤销' }
    if (!parentStat) createdDirs.push(...createDirsTracked(parent))
  } catch (error) {
    return { error: '无法恢复原目录：' + fmtError(error) }
  }
  const renamed = safeRename(to, from)
  if (renamed.error) {
    // Nothing was touched on disk. Only remove the empty directories we just created.
    for (const created of createdDirs) { try { fs.rmdirSync(created) } catch {} }
    return { error: '撤销失败，文件仍在原处：' + renamed.error }
  }
  let warning = ''
  try {
    transactional(() => {
      updateIndexPath(to, from)
      q.markOpUndone.run(op.id)
    })
  } catch (error) {
    // The undo rename already happened on disk but the index write failed:
    // move the file back to where it was so the operation can be retried.
    const rollback = safeRename(from, to)
    if (rollback.ok) {
      for (const created of createdDirs) { try { fs.rmdirSync(created) } catch {} }
      return { error: '撤销失败，文件已保持在移动后的位置：' + fmtError(error) }
    }
    warning = '文件已恢复，但索引更新失败且回滚失败：' + fmtError(error)
    try { q.markOpUndone.run(op.id) } catch {}
  }
  const result = { ok: true, restored: from, warning: warning || undefined }
  if (!warning) delete result.warning
  return result
}

// ── HTTP helpers ──────────────────────────────────────────────────────────
// Local-only guards: this server ships no authentication, so it must not be
// reachable through a non-loopback Host header, a remote page origin, or a
// non-JSON write request (CSRF / DNS-rebinding hardening).
function hostnameOfHostHeader(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? text.slice(1, end).toLowerCase() : ''
  }
  return text.split(':')[0].toLowerCase()
}
function isLocalHostHeader(req) {
  const host = hostnameOfHostHeader(req.headers.host)
  return !!host && LOCAL_HOSTS.has(host)
}
function originIsLocal(value) {
  if (value === undefined || value === null || value === '') return true
  const text = String(value)
  if (text === 'null') return false
  try { return LOCAL_HOSTS.has(new URL(text).hostname.toLowerCase()) } catch { return false }
}
function isSameOriginRequest(req) {
  return originIsLocal(req.headers.origin) && originIsLocal(req.headers.referer)
}
function isJsonWriteRequest(req) {
  const method = String(req.method || '').toUpperCase()
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return true
  const contentType = String(req.headers['content-type'] || '').toLowerCase()
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || !!req.headers['transfer-encoding']
  if (!contentType) return !hasBody
  return contentType.startsWith('application/json')
}
const BASE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
}
function json(res, code, data) {
  try {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(code, Object.assign({}, BASE_HEADERS, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-xinhu-hub': `${VERSION} ${DOMAIN}`,
    }))
    res.end(JSON.stringify(data))
  } catch {}
}
function fail(res, code, message) { json(res, code, { ok: false, error: message }) }
function readBody(req, options = {}) {
  const limit = Number(options.limit) || BODY_LIMIT
  const timeoutMs = Number(options.timeoutMs) || BODY_TIMEOUT_MS
  return new Promise((resolve) => {
    let data = ''
    let settled = false
    const timer = setTimeout(() => finish({ __bodyError: '读取请求体超时' }), timeoutMs)
    function finish(value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    try { req.setEncoding('utf8') } catch {}
    req.on('data', (chunk) => {
      if (settled) return
      data += chunk
      if (data.length > limit) {
        finish({ __bodyError: '请求体太大（上限 2 MB）' })
        try { req.destroy() } catch {}
      }
    })
    req.on('end', () => {
      if (settled) return
      if (!data.trim()) return finish({})
      try { finish(JSON.parse(data)) } catch { finish({ __bodyError: '请求体不是合法 JSON' }) }
    })
    req.on('error', () => finish({ __bodyError: '读取请求体失败' }))
    req.on('aborted', () => finish({ __bodyError: '请求被中断' }))
    req.on('close', () => { if (!settled) setImmediate(() => finish({ __bodyError: '请求被中断' })) })
  })
}
async function readJsonBody(req, res) {
  const body = await readBody(req)
  if (body && typeof body === 'object' && body.__bodyError) { fail(res, 400, String(body.__bodyError)); return null }
  if (!isPlainObject(body)) { fail(res, 400, '请求体必须是 JSON 对象'); return null }
  return body
}
function safePath(value) {
  const resolved = resolvePath(value)
  if (!resolved) return null
  return insideRoot(resolved) ? resolved : null
}
function statusPayload() {
  const row = q.count.get()
  let lastIndexedAt = 0
  try { lastIndexedAt = Number(q.getMeta.get('lastIndexedAt')?.value) || 0 } catch {}
  let backups = 0
  try { backups = fs.readdirSync(DB_BACKUP_DIR).filter((name) => name.endsWith('.sqlite')).length } catch {}
  return {
    ok: true, app: APP_NAME, version: VERSION, domain: DOMAIN, roots: sources, dataDir: DATA_DIR,
    isolation: {
      database: path.basename(DB_PATH),
      sources: path.basename(SOURCES_PATH),
      onboarding: path.basename(ONBOARDING_PATH),
      backupDir: path.relative(DATA_DIR, DB_BACKUP_DIR).split(path.sep).join('/'),
      backups,
    },
    indexing: { ...indexState }, files: row.n, bytes: row.bytes, lastIndexedAt,
    memories: q.countMemories.get().n, workspaces: workspaceList().length,
    bridge: { workspaceRoot: bridgeConfig.workspaceRoot, memoryDbPath: bridgeConfig.memoryDbPath, configSource: bridgeConfig.source },
    onboarding: onboardingState(), legacy: legacyInfo, uptimeSec: Math.floor(process.uptime()),
  }
}
function openExplorer(target, reveal) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', reveal ? ['/select,' + target] : [target], { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      child.unref()
      return
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [reveal ? path.dirname(target) : target], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
      return
    }
    const child = spawn('xdg-open', [reveal ? path.dirname(target) : target], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {}
}
function streamFile(res, file) {
  let stream
  try { stream = fs.createReadStream(file) } catch { try { res.destroy() } catch {}; return }
  stream.on('error', () => { try { res.destroy() } catch {} })
  res.on('close', () => { try { stream.destroy() } catch {} })
  stream.pipe(res)
}
function serveStatic(res, pathname) {
  let rel
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''))
  } catch { return fail(res, 400, '路径不合法') }
  if (!rel || rel.includes('\0')) return fail(res, 404, 'not found')
  const file = path.join(PUBLIC_DIR, rel)
  if (!pathInside(file, [PUBLIC_DIR])) return fail(res, 404, 'not found')
  const stat = statOrNull(file)
  if (!stat || !stat.isFile()) return fail(res, 404, 'not found')
  res.writeHead(200, Object.assign({}, BASE_HEADERS, {
    'content-type': MIME[extOf(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'content-length': stat.size,
    'x-xinhu-hub': `${VERSION} ${DOMAIN}`,
  }))
  streamFile(res, file)
}
function searchFiles({ text = '', type = '', sort = 'relevance', limit = 60 } = {}) {
  const started = Date.now()
  const qtext = String(text || '').trim()
  const max = Math.max(1, Math.min(100, Number(limit) || 60))
  const kind = TYPE_EXTS[type] ? type : ''
  const params = []
  let where = ''
  if (kind) { const exts = TYPE_EXTS[kind]; where += ` AND f.ext IN (${exts.map(() => '?').join(',')})`; params.push(...exts) }
  if (!qtext) {
    const rows = db.prepare(`SELECT f.id,f.path,f.name,f.ext,f.dir,f.size,f.mtime,f.kind FROM files f WHERE 1=1${where} ORDER BY f.mtime DESC LIMIT ?`).all(...params, max)
    return { rows: rows.map(rowOutFile), total: rows.length, tookMs: Date.now() - started, mode: 'recent' }
  }
  let rows = []
  let mode = 'fts'
  try {
    const terms = qtext.split(/\s+/).filter(Boolean).slice(0, 6).map((term) => term.replace(/["']/g, ''))
    const match = terms.map((term) => `"${term}"*`).join(' AND ')
    if (match) {
      rows = db.prepare(`SELECT f.id,f.path,f.name,f.ext,f.dir,f.size,f.mtime,f.kind, snippet(files_fts,2,'','','…',16) AS preview
        FROM files_fts JOIN files f ON f.id = files_fts.rowid WHERE files_fts MATCH ?${where}
        ORDER BY ${sort === 'recent' ? 'f.mtime DESC' : 'rank'} LIMIT ?`).all(match, ...params, max)
    }
  } catch {}
  if (!rows.length) {
    mode = 'like'
    const like = `%${qtext.replace(/[\\%_]/g, '\\$&')}%`
    rows = db.prepare(`SELECT f.id,f.path,f.name,f.ext,f.dir,f.size,f.mtime,f.kind, CASE WHEN f.content IS NULL THEN '' ELSE substr(f.content,1,240) END AS preview
      FROM files f WHERE (f.name LIKE ? ESCAPE '\\' OR f.path LIKE ? ESCAPE '\\' OR f.content LIKE ? ESCAPE '\\')${where}
      ORDER BY f.mtime DESC LIMIT ?`).all(like, like, like, ...params, max)
  }
  return { rows: rows.map((row) => ({ ...rowOutFile(row), preview: row.preview ? String(row.preview).replace(/\s+/g, ' ').trim().slice(0, 240) : '' })), total: rows.length, tookMs: Date.now() - started, mode, query: qtext }
}

// ── HTTP server ───────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  try {
    res.on('error', () => {})
    if (!isLocalHostHeader(req)) return fail(res, 403, '只允许通过本机地址访问')
    if (!isSameOriginRequest(req)) return fail(res, 403, '只接受本机页面发起的请求')
    if (!isJsonWriteRequest(req)) return fail(res, 415, 'POST 请求需要 content-type: application/json')
    let url
    try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch { return fail(res, 400, '请求地址不合法') }
    const p = url.pathname
    if (p === '/api/status' && req.method === 'GET') return json(res, 200, statusPayload())
    if (p === '/api/stats' && req.method === 'GET') {
      const kinds = db.prepare('SELECT kind,count(*) AS n,coalesce(sum(size),0) AS bytes FROM files GROUP BY kind ORDER BY n DESC').all()
      const total = q.count.get()
      return json(res, 200, { ok: true, total: total.n, bytes: total.bytes, kinds, roots: sources, memories: q.countMemories.get().n })
    }
    if (p === '/api/recent' && req.method === 'GET') {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30))
      return json(res, 200, { ok: true, rows: q.recent.all(limit).map(rowOutFile) })
    }
    if (p === '/api/search' && req.method === 'GET') {
      let result
      try {
        result = searchFiles({ text: url.searchParams.get('q') || '', type: url.searchParams.get('type') || '', sort: url.searchParams.get('sort') || 'relevance', limit: url.searchParams.get('limit') || 60 })
      } catch (error) { return fail(res, 500, '搜索失败：' + fmtError(error)) }
      return json(res, 200, { ok: true, ...result })
    }
    if (p === '/api/file' && req.method === 'GET') {
      const file = safePath(url.searchParams.get('path'))
      if (!file) return fail(res, 403, '路径不在索引范围内')
      try {
        const stat = await fsp.stat(file)
        if (!stat.isFile()) return fail(res, 404, '不是文件')
        const ext = extOf(file), kind = kindOf(ext)
        // Only plain-text extensions are previewed as text. PDFs, Office files,
        // images, media and archives always go through /api/raw (never as text).
        if (!TEXT_EXTS.has(ext)) {
          return json(res, 200, { ok: true, kind, path: file, name: path.basename(file), size: stat.size, mtime: stat.mtimeMs, rawUrl: '/api/raw?path=' + encodeURIComponent(file) })
        }
        const preview = readPreviewText(file, stat) // bounded read: never loads a huge file into memory
        return json(res, 200, { ok: true, kind, path: file, name: path.basename(file), ext, size: stat.size, mtime: stat.mtimeMs, text: preview.text, truncated: preview.truncated })
      } catch (error) { return fail(res, 404, fmtError(error)) }
    }
    if (p === '/api/raw' && req.method === 'GET') {
      const file = safePath(url.searchParams.get('path'))
      if (!file) return fail(res, 403, '路径不在索引范围内')
      const stat = statOrNull(file)
      if (!stat || !stat.isFile()) return fail(res, 404, 'not found')
      const ext = extOf(file)
      const disposition = RAW_ATTACHMENT_EXTS.has(ext)
        ? `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`
        : 'inline'
      res.writeHead(200, Object.assign({}, BASE_HEADERS, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': stat.size,
        'content-disposition': disposition,
      }))
      streamFile(res, file)
      return
    }
    if (p === '/api/sources' && req.method === 'GET') return json(res, 200, { ok: true, roots: sources })
    if (p === '/api/sources' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const added = addSourceRoot(body.path)
      if (added.error) return fail(res, 400, added.error)
      if (added.added && onboardingState().done && !indexState.running) {
        runIndex({ full: false }).catch((error) => console.error('[XINHU Hub] 增量索引失败:', fmtError(error)))
      }
      return json(res, 200, { ok: true, roots: sources, added: added.added })
    }
    if (p === '/api/index/start' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      if (indexState.running) return json(res, 409, { ok: false, error: '正在索引中' })
      if (!sources.length) return fail(res, 400, '还没有工作区：先添加要索引的目录')
      runIndex({ full: body.full === true }).catch((error) => {
        console.error('[XINHU Hub] 索引失败:', fmtError(error))
        indexState.running = false
        indexState.error = fmtError(error)
        indexState.phase = 'error'
      })
      return json(res, 202, { ok: true })
    }
    if (p === '/api/open' || p === '/api/reveal') {
      if (req.method !== 'POST') return fail(res, 405, 'POST only')
      const body = await readJsonBody(req, res)
      if (!body) return
      const file = safePath(body.path)
      if (!file) return fail(res, 403, '路径不在索引范围内')
      if (!fs.existsSync(file)) return fail(res, 404, '路径不存在')
      openExplorer(file, p === '/api/reveal')
      return json(res, 200, { ok: true })
    }
    if (p === '/api/workspaces' && req.method === 'GET') return json(res, 200, { ok: true, rows: workspaceList(), roots: sources })
    if (p === '/api/workspaces/detect' && req.method === 'GET') {
      let rows = []
      try { rows = detectWorkspaceCandidates() } catch (error) { return fail(res, 500, '探测工作区失败：' + fmtError(error)) }
      return json(res, 200, { ok: true, rows })
    }
    if (p === '/api/workspaces' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      if (body.remove !== undefined && body.remove !== null && body.remove !== '') {
        const removed = removeSourceRoot(body.remove)
        if (removed.error) return fail(res, 400, removed.error)
        return json(res, 200, { ok: true, rows: workspaceList(), roots: sources, removedFiles: removed.removedFiles })
      }
      const added = addSourceRoot(body.path)
      if (added.error) return fail(res, 400, added.error)
      if (added.added && onboardingState().done && !indexState.running) {
        runIndex({ full: false }).catch((error) => console.error('[XINHU Hub] 增量索引失败:', fmtError(error)))
      }
      return json(res, 200, { ok: true, rows: workspaceList(), roots: sources, added: added.added })
    }
    if (p === '/api/onboarding' && req.method === 'GET') return json(res, 200, { ok: true, ...onboardingState() })
    if (p === '/api/onboarding' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const done = body.done === undefined ? true : body.done === true
      let state
      try { state = saveOnboarding({ done }) } catch (error) { return fail(res, 500, '保存引导状态失败：' + fmtError(error)) }
      if (state.done) {
        // Fresh install + "skip" (or an old UI that sends no flag): only now do
        // the default roots get used and persisted. A selected workspace list is
        // never extended with defaults.
        if (!sources.length && body.useDefaultRoots !== false) {
          try { sources = saveSources(defaultSources()); syncWorkspaceRows() } catch (error) { console.error('[XINHU Hub] 默认工作区写入失败:', fmtError(error)) }
        }
        if (sources.length && !indexState.running) {
          setTimeout(() => {
            runIndex({ full: q.count.get().n === 0 }).catch((error) => {
              console.error('[XINHU Hub] 引导后索引失败:', fmtError(error))
              indexState.running = false
              indexState.error = fmtError(error)
              indexState.phase = 'error'
            })
          }, 150)
        }
      }
      return json(res, 200, { ok: true, ...state, roots: sources })
    }
    if (p === '/api/memory' && req.method === 'GET') {
      return json(res, 200, { ok: true, rows: searchMemories(url.searchParams.get('q') || '', url.searchParams.get('limit') || 80), total: q.countMemories.get().n })
    }
    if (p === '/api/memory' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      if (body.delete !== undefined && body.delete !== null && body.delete !== '') {
        const result = deleteMemory(Number(body.delete))
        return result.error ? fail(res, 400, result.error) : json(res, 200, result)
      }
      if (body.id !== undefined && body.id !== null && body.id !== '') {
        const result = updateMemory(Number(body.id), body)
        return result.error ? fail(res, 400, result.error) : json(res, 200, result)
      }
      let id
      try { id = addMemory({ title: body.title, content: body.content, tags: body.tags, source: 'manual', kind: body.kind || 'note' }) } catch (error) { return fail(res, 500, '保存记忆失败：' + fmtError(error)) }
      if (!id) return fail(res, 400, '内容为空')
      return json(res, 200, { ok: true, memory: memoryOut(q.memoryById.get(id)) })
    }
    if (p === '/api/memory/import' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      let result
      try { result = await importMemoryPath(body.path, { source: 'import', locked: 0 }) } catch (error) { return fail(res, 500, '导入失败：' + fmtError(error)) }
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/memory/import-legacy' && req.method === 'POST') {
      if (!legacyInfo.found) return fail(res, 400, '没有检测到旧版资料')
      try { return json(res, 200, importLegacyMemories()) } catch (error) { return fail(res, 500, '导入旧版资料失败：' + fmtError(error)) }
    }
    if (p === '/api/bridge/status' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        version: VERSION,
        domain: DOMAIN,
        configSource: bridgeConfig.source,
        workspaceRoot: bridgeConfig.workspaceRoot,
        recentDays: bridgeConfig.recentDays,
        maxWorkspaces: bridgeConfig.maxWorkspaces,
        memory: bridgeMemoryStatus(),
        workspaces: bridgeWorkspaceList({ recentOnly: true }),
        capabilities: ['recent-workspaces', 'route', 'shared-memory-recall', 'import-memory', 'remember-shared', 'read-file', 'open'],
      })
    }
    if (p === '/api/bridge/workspaces' && req.method === 'GET') {
      const recentOnly = url.searchParams.get('all') !== '1'
      return json(res, 200, { ok: true, rows: bridgeWorkspaceList({ recentOnly, max: recentOnly ? 0 : 50 }) })
    }
    if (p === '/api/bridge/route' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      return json(res, 200, bridgeRoute(body.instruction))
    }
    if (p === '/api/bridge/recall' && req.method === 'GET') {
      try {
        const rows = bridgeRecall({
          q: url.searchParams.get('q') || '',
          date: url.searchParams.get('date') || '',
          limit: url.searchParams.get('limit') || 20,
          includeQQ: url.searchParams.get('includeQQ') === '1',
        })
        const touches = bridgeTouchMap(rows.map((row) => row.id))
        rows.forEach((row) => {
          const touch = touches[row.id] || {}
          row.hits = touch.hits || 0
          row.lastHitAt = touch.lastHitAt || 0
        })
        return json(res, 200, { ok: true, rows, memory: bridgeMemoryStatus() })
      } catch (error) { return fail(res, 503, '共用记忆不可用：' + fmtError(error)) }
    }
    if (p === '/api/bridge/touch' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = bridgeTouch(body.ids)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/bridge/import-memory' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      try { return json(res, 200, bridgeImportMemory(body.ids)) } catch (error) { return fail(res, 400, fmtError(error)) }
    }
    if (p === '/api/bridge/remember' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = bridgeRemember({ title: body.title, content: body.content, kind: body.kind })
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/bridge/read' && req.method === 'GET') {
      const result = bridgeReadFile(url.searchParams.get('path'))
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/bridge/open' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const target = path.resolve(String(body.path || ''))
      if (!bridgeWorkspaceAllowed(target)) return fail(res, 403, '路径不在互通范围内')
      if (!fs.existsSync(target)) return fail(res, 404, '路径不存在')
      openExplorer(target, false)
      return json(res, 200, { ok: true })
    }
    if (p === '/api/chat' && req.method === 'GET') {
      return json(res, 200, { ok: true, config: chatPublicConfig(), messages: chatMessages(120) })
    }
    if (p === '/api/chat/config' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const saved = saveChatConfig(body)
      return saved.error ? fail(res, 400, saved.error) : json(res, 200, { ok: true, config: saved.config })
    }
    if (p === '/api/chat/test' && req.method === 'POST') {
      const config = chatConfigForRequest()
      if (!config) return fail(res, 400, '还没有配置模型 API Key')
      try {
        const reply = await chatModelCall(config, [{ role: 'user', content: '连通性测试，只回复两个字：可以' }], { maxTokens: 20, timeoutMs: 30000 })
        return json(res, 200, { ok: true, reply, model: config.model })
      } catch (error) { return fail(res, 502, fmtError(error)) }
    }
    if (p === '/api/chat/send' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      let result
      try { result = await chatSend(body.message) } catch (error) { return fail(res, 500, '聊天失败：' + fmtError(error)) }
      if (result.code === 'CHAT_NOT_CONFIGURED') return fail(res, 400, result.error)
      if (result.code === 'CHAT_MODEL_ERROR') return json(res, 502, { ok: false, code: result.code, error: result.error, user: result.user })
      return json(res, 200, result)
    }
    if (p === '/api/chat/clear' && req.method === 'POST') {
      const result = chatClear()
      return result.error ? fail(res, 500, result.error) : json(res, 200, result)
    }
    if (p === '/api/papers' && req.method === 'GET') {
      return json(res, 200, { ok: true, papers: paperList() })
    }
    if (p === '/api/papers/import' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = await importPaper(body.path)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/papers/pick' && req.method === 'POST') {
      const result = await pickPaperFile()
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/papers/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = paperDelete(body.id)
      return result.error ? fail(res, 404, result.error) : json(res, 200, result)
    }
    if (p === '/api/papers/search' && req.method === 'GET') {
      const q = url.searchParams.get('q') || ''
      const limit = Number(url.searchParams.get('limit')) || 12
      return json(res, 200, { ok: true, hits: paperSearch(q, limit) })
    }
    if (p === '/api/novel' && req.method === 'GET') {
      return json(res, 200, { ok: true, projects: novelProjects(), active: activeNovelProject() })
    }
    if (p === '/api/novel/project' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = saveNovelProject(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/project/active' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = activateNovelProject(body.id)
      return result.error ? fail(res, 404, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/project/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = deleteNovelProject(body.id)
      return result.error ? fail(res, 404, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/chapters' && req.method === 'GET') {
      return json(res, 200, { ok: true, chapters: novelChapters(url.searchParams.get('projectId')) })
    }
    if (p === '/api/novel/chapters/import' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = await importNovelChapter(body.projectId, body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/chapters/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = deleteNovelChapter(body.projectId, body.id)
      return result.error ? fail(res, 404, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/search' && req.method === 'GET') {
      const projectId = url.searchParams.get('projectId')
      const q = url.searchParams.get('q') || ''
      const limit = Number(url.searchParams.get('limit')) || 20
      return json(res, 200, { ok: true, hits: novelSearch(projectId, q, limit) })
    }
    if (p === '/api/novel/characters' && req.method === 'GET') {
      return json(res, 200, { ok: true, characters: novelCharacters(url.searchParams.get('projectId')) })
    }
    if (p === '/api/novel/characters/save' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = saveNovelCharacter(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/characters/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = deleteNovelCharacter(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/timeline' && req.method === 'GET') {
      return json(res, 200, { ok: true, timeline: novelTimeline(url.searchParams.get('projectId')) })
    }
    if (p === '/api/novel/timeline/save' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = saveNovelTimeline(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/timeline/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = deleteNovelTimeline(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/threads' && req.method === 'GET') {
      return json(res, 200, { ok: true, threads: novelThreads(url.searchParams.get('projectId')) })
    }
    if (p === '/api/novel/threads/save' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = saveNovelThread(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/threads/delete' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = deleteNovelThread(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/novel/check' && req.method === 'GET') {
      const result = novelConsistency(url.searchParams.get('projectId'))
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/thread/workspaces' && req.method === 'GET') {
      return json(res, 200, { ok: true, workspaces: threadWorkspaces() })
    }
    if (p === '/api/thread/context' && req.method === 'GET') {
      return json(res, 200, threadContext(url.searchParams.get('workspace') || '', {
        limit: Number(url.searchParams.get('limit')) || 8,
        maxChars: Number(url.searchParams.get('maxChars')) || 900,
      }))
    }
    if (p === '/api/thread/search' && req.method === 'GET') {
      return json(res, 200, { ok: true, hits: threadSearch(url.searchParams.get('workspace') || '', url.searchParams.get('q') || '', Number(url.searchParams.get('limit')) || 10) })
    }
    if (p === '/api/thread/append' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = threadAppend(body)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/thread/clear' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      const result = threadClear(body.workspace)
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/organize/suggestions' && req.method === 'GET') {
      try { return json(res, 200, organizeSuggestions()) } catch (error) { return fail(res, 500, '读取整理建议失败：' + fmtError(error)) }
    }
    if (p === '/api/organize/move' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      let result
      try { result = moveFiles(body.paths, body.targetDir) } catch (error) { return fail(res, 500, '移动失败：' + fmtError(error)) }
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/organize/rename' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      let result
      try { result = renameFile(body.path, body.name) } catch (error) { return fail(res, 500, '重命名失败：' + fmtError(error)) }
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/organize/undo' && req.method === 'POST') {
      const body = await readJsonBody(req, res)
      if (!body) return
      let result
      try { result = undoOperation(body.id) } catch (error) { return fail(res, 500, '撤销失败：' + fmtError(error)) }
      return result.error ? fail(res, 400, result.error) : json(res, 200, result)
    }
    if (p === '/api/organize/ops' && req.method === 'GET') return json(res, 200, { ok: true, rows: q.recentOps.all().map((row) => ({ ...row, undone: !!row.undone })) })
    if (p.startsWith('/api/')) return fail(res, 404, '接口不存在')
    return serveStatic(res, p)
  } catch (error) {
    console.error('[XINHU Hub] 请求处理失败:', fmtError(error))
    return fail(res, 500, fmtError(error))
  }
})
server.headersTimeout = 20000
server.requestTimeout = 120000
server.keepAliveTimeout = 5000

function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError); server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}
async function main() {
  let port = PORT_START
  let ok = false
  for (let i = 0; i < 20; i++) {
    try { await listen(port); ok = true; break } catch (error) {
      if (error && error.code === 'EADDRINUSE') { port += 1; continue }
      throw error
    }
  }
  if (!ok) throw new Error('没有可用端口')
  server.on('error', (error) => console.error('[XINHU Hub] 服务错误:', fmtError(error)))
  const url = `http://127.0.0.1:${port}/`
  console.log('')
  console.log(`  ${APP_NAME} v${VERSION}`)
  console.log(`  ${DOMAIN}`)
  console.log(`  ${url}`)
  console.log(`  数据: ${DATA_DIR}`)
  console.log(`  索引范围: ${sources.length ? sources.join(' & ') : '(还没有工作区)'}`)
  console.log(`  模式: ${legacyInfo.found ? '兼容保留旧资料（只读）' : '纯净核心版（不含海拉/预设）'}`)
  console.log('')
  if (process.env.XINHU_HUB_NO_AUTO_INDEX !== '1' && onboardingState().done && sources.length) {
    const first = q.count.get().n === 0
    setTimeout(function () {
      runIndex({ full: first }).catch((error) => {
        indexState.error = fmtError(error)
        indexState.phase = 'error'
        indexState.running = false
      })
    }, 1200)
  }
  if (process.platform === 'win32' && process.env.XINHU_HUB_NO_BROWSER !== '1') {
    try {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      child.unref()
    } catch {}
  }
}
function shutdown() {
  try { commitWrite(true) } catch {}
  try { db.close() } catch {}
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
if (process.platform === 'win32') process.on('SIGBREAK', shutdown)
process.on('unhandledRejection', (reason) => { console.error('[XINHU Hub] 未处理的异步错误:', fmtError(reason)) })
process.on('uncaughtException', (error) => {
  console.error('[XINHU Hub] 未捕获异常:', error && error.stack ? String(error.stack).slice(0, 4000) : fmtError(error))
  try { commitWrite(true) } catch {}
})
main().catch((error) => { console.error('[XINHU Hub] 启动失败:', error); process.exit(1) })

#!/usr/bin/env node
/**
 * XINHU 数字中枢 v0.9.24 · 离线自检脚本（零第三方依赖）
 *
 * 设计原则：不碰真实工作区。
 * - 把整个包复制到临时目录（默认 C:\arc-town-run\hub-selftest-*），只在副本里启动服务；
 * - 服务端口从 4822 起找空闲端口，仅监听 127.0.0.1；
 * - 测试夹具都建在临时目录里，并把副本的 data/sources-v0922.json 预置成夹具路径，
 *   因此不会去索引 默认工作区、桌面、文档、下载；
 * - 旧部署兼容场景使用另一份临时副本和假的海拉资料，逐文件做 sha256 前后对比；
 * - 打包检查只在临时目录里生成候选 zip，不覆盖正式发布包。
 *
 * 用法：
 *   node tests/selftest.mjs                # 全量自检（推荐）
 *   node tests/selftest.mjs --keep         # 保留临时目录（排查用）
 *   node tests/selftest.mjs --no-zip       # 跳过打包/zip 检查
 *   node tests/selftest.mjs --zip-only <zip 路径>   # 只校验一个现成 zip
 *   node tests/selftest.mjs --port 4822 --base C:\arc-town-run
 *
 * 退出码：0 = 全部通过；1 = 有失败项。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')
const PKG_NAME = 'XINHU-Hub-0.9.24'
const VERSION = '0.9.24'
const MAGIC = 'XINHU-SELFTEST-MAGIC-0922'
const REPORT_NAME = 'selftest-report.txt'

const opts = parseArgs(process.argv.slice(2))

const summary = { pass: 0, fail: 0, tests: [] }
const activeServers = []
let TEMP_ROOT = ''
let logPath = ''
let fresh = null
let legacy = null
let freshExpectedFiles = 0
let snapshotHashes = {}
let snapshotFiles = []
const legacyHashes = {}
let legacyTracked = []
let legacyLockedId = 0
let producedZip = ''

// ── 小工具 ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {
    keep: false,
    zip: true,
    port: 4822,
    base: process.env.XINHU_SELFTEST_BASE || '',
    zipOnly: '',
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--keep') out.keep = true
    else if (arg === '--no-zip') out.zip = false
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--port') out.port = Number(argv[++i]) || 4822
    else if (arg === '--base') out.base = argv[++i] || ''
    else if (arg === '--zip-only') { out.zipOnly = argv[++i] || ''; out.zip = false }
    else throw new Error(`未知参数：${arg}（--help 查看用法）`)
  }
  if (!Number.isFinite(out.port) || out.port < 1024 || out.port > 65000) out.port = 4822
  return out
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
function lower(value) { return String(value || '').toLowerCase() }
function nowStamp() {
  const d = new Date()
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function log(line = '') {
  const text = String(line)
  console.log(text)
  try { if (logPath) fs.appendFileSync(logPath, text + '\r\n', 'utf8') } catch {}
}
function section(title) {
  log('')
  log(`== ${title} ==`)
}
async function writeFileP(file, content) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, content, 'utf8')
}
async function writeBufP(file, buffer) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, buffer)
}
async function readJsonP(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'))
}
async function walkFiles(root) {
  const out = []
  const stack = [{ dir: root }]
  while (stack.length) {
    const { dir } = stack.pop()
    let entries = []
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push({ dir: full })
      else if (entry.isFile()) out.push(full)
    }
  }
  return out
}
function findPowerShell() {
  const candidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
  ]
  for (const candidate of candidates) {
    try { if (candidate === 'powershell.exe' || fs.existsSync(candidate)) return candidate } catch {}
  }
  return 'powershell.exe'
}
async function runProcess(exe, args, capturePath, { timeoutMs = 120000 } = {}) {
  const fd = fs.openSync(capturePath, 'w')
  let child
  try {
    child = spawn(exe, args, { stdio: ['ignore', fd, fd], windowsHide: true })
  } finally {
    fs.closeSync(fd)
  }
  const timer = setTimeout(() => { try { child.kill() } catch {} }, timeoutMs)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  clearTimeout(timer)
  return code
}

// ── 测试框架 ──────────────────────────────────────────────────────────────
async function t(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    summary.pass++
    summary.tests.push({ name, ok: true, detail: detail || '', ms: Date.now() - started })
    log(`PASS  ${name}${detail ? '  · ' + detail : ''}`)
    return true
  } catch (error) {
    summary.fail++
    const message = error && error.message ? error.message : String(error)
    summary.tests.push({ name, ok: false, error: message, stack: error && error.stack ? String(error.stack) : '', ms: Date.now() - started })
    log(`FAIL  ${name}  · ${message}`)
    return false
  }
}

async function waitFor(fn, { timeout = 30000, interval = 150, label = '条件' } = {}) {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < timeout) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      if (error && error.fatal) throw error
      lastError = error
    }
    await delay(interval)
  }
  throw new Error(`${label} 超时（${timeout}ms）${lastError ? '：' + lastError.message : ''}`)
}

function readLogTail(file, max = 12000) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return text.length > max ? text.slice(-max) : text
  } catch { return '' }
}

// ── HTTP 客户端 ───────────────────────────────────────────────────────────
async function request(base, pathname, { method = 'GET', body, timeout = 20000 } = {}) {
  const init = { method, signal: AbortSignal.timeout(timeout) }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const response = await fetch(base + pathname, init)
  const raw = await response.text()
  let data = raw
  try { data = JSON.parse(raw) } catch {}
  return { status: response.status, data, text: raw }
}
async function apiGet(base, pathname) { return request(base, pathname) }
async function apiPost(base, pathname, body) { return request(base, pathname, { method: 'POST', body: body || {} }) }

async function statusOf(base) {
  const r = await apiGet(base, '/api/status')
  assert(r.status === 200 && r.data && r.data.ok !== false, `GET /api/status 返回 ${r.status}`)
  return r.data
}
async function memoryTotal(base) {
  const r = await apiGet(base, '/api/memory?limit=1')
  assert(r.status === 200, `GET /api/memory 返回 ${r.status}`)
  return Number(r.data.total) || 0
}

// 直接用 socket 发原始 HTTP 请求，用于测畸形 URI / Host 头等 fetch 会拒绝的场景。
function rawHttpRequest(port, requestText, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const socket = net.connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      try { socket.destroy() } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'))
    }, timeoutMs)
    socket.on('connect', () => { try { socket.write(requestText) } catch {} })
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    socket.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    socket.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    socket.on('error', (error) => {
      clearTimeout(timer)
      if (chunks.length) resolve(Buffer.concat(chunks).toString('utf8'))
      else reject(error)
    })
  })
}
function httpStatusLine(responseText) {
  const match = String(responseText).match(/^HTTP\/1\.[01] (\d{3})/)
  return match ? Number(match[1]) : 0
}

// ── 端口与进程 ────────────────────────────────────────────────────────────
function findFreePort(startPort, attempts = 60) {
  return new Promise((resolve, reject) => {
    let port = startPort
    let left = attempts
    const tryNext = () => {
      if (left-- <= 0) return reject(new Error('找不到可用端口'))
      const probe = net.createServer()
      probe.unref()
      probe.once('error', () => {
        try { probe.close() } catch {}
        port += 1
        tryNext()
      })
      probe.listen(port, '127.0.0.1', () => {
        const found = probe.address().port
        probe.close(() => resolve(found))
      })
    }
    tryNext()
  })
}

async function startServer(copyRoot, preferredPort, tag, extraEnv = {}) {
  const preferred = await findFreePort(preferredPort)
  const serverLog = path.join(TEMP_ROOT, `server-${tag}.log`)
  const fd = fs.openSync(serverLog, 'w')
  let child
  try {
    child = spawn(process.execPath, [path.join(copyRoot, 'app', 'server.mjs')], {
      cwd: copyRoot,
      env: {
        ...process.env,
        ...extraEnv,
        XINHU_HUB_PORT: String(preferred),
        XINHU_HUB_NO_BROWSER: '1',
        NODE_NO_WARNINGS: '1',
      },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    })
  } finally {
    fs.closeSync(fd)
  }
  const entry = { child, logPath: serverLog, tag, root: copyRoot, port: 0, base: '', status: null, exited: false }
  activeServers.push(entry)
  child.once('exit', () => { entry.exited = true })
  child.once('close', () => { entry.exited = true })
  try {
    entry.port = await waitFor(() => {
      if (child.exitCode !== null) {
        const fatal = new Error(`服务进程提前退出（exit=${child.exitCode}）`)
        fatal.fatal = true
        throw fatal
      }
      const hit = readLogTail(serverLog, 40000).match(/http:\/\/127\.0\.0\.1:(\d+)\//)
      return hit ? Number(hit[1]) : null
    }, { timeout: 25000, interval: 100, label: '服务启动' })
  } catch (error) {
    throw new Error(`${error.message}\n--- ${tag} 服务日志 ---\n${readLogTail(serverLog)}`)
  }
  entry.base = `http://127.0.0.1:${entry.port}`
  entry.status = await waitFor(async () => {
    if (child.exitCode !== null) return null
    const r = await request(entry.base, '/api/status').catch(() => null)
    return r && r.status === 200 && r.data ? r.data : null
  }, { timeout: 15000, interval: 150, label: '/api/status 就绪' })
  return entry
}

async function stopServer(server) {
  if (!server || !server.child) return
  const { child } = server
  if (!server.exited) {
    try { child.kill() } catch {}
    const exited = await Promise.race([
      new Promise((resolve) => {
        if (server.exited) return resolve(true)
        child.once('exit', () => resolve(true))
        child.once('close', () => resolve(true))
      }),
      delay(5000).then(() => false),
    ])
    if (!exited && child.pid) {
      try { spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
      await Promise.race([
        new Promise((resolve) => {
          if (server.exited) return resolve(true)
          child.once('exit', () => resolve(true))
          child.once('close', () => resolve(true))
        }),
        delay(3000).then(() => false),
      ])
    }
    if (server.exited) { try { child.removeAllListeners('exit') } catch {} }
    server.exited = server.exited || child.exitCode !== null || child.signalCode !== null
  }
  const index = activeServers.indexOf(server)
  if (index >= 0) activeServers.splice(index, 1)
}

function installCleanup() {
  const cleanup = () => {
    for (const server of activeServers.slice()) {
      try { server.child.kill() } catch {}
    }
  }
  process.on('exit', cleanup)
  process.on('SIGINT', () => { cleanup(); process.exit(130) })
  process.on('SIGTERM', () => { cleanup(); process.exit(143) })
}

// ── zip 读取（纯 Node，支持 deflate/stored）── ────────────────────────────
function readZip(zipPath) {
  const buf = fs.readFileSync(zipPath)
  let eocd = -1
  const minPos = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到 EOCD）')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = []
  let cursor = cdOffset
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('zip 中央目录损坏 @' + cursor)
    }
    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localOffset = buf.readUInt32LE(cursor + 42)
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    entries.push({ name, flags, method, compSize, uncompSize, localOffset })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return { buf, entries }
}

function readZipEntry(zip, entry) {
  const { buf } = zip
  const lo = entry.localOffset
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error(`zip 本地头损坏：${entry.name}`)
  const nameLen = buf.readUInt16LE(lo + 26)
  const extraLen = buf.readUInt16LE(lo + 28)
  const start = lo + 30 + nameLen + extraLen
  const compressed = buf.subarray(start, start + entry.compSize)
  if (entry.method === 0) return Buffer.from(compressed)
  if (entry.method === 8) return zlib.inflateRawSync(compressed)
  throw new Error(`zip 压缩方法不支持：${entry.method}（${entry.name}）`)
}

const REQUIRED_ZIP_FILES = [
  'README.md',
  'package.json',
  'LICENSE',
  'app/server.mjs',
  'app/public/index.html',
  'app/public/favicon.svg',
  'tests/selftest.mjs',
  'tests/build-package.ps1',
]
const ZIP_BAD_PATTERNS = [
  { re: /(^|\/)data\//, note: '运行时 data/ 目录' },
  { re: /(^|\/)node_modules\//, note: 'node_modules' },
  { re: /(^|\/)\.git\//, note: '.git' },
  { re: /\.(sqlite|sqlite3|db|db-wal|db-shm)$/i, note: '数据库文件' },
  { re: /\.(zip|7z|rar|log|tmp|bak)$/i, note: '压缩包/日志/临时文件' },
  { re: /(^|\/)(Thumbs\.db|\.DS_Store)$/i, note: '系统垃圾文件' },
]

function verifyZipAgainstPackage(zipPath, sourceRoot) {
  assert(fs.existsSync(zipPath), `zip 不存在：${zipPath}`)
  const zip = readZip(zipPath)
  const names = zip.entries.map((entry) => entry.name)
  assert(names.length >= 10, `zip 条目太少（${names.length}）`)
  const duplicate = names.find((name, index) => names.indexOf(name) !== index)
  assert(!duplicate, `zip 有重复条目：${duplicate}`)

  const prefix = PKG_NAME + '/'
  const outside = names.filter((name) => !name.startsWith(prefix))
  assert(outside.length === 0, `zip 顶层目录不统一：${outside.slice(0, 3).join(', ')}`)

  for (const rel of REQUIRED_ZIP_FILES) {
    assert(names.includes(prefix + rel), `zip 缺少必需文件：${rel}`)
  }
  const cmdFiles = names.filter((name) => /\.cmd$/i.test(name))
  assert(cmdFiles.length >= 2, 'zip 缺少启动 .cmd 脚本')

  const bad = []
  for (const name of names) {
    for (const rule of ZIP_BAD_PATTERNS) {
      if (rule.re.test(name)) { bad.push(`${name}（${rule.note}）`); break }
    }
  }
  assert(bad.length === 0, 'zip 含不应发布的文件：' + bad.slice(0, 5).join('；'))

  const entryByName = new Map(zip.entries.map((entry) => [entry.name, entry]))
  const pkgText = readZipEntry(zip, entryByName.get(prefix + 'package.json')).toString('utf8')
  const pkgJson = JSON.parse(pkgText)
  assert(pkgJson.version === VERSION, `zip 内 package.json 版本为 ${pkgJson.version}`)
  const readmeText = readZipEntry(zip, entryByName.get(prefix + 'README.md')).toString('utf8')
  assert(readmeText.includes('v' + VERSION), `zip 内 README 未标注 v${VERSION}`)

  // 内容一致性：zip 内关键文件必须与当前包目录逐字节一致（防止打进旧快照）
  const checksumTargets = ['app/server.mjs', 'app/public/index.html', 'README.md', 'package.json']
  for (const rel of checksumTargets) {
    const entry = entryByName.get(prefix + rel)
    if (!entry) continue
    if (!fs.existsSync(path.join(sourceRoot, rel))) continue
    const inZip = crypto.createHash('sha256').update(readZipEntry(zip, entry)).digest('hex')
    const onDisk = sha256File(path.join(sourceRoot, rel))
    assert(inZip === onDisk, `zip 内 ${rel} 与当前包目录不一致（可能是旧快照）`)
  }

  const totalBytes = zip.entries.reduce((sum, entry) => sum + entry.uncompSize, 0)
  return { count: names.length, bytes: totalBytes, names }
}

// ── 包复制与夹具 ──────────────────────────────────────────────────────────
const COPY_EXCLUDES_TOP = new Set(['data', 'node_modules', '.git', '.svn', 'dist', 'build', '.cache', 'tests'])

async function copyPackage(destRoot) {
  const copied = []
  async function walk(relDir) {
    const absDir = path.join(PKG_ROOT, relDir)
    const entries = await fsp.readdir(absDir, { withFileTypes: true })
    for (const entry of entries) {
      const rel = relDir ? path.join(relDir, entry.name) : entry.name
      if (entry.isDirectory()) {
        if (relDir === '' && COPY_EXCLUDES_TOP.has(entry.name)) continue
        await walk(rel)
        continue
      }
      if (!entry.isFile()) continue
      const normalized = rel.replace(/\\/g, '/')
      if (/\.(zip|log|tmp|bak)$/i.test(normalized)) continue
      const source = path.join(PKG_ROOT, rel)
      const target = path.join(destRoot, rel)
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.copyFile(source, target)
      copied.push(normalized)
    }
  }
  await fsp.mkdir(destRoot, { recursive: true })
  await walk('')
  return copied
}

async function copyStablePackage(destRoot) {
  let lastCopied = []
  for (let attempt = 1; attempt <= 4; attempt++) {
    await fsp.rm(destRoot, { recursive: true, force: true })
    lastCopied = await copyPackage(destRoot)
    assert(lastCopied.includes('app/server.mjs'), '副本缺少 app/server.mjs')
    const check = spawnSync(process.execPath, ['--check', path.join(destRoot, 'app', 'server.mjs')], { stdio: 'ignore' })
    if (check.status === 0) return lastCopied
    if (attempt === 4) throw new Error('app/server.mjs 语法检查失败（源码可能正在被并发修改，请稍后重跑）')
    await delay(800)
  }
  return lastCopied
}

async function seedSources(copyRoot, roots) {
  const dataDir = path.join(copyRoot, 'data')
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.writeFile(path.join(dataDir, 'sources-v0922.json'), JSON.stringify(roots, null, 2), 'utf8')
}

async function makeFreshFixture(fixtureRoot, workspaceB) {
  await writeFileP(path.join(fixtureRoot, 'README.md'), '# 自检工作区 A\n\n> 临时夹具，自检不会读写真实工作区。\n')
  await writeFileP(path.join(fixtureRoot, 'docs', 'hello.md'), `# 自检样本\n\nMAGIC=${MAGIC}\n\n这是正文全文索引测试文本，中文也算。\n`)
  await writeFileP(path.join(fixtureRoot, 'code', 'sample.js'), `export const selftest = '${MAGIC}'\n`)
  await writeFileP(path.join(fixtureRoot, 'organize', 'move-me.txt'), `MOVE-ME-CONTENT ${MAGIC}\n`)
  await writeFileP(path.join(fixtureRoot, 'organize', 'collide.txt'), `COLLIDE-MOVED-CONTENT ${MAGIC}\n`)
  await writeFileP(path.join(fixtureRoot, 'organize', 'target', 'alpha.txt'), 'ALPHA-EXISTING-CONTENT\n')
  await writeFileP(path.join(fixtureRoot, 'organize', 'target', 'collide.txt'), 'COLLIDE-EXISTING-CONTENT\n')
  await writeFileP(path.join(fixtureRoot, 'rename', 'gamma.txt'), 'GAMMA-CONTENT\n')
  await writeFileP(path.join(fixtureRoot, 'duplicate', 'one', 'dup.txt'), 'DUP-CONTENT-SAME\n')
  await writeFileP(path.join(fixtureRoot, 'duplicate', 'two', 'dup.txt'), 'DUP-CONTENT-SAME\n')
  await writeFileP(path.join(fixtureRoot, 'memory', 'import.jsonl'), [
    JSON.stringify({ title: '导入记忆一', content: `JSONL 导入内容 KEY-IMPORT-1 ${MAGIC}` }),
    JSON.stringify({ title: '导入记忆二', content: `JSONL 导入内容 KEY-IMPORT-2 ${MAGIC}` }),
    '',
  ].join('\n'))
  await writeFileP(path.join(fixtureRoot, 'memory', 'import.md'), `# 导入记忆 Markdown\n\nMD 导入内容 KEY-IMPORT-3 ${MAGIC}\n`)
  // BOM 文本：正文检索、预览不能因为开头的 U+FEFF 出问题。
  await writeBufP(path.join(fixtureRoot, 'docs', 'bom.txt'), Buffer.concat([
    Buffer.from([0xEF, 0xBB, 0xBF]),
    Buffer.from('BOM-KEYWORD-0922 中文 BOM 文本自检\n', 'utf8'),
  ]))
  // 最小 PDF：只用于验证 /api/raw 的 content-type、附件下载与字节一致性。
  await writeBufP(path.join(fixtureRoot, 'docs', 'sample.pdf'), Buffer.from([
    '%PDF-1.4',
    '1 0 obj',
    '<< /Type /Catalog /Pages 2 0 R >>',
    'endobj',
    '2 0 obj',
    '<< /Type /Pages /Kids [] /Count 0 >>',
    'endobj',
    'trailer',
    '<< /Root 1 0 R >>',
    '%%EOF',
    '',
  ].join('\n'), 'utf8'))
  // 主动内容：/api/raw 必须按附件下载，不能当同源页面内联执行。
  await writeFileP(path.join(fixtureRoot, 'docs', 'sample.html'), '<!doctype html><title>raw-test</title><script>window.__raw_inline__=1</script>\n')
  await writeFileP(path.join(workspaceB, 'README.md'), '# 自检工作区 B\n\n> 用于工作区增删测试。\n')
  await writeFileP(path.join(workspaceB, 'only-in-b.txt'), 'WS-B-UNIQUE-TOKEN-0922\n')
  return (await walkFiles(fixtureRoot)).length
}

async function makeLegacyFixture(copyRoot, fixtureRoot) {
  await fsp.mkdir(fixtureRoot, { recursive: true })
  await writeFileP(path.join(fixtureRoot, 'legacy-note.md'), '# 旧工作区\n\n旧部署工作区说明。\n')
  const dataDir = path.join(copyRoot, 'data')
  await fsp.mkdir(path.join(dataDir, 'persona'), { recursive: true })
  await writeFileP(path.join(dataDir, 'hub.sqlite'), 'SQLite format 3\u0000 OLD-V0921-HUB-DB\n')
  await writeFileP(path.join(dataDir, 'sources.json'), JSON.stringify([fixtureRoot], null, 2))
  await writeFileP(path.join(dataDir, 'onboarding.json'), JSON.stringify({ done: true, version: '0.9.21' }))
  await writeFileP(path.join(dataDir, 'persona', 'hela-role-card.md'), '# 海拉角色卡\n\n旧版只读样本：海风与潮汐。\n')
  await writeFileP(path.join(dataDir, 'persona', 'hela.key.dpapi'), 'DPAPI-OLD-KEY-SAMPLE')
  await writeFileP(path.join(dataDir, 'facts.json'), JSON.stringify([{ title: '旧事实一', content: '旧部署事实只读样本：潮汐。' }], null, 2))
  await writeFileP(path.join(dataDir, 'shared.sqlite'), 'OLD-SHARED-SQLITE-SAMPLE')
  // 旧版 data/backups：新版绝不能删除、改名或轮换这些备份。
  await fsp.mkdir(path.join(dataDir, 'backups'), { recursive: true })
  const oldBackups = []
  for (let i = 1; i <= 6; i++) {
    const rel = `data/backups/hub-before-0.9.21-2025-01-0${i}-000000.sqlite`.replace(/\//g, path.sep)
    await writeFileP(path.join(copyRoot, rel), `OLD-BACKUP-0.9.21-${i}\n`)
    oldBackups.push(rel.split(path.sep).join('/'))
  }
  const tracked = [
    'data/hub.sqlite',
    'data/sources.json',
    'data/onboarding.json',
    'data/persona/hela-role-card.md',
    'data/persona/hela.key.dpapi',
    'data/facts.json',
    'data/shared.sqlite',
  ]
  return { tracked, oldBackups }
}

// ── 主流程 ────────────────────────────────────────────────────────────────
async function main() {
  installCleanup()
  log('XINHU 数字中枢 v' + VERSION + ' · 自检')
  log('包目录：' + PKG_ROOT)
  log('Node：' + process.version + ' · ' + process.platform + ' · ' + process.arch)

  const baseDir = resolveBaseDir()
  TEMP_ROOT = path.join(baseDir, `hub-selftest-${nowStamp()}-${process.pid}`)
  try {
    await fsp.mkdir(TEMP_ROOT, { recursive: true })
    logPath = path.join(TEMP_ROOT, REPORT_NAME)
    log('临时目录：' + TEMP_ROOT)
    log('服务端口：' + opts.port + ' 起（只用 127.0.0.1）')
    log('')

    await runEnvironmentSection()
    await runFreshScenario()
    await runDefaultRootsSection()
    await runLegacyScenario()
    if (!opts.zip) {
      log('\n（--no-zip：跳过打包与 zip 检查）')
    } else if (process.platform === 'win32') {
      await runPackageSection()
    } else {
      log('\n（非 Windows 环境：跳过打包/zip 检查；tests/build-package.ps1 只用于 Windows 发布）')
    }
  } finally {
    for (const server of activeServers.slice()) {
      try { await stopServer(server) } catch {}
    }
  }
}

function resolveBaseDir() {
  const candidates = [opts.base, process.env.XINHU_SELFTEST_BASE, 'C:\\arc-town-run', os.tmpdir()]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (!fs.existsSync(candidate)) fs.mkdirSync(candidate, { recursive: true })
      if (fs.statSync(candidate).isDirectory()) return path.resolve(candidate)
    } catch {}
  }
  return os.tmpdir()
}

async function runZipOnly() {
  log('')
  log('只校验 zip：' + opts.zipOnly)
  let ok = false
  try {
    const result = verifyZipAgainstPackage(path.resolve(opts.zipOnly), PKG_ROOT)
    log(`PASS  zip 结构与内容纯净  · ${result.count} 个条目 · ${(result.bytes / 1024).toFixed(1)} KB`)
    log('')
    log('zip 条目：')
    for (const name of result.names) log('  ' + name)
    ok = true
  } catch (error) {
    log('FAIL  zip 校验  · ' + (error && error.message ? error.message : error))
  }
  log('')
  log(ok ? 'zip 校验通过。' : 'zip 校验未通过。')
  return ok
}

function printHelp() {
  log('')
  log('用法：node tests/selftest.mjs [选项]')
  log('  --keep            保留临时目录与报告（默认全绿时清理）')
  log('  --no-zip          跳过打包与 zip 检查')
  log('  --port <n>        服务起始端口，默认 4822')
  log('  --base <dir>      临时目录根，默认 C:\\arc-town-run')
  log('  --zip-only <zip>  只校验指定 zip，不启动服务')
  log('  -h, --help        显示帮助')
  log('')
  log('自检覆盖：状态/静态页、首次引导、索引与搜索、文件预览、记忆、工作区、')
  log('          移动/重命名/撤销与越界拦截、旧部署只读保留、打包 zip 纯净性。')
  log('所有服务都跑在临时副本里，不碰真实工作区。')
}

async function runEnvironmentSection() {
  section('环境与准备')
  await t('Node.js 版本满足要求（>=24）', () => {
    const major = Number(String(process.versions.node).split('.')[0])
    assert(major >= 24, `需要 Node.js 24+，当前 ${process.version}`)
    return process.version
  })
  await t('包目录结构完整', async () => {
    const required = ['README.md', 'package.json', 'LICENSE', 'app/server.mjs', 'app/public/index.html', 'app/public/favicon.svg', 'tests/selftest.mjs', 'tests/build-package.ps1']
    const missing = required.filter((rel) => !fs.existsSync(path.join(PKG_ROOT, rel)))
    assert(missing.length === 0, '缺少：' + missing.join(', '))
    const cmds = fs.readdirSync(PKG_ROOT).filter((name) => /\.cmd$/i.test(name))
    assert(cmds.length >= 2, '根目录缺少启动 .cmd 脚本')
    const pkg = await readJsonP(path.join(PKG_ROOT, 'package.json'))
    assert(pkg.version === VERSION, `package.json 版本为 ${pkg.version}`)
    return `${required.length} 个必需文件 + ${cmds.length} 个 cmd`
  })
  await t('临时目录可写', async () => {
    assert(TEMP_ROOT && TEMP_ROOT.startsWith(resolveBaseDir()), '临时目录不在预期根目录下')
    const probe = path.join(TEMP_ROOT, 'write-probe.txt')
    await fsp.writeFile(probe, 'ok', 'utf8')
    assert((await fsp.readFile(probe, 'utf8')) === 'ok', '临时目录读写失败')
    await fsp.rm(probe, { force: true })
    return TEMP_ROOT
  })
}

async function runFreshScenario() {
  section('全新安装：副本、启动与首次引导')
  const copyFresh = path.join(TEMP_ROOT, 'fresh', PKG_NAME)
  const fixtureA = path.join(TEMP_ROOT, 'fixtures', 'workspace-a')
  const workspaceB = path.join(TEMP_ROOT, 'fixtures', 'workspace-b')

  await t('生成临时副本（不含 data/）', async () => {
    const copied = await copyStablePackage(copyFresh)
    assert(!fs.existsSync(path.join(copyFresh, 'data')), '副本里不应该预先带 data/')
    assert(copied.length >= 8, `副本文件太少（${copied.length}）`)
    snapshotFiles = copied.filter((rel) => /^(README\.md|package\.json|LICENSE|app\/)/.test(rel))
    for (const rel of ['tests/selftest.mjs', 'tests/build-package.ps1']) {
      if (fs.existsSync(path.join(PKG_ROOT, rel))) snapshotFiles.push(rel)
    }
    snapshotHashes = Object.fromEntries(snapshotFiles.map((rel) => [rel, sha256File(path.join(PKG_ROOT, rel.replace(/\//g, path.sep)))]))
    return `${copied.length} 个文件`
  })

  await t('构建隔离夹具并预置索引范围', async () => {
    freshExpectedFiles = await makeFreshFixture(fixtureA, workspaceB)
    await seedSources(copyFresh, [fixtureA])
    const seeded = await readJsonP(path.join(copyFresh, 'data', 'sources-v0922.json'))
    assert(seeded.length === 1 && path.resolve(seeded[0]) === path.resolve(fixtureA), 'sources 预置失败')
    return `${freshExpectedFiles} 个夹具文件`
  })

  await t('服务在 4822+ 端口启动', async () => {
    fresh = await startServer(copyFresh, opts.port, 'fresh')
    assert(fresh.port >= opts.port, `实际端口 ${fresh.port} 小于 ${opts.port}`)
    assert(fresh.port >= 1024 && fresh.port <= 65535, '端口异常')
    return `http://127.0.0.1:${fresh.port}`
  })
  if (!fresh) return

  await t('启动日志显示纯净核心版', async () => {
    const text = readLogTail(fresh.logPath)
    assert(/XINHU 数字中枢 v0\.9\.24/.test(text), '启动日志缺少版本横幅')
    assert(text.includes('纯净核心版'), '纯净新安装不应显示兼容模式')
    return '版本横幅 + 纯净核心版'
  })

  section('状态与静态页')
  await t('GET /api/status 版本/数据目录正确', async () => {
    const s = await statusOf(fresh.base)
    fresh.status = s
    assert(s.version === VERSION, `version=${s.version}`)
    assert(String(s.app).includes('XINHU'), 'app 名称异常')
    assert(String(s.domain).includes('xinhuwangluo'), '域名署名异常')
    assert(path.resolve(s.dataDir) === path.resolve(copyFresh, 'data'), `数据目录跑出副本：${s.dataDir}`)
    assert(Array.isArray(s.roots) && s.roots.length === 1, `roots=${JSON.stringify(s.roots)}`)
    assert(lower(path.resolve(s.roots[0])) === lower(path.resolve(fixtureA)), 'roots 不是夹具目录')
    assert(s.onboarding && s.onboarding.done === false, '首次启动 onboarding.done 应为 false')
    assert(s.legacy && s.legacy.found === false, '全新安装不应检测到旧版资料')
    assert(s.files === 0, `首次启动不应有索引文件（当前 ${s.files}）`)
    const isolation = s.isolation || {}
    assert(isolation.database === 'hub-v0922.sqlite', `isolation.database=${isolation.database}`)
    assert(isolation.sources === 'sources-v0922.json', `isolation.sources=${isolation.sources}`)
    assert(isolation.onboarding === 'onboarding-v0922.json', `isolation.onboarding=${isolation.onboarding}`)
    assert(isolation.backupDir === 'backups/v0924', `isolation.backupDir=${isolation.backupDir}`)
    return `roots=${s.roots.length} · data 在副本内`
  })
  await t('GET / 返回单页界面', async () => {
    const r = await apiGet(fresh.base, '/')
    assert(r.status === 200, `GET / 返回 ${r.status}`)
    assert(r.text.includes('XINHU 数字中枢'), '页面缺少标题')
    assert(r.text.includes(VERSION), '页面缺少版本号')
    assert(r.text.includes('/api/status'), '页面缺少状态轮询')
    return `${(r.text.length / 1024).toFixed(1)} KB`
  })
  await t('首次打开不自动扫描磁盘', async () => {
    const s = await statusOf(fresh.base)
    assert(!s.indexing.running, '首次打开不应自动索引')
    assert(s.files === 0, `首次打开不应有文件（${s.files}）`)
    assert(Number(s.lastIndexedAt) === 0, '首次打开不应有索引完成时间')
    assert(!fs.existsSync(path.join(copyFresh, 'data', 'onboarding-v0922.json')), '首次打开不应有引导完成记录')
    return 'indexing=idle · files=0'
  })
  await t('畸形 URI / 非本机 Host 不打崩服务', async () => {
    const malformed = await rawHttpRequest(fresh.port, 'GET /%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1:' + fresh.port + '\r\nConnection: close\r\n\r\n')
    assert(malformed.length > 0, '畸形 URI 没有任何响应')
    const lineCode = httpStatusLine(malformed)
    assert(lineCode >= 400 && lineCode < 600, `畸形 URI 返回 ${lineCode}`)
    const badPath = await apiGet(fresh.base, '/api/file?path=' + encodeURIComponent('%E0%A4%A'))
    assert(badPath.status >= 400, `非法路径返回 ${badPath.status}`)
    const foreignHost = await rawHttpRequest(fresh.port, 'GET /api/status HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n')
    assert(httpStatusLine(foreignHost) === 403, `非本机 Host 返回 ${httpStatusLine(foreignHost)}，应 403`)
    const foreignOrigin = await rawHttpRequest(fresh.port, [
      'POST /api/memory HTTP/1.1',
      'Host: 127.0.0.1:' + fresh.port,
      'Origin: https://evil.example.com',
      'Content-Type: application/json',
      'Content-Length: 2',
      'Connection: close',
      '',
      '{}',
    ].join('\r\n'))
    assert(httpStatusLine(foreignOrigin) === 403, `跨站 Origin 返回 ${httpStatusLine(foreignOrigin)}，应 403`)
    const badJson = await rawHttpRequest(fresh.port, [
      'POST /api/memory HTTP/1.1',
      'Host: 127.0.0.1:' + fresh.port,
      'Content-Type: application/json',
      'Content-Length: 5',
      'Connection: close',
      '',
      '{bad}',
    ].join('\r\n'))
    assert(httpStatusLine(badJson) === 400, `畸形 JSON 返回 ${httpStatusLine(badJson)}，应 400`)
    const alive = await statusOf(fresh.base)
    assert(alive.ok === true, '异常请求后服务不可用')
    return '400/403 后服务仍存活'
  })

  section('首次引导与索引')
  await t('完成首次引导', async () => {
    const before = await apiGet(fresh.base, '/api/onboarding')
    assert(before.status === 200 && before.data.done === false, '引导初始状态异常')
    const r = await apiPost(fresh.base, '/api/onboarding', { done: true })
    assert(r.status === 200 && r.data.ok !== false && r.data.done === true, `引导完成失败：${JSON.stringify(r.data)}`)
    const saved = await readJsonP(path.join(copyFresh, 'data', 'onboarding-v0922.json'))
    assert(saved.done === true && saved.version === VERSION, '引导记录未正确落盘')
    return 'onboarding-v0922.json 已写入副本'
  })
  await t('引导后自动建立索引', async () => {
    const startedAt = Date.now()
    const s = await waitFor(async () => {
      const data = await statusOf(fresh.base)
      if (data.indexing && data.indexing.running) return null
      if (Number(data.files) !== freshExpectedFiles) return null
      if (Number(data.lastIndexedAt) <= 0) return null
      return data
    }, { timeout: 60000, interval: 200, label: '索引完成' })
    const elapsed = Date.now() - startedAt
    assert(path.resolve(s.dataDir) === path.resolve(copyFresh, 'data'), '索引数据不在副本内')
    const saved = await readJsonP(path.join(copyFresh, 'data', 'sources-v0922.json'))
    assert(Array.isArray(saved) && lower(path.resolve(saved[0])) === lower(path.resolve(fixtureA)), '索引范围被改动')
    return `${s.files} 个文件 · 等待 ${elapsed}ms`
  })
  await t('增量索引接口可用', async () => {
    const before = Number((await statusOf(fresh.base)).lastIndexedAt) || 0
    const r = await apiPost(fresh.base, '/api/index/start', { full: false })
    assert(r.status === 202 && r.data.ok === true, `索引接口返回 ${r.status}`)
    await waitFor(async () => {
      const s = await statusOf(fresh.base)
      return !(s.indexing && s.indexing.running) && Number(s.lastIndexedAt) >= before && Number(s.files) === freshExpectedFiles
    }, { timeout: 30000, interval: 150, label: '增量索引完成' })
    return '202 Accepted'
  })

  section('文件搜索与预览')
  await t('正文搜索命中夹具文件', async () => {
    const r = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: MAGIC, limit: '20' }))
    assert(r.status === 200 && r.data.ok === true, '搜索接口异常')
    const rows = r.data.rows || []
    assert(rows.length >= 1, '搜索没有结果')
    const hit = rows.find((row) => lower(path.resolve(row.path)) === lower(path.resolve(fixtureA, 'docs', 'hello.md')))
    assert(hit, '没有命中 docs/hello.md')
    return `${rows.length} 条 · mode=${r.data.mode}`
  })
  await t('类型筛选与统计/最近文件', async () => {
    const code = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: '', type: 'code', limit: '20' }))
    assert(code.status === 200, '类型筛选接口异常')
    const codeRows = code.data.rows || []
    assert(codeRows.length >= 1, 'code 类型没有结果')
    assert(codeRows.every((row) => row.kind === 'code'), '类型筛选混入非 code')
    const stats = await apiGet(fresh.base, '/api/stats')
    assert(stats.status === 200 && Number(stats.data.total) === freshExpectedFiles, `stats.total=${stats.data.total}`)
    const kinds = (stats.data.kinds || []).map((item) => item.kind)
    assert(kinds.includes('code') && kinds.includes('document'), `分类统计异常：${kinds.join(',')}`)
    const recent = await apiGet(fresh.base, '/api/recent?limit=10')
    assert(recent.status === 200 && (recent.data.rows || []).length >= 1, '最近文件为空')
    return `total=${stats.data.total} · kinds=${kinds.join(',')}`
  })
  await t('文件预览接口返回正文', async () => {
    const hello = path.join(fixtureA, 'docs', 'hello.md')
    const meta = await apiGet(fresh.base, '/api/file?path=' + encodeURIComponent(hello))
    assert(meta.status === 200 && meta.data.ok !== false, `/api/file 返回 ${meta.status}`)
    assert(String(meta.data.text || '').includes(MAGIC), '预览正文缺少内容')
    const raw = await apiGet(fresh.base, '/api/raw?path=' + encodeURIComponent(hello))
    assert(raw.status === 200 && raw.text.includes(MAGIC), `/api/raw 返回 ${raw.status}`)
    return 'text + raw 均可读'
  })
  await t('BOM 文本仍可检索和预览', async () => {
    const bomFile = path.join(fixtureA, 'docs', 'bom.txt')
    const search = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'BOM-KEYWORD-0922', limit: '20' }))
    assert(search.status === 200, 'BOM 搜索接口异常')
    const rows = search.data.rows || []
    assert(rows.some((row) => lower(path.resolve(row.path)) === lower(path.resolve(bomFile))), '带 BOM 的文本没有被检索到')
    const file = await apiGet(fresh.base, '/api/file?path=' + encodeURIComponent(bomFile))
    assert(file.status === 200 && file.data.ok !== false, `BOM 文件预览返回 ${file.status}`)
    assert(String(file.data.text || '').includes('BOM-KEYWORD-0922'), 'BOM 文件正文读取失败')
    return `mode=${search.data.mode}`
  })
  await t('PDF / HTML 等主动内容按附件安全返回', async () => {
    const pdf = path.join(fixtureA, 'docs', 'sample.pdf')
    const byName = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'sample', type: 'document', limit: '20' }))
    assert((byName.data.rows || []).some((row) => lower(path.resolve(row.path)) === lower(path.resolve(pdf))), 'PDF 没有被索引')
    const res = await fetch(fresh.base + '/api/raw?path=' + encodeURIComponent(pdf))
    assert(res.status === 200, `/api/raw PDF 返回 ${res.status}`)
    const contentType = String(res.headers.get('content-type') || '')
    assert(contentType.includes('application/pdf'), 'PDF content-type 不对：' + contentType)
    assert(String(res.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff', '缺 x-content-type-options: nosniff')
    const disposition = String(res.headers.get('content-disposition') || '')
    assert(disposition.includes('attachment'), 'PDF 应以附件方式返回（防内联脚本）：' + disposition)
    const bytes = Buffer.from(await res.arrayBuffer())
    assert(bytes.equals(fs.readFileSync(pdf)), 'PDF 字节与被索引文件不一致')
    const meta = await apiGet(fresh.base, '/api/file?path=' + encodeURIComponent(pdf))
    assert(meta.status === 200 && meta.data.ok !== false, `/api/file PDF 返回 ${meta.status}`)
    // HTML 绝对不能从 /api/raw 当同源页面内联执行
    const html = path.join(fixtureA, 'docs', 'sample.html')
    const htmlRes = await fetch(fresh.base + '/api/raw?path=' + encodeURIComponent(html))
    assert(htmlRes.status === 200, `/api/raw HTML 返回 ${htmlRes.status}`)
    const htmlDisposition = String(htmlRes.headers.get('content-disposition') || '')
    assert(htmlDisposition.includes('attachment'), 'HTML 没有按附件返回：' + htmlDisposition)
    assert(String(htmlRes.headers.get('x-content-type-options') || '').toLowerCase() === 'nosniff', 'HTML 缺 nosniff')
    await htmlRes.arrayBuffer()
    return `${bytes.length} 字节 · PDF/HTML 均 attachment + nosniff`
  })
  await t('索引范围外路径被拒绝', async () => {
    const outside = path.join(copyFresh, 'app', 'server.mjs')
    const file = await apiGet(fresh.base, '/api/file?path=' + encodeURIComponent(outside))
    assert(file.status === 403, `/api/file 越界返回 ${file.status}，应 403`)
    const raw = await apiGet(fresh.base, '/api/raw?path=' + encodeURIComponent(outside))
    assert(raw.status === 403, `/api/raw 越界返回 ${raw.status}，应 403`)
    const open = await apiPost(fresh.base, '/api/open', { path: outside })
    assert(open.status === 403, `/api/open 越界返回 ${open.status}，应 403`)
    assert(fs.existsSync(outside), '越界请求不应动文件')
    return '403 全部拦截'
  })

  section('工作区')
  await t('工作区列表包含索引根', async () => {
    const r = await apiGet(fresh.base, '/api/workspaces')
    assert(r.status === 200 && r.data.ok !== false, '工作区接口异常')
    const rows = r.data.rows || []
    const hit = rows.find((row) => lower(path.resolve(row.path)) === lower(path.resolve(fixtureA)))
    assert(hit, '工作区列表缺少夹具目录')
    assert(hit.enabled === true, '工作区应默认启用')
    return `${rows.length} 个工作区`
  })
  await t('新增/移除工作区', async () => {
    const add = await apiPost(fresh.base, '/api/workspaces', { path: workspaceB })
    assert(add.status === 200 && add.data.ok !== false, `新增工作区失败：${add.status}`)
    const sourcesAfterAdd = await apiGet(fresh.base, '/api/sources')
    assert((sourcesAfterAdd.data.roots || []).some((root) => lower(path.resolve(root)) === lower(path.resolve(workspaceB))), 'sources 未包含新工作区')
    await waitFor(async () => {
      const s = await statusOf(fresh.base)
      if (s.indexing && s.indexing.running) return null
      const found = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'WS-B-UNIQUE-TOKEN-0922', limit: '10' }))
      return (found.data.rows || []).some((row) => lower(path.resolve(row.path)).startsWith(lower(path.resolve(workspaceB)))) ? s : null
    }, { timeout: 30000, interval: 200, label: '新工作区索引' })
    const remove = await apiPost(fresh.base, '/api/workspaces', { remove: workspaceB })
    assert(remove.status === 200 && remove.data.ok !== false, `移除工作区失败：${remove.status}`)
    const rows = remove.data.rows || []
    assert(!rows.some((row) => lower(path.resolve(row.path)) === lower(path.resolve(workspaceB))), '工作区仍存在')
    const sourcesAfterRemove = await apiGet(fresh.base, '/api/sources')
    assert(!(sourcesAfterRemove.data.roots || []).some((root) => lower(path.resolve(root)) === lower(path.resolve(workspaceB))), 'sources 未移除')
    // P0：移除工作区必须清掉该目录的索引，但绝不删除真实文件
    assert(Number(remove.data.removedFiles) >= 1, `移除工作区没有清理索引（removedFiles=${remove.data.removedFiles}）`)
    const afterSearch = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'WS-B-UNIQUE-TOKEN-0922', limit: '10' }))
    assert((afterSearch.data.rows || []).length === 0, '移除工作区后仍能搜到它的索引')
    assert(fs.existsSync(path.join(workspaceB, 'only-in-b.txt')), '移除工作区不应删除真实文件')
    await waitFor(async () => {
      const s = await statusOf(fresh.base)
      return !(s.indexing && s.indexing.running)
    }, { timeout: 30000, interval: 150, label: '移除工作区后索引结束' })
    return `增/删 + 清理索引 ${remove.data.removedFiles} 条 · 源文件保留`
  })
  await t('全量重建索引回到纯夹具状态', async () => {
    const before = Number((await statusOf(fresh.base)).lastIndexedAt) || 0
    const r = await apiPost(fresh.base, '/api/index/start', { full: true })
    assert(r.status === 202 && r.data.ok === true, `重建索引返回 ${r.status}`)
    const s = await waitFor(async () => {
      const data = await statusOf(fresh.base)
      if (data.indexing && data.indexing.running) return null
      if (Number(data.files) !== freshExpectedFiles) return null
      if (Number(data.lastIndexedAt) <= before) return null
      if (data.indexing && data.indexing.phase !== 'done') return null
      return data
    }, { timeout: 60000, interval: 200, label: '全量重建完成' })
    assert(!s.indexing.error, '索引报错：' + s.indexing.error)
    return `${s.files} 个文件`
  })

  section('记忆')
  let createdMemoryId = 0
  await t('新建并搜索记忆', async () => {
    const r = await apiPost(fresh.base, '/api/memory', { title: '自检记忆·海风', content: '自检正文 KEY-MEM-123', tags: '自检,测试' })
    assert(r.status === 200 && r.data.ok !== false, `新建记忆失败：${JSON.stringify(r.data)}`)
    createdMemoryId = r.data.memory.id
    assert(r.data.memory.locked === false, '新建记忆不应是只读')
    const found = await apiGet(fresh.base, '/api/memory?' + new URLSearchParams({ q: 'KEY-MEM-123' }))
    assert((found.data.rows || []).some((row) => row.id === createdMemoryId), '搜索不到新记忆')
    return `id=${createdMemoryId}`
  })
  await t('编辑记忆并刷新检索', async () => {
    const r = await apiPost(fresh.base, '/api/memory', { id: createdMemoryId, title: '自检记忆·已更新', content: '更新正文 KEY-MEM-456', tags: '自检' })
    assert(r.status === 200 && r.data.ok !== false, `编辑记忆失败：${JSON.stringify(r.data)}`)
    assert(String(r.data.memory.content).includes('KEY-MEM-456'), '编辑内容未生效')
    const nowFound = await apiGet(fresh.base, '/api/memory?' + new URLSearchParams({ q: 'KEY-MEM-456' }))
    assert((nowFound.data.rows || []).some((row) => row.id === createdMemoryId), '编辑后搜不到')
    const oldFound = await apiGet(fresh.base, '/api/memory?' + new URLSearchParams({ q: 'KEY-MEM-123' }))
    assert(!(oldFound.data.rows || []).some((row) => row.id === createdMemoryId), '旧正文仍能搜到')
    return '正文/检索同步'
  })
  await t('导入 Markdown/JSONL 记忆（文件与目录）', async () => {
    const before = await memoryTotal(fresh.base)
    const single = await apiPost(fresh.base, '/api/memory/import', { path: path.join(fixtureA, 'memory', 'import.jsonl') })
    assert(single.status === 200 && single.data.ok !== false, `导入 JSONL 失败：${JSON.stringify(single.data)}`)
    assert(Number(single.data.count) >= 2, `JSONL 导入 ${single.data.count} 条，应 >=2`)
    const middle = await memoryTotal(fresh.base)
    assert(middle >= before + 2, `导入后记忆总数没增加：${before} → ${middle}`)
    const dir = await apiPost(fresh.base, '/api/memory/import', { path: path.join(fixtureA, 'memory') })
    assert(dir.status === 200 && dir.data.ok !== false, `导入目录失败：${JSON.stringify(dir.data)}`)
    assert(Number(dir.data.count) >= 1, `目录导入 ${dir.data.count} 条，应 >=1`)
    const after = await memoryTotal(fresh.base)
    assert(after > middle, `目录导入后记忆总数没增加：${middle} → ${after}`)
    const found = await apiGet(fresh.base, '/api/memory?' + new URLSearchParams({ q: '导入记忆' }))
    assert((found.data.rows || []).length >= 2, '导入的记忆搜不到')
    return `总数 ${before} → ${after}`
  })
  await t('导入范围外路径被拒绝', async () => {
    const r = await apiPost(fresh.base, '/api/memory/import', { path: path.join(copyFresh, 'app', 'server.mjs') })
    assert(r.status >= 400 && r.data.ok === false, `越界导入返回 ${r.status}，应拒绝`)
    return `返回 ${r.status}`
  })
  await t('空记忆被拒绝', async () => {
    const totalBefore = await memoryTotal(fresh.base)
    const emptyBodies = [{}, { title: '', content: '' }, { title: '   ', content: ' \n\t ' }]
    for (const body of emptyBodies) {
      const r = await apiPost(fresh.base, '/api/memory', body)
      assert(r.status >= 400 && r.data.ok === false, `空记忆返回 ${r.status}，应 400`)
    }
    const after = await memoryTotal(fresh.base)
    assert(after === totalBefore, `空记忆被写入：${totalBefore} → ${after}`)
    return '3 种空输入全部拒绝'
  })
  await t('删除记忆', async () => {
    const totalBefore = await memoryTotal(fresh.base)
    const r = await apiPost(fresh.base, '/api/memory', { delete: createdMemoryId })
    assert(r.status === 200 && r.data.ok !== false, `删除记忆失败：${JSON.stringify(r.data)}`)
    const after = await memoryTotal(fresh.base)
    assert(after === totalBefore - 1, `删除后总数异常：${totalBefore} → ${after}`)
    const found = await apiGet(fresh.base, '/api/memory?' + new URLSearchParams({ q: 'KEY-MEM-456' }))
    assert(!(found.data.rows || []).some((row) => row.id === createdMemoryId), '删除后仍能搜到')
    return '已删除且检索同步'
  })

  section('整理台：移动 / 重命名 / 撤销')
  let renameOpId = 0
  const gammaPath = path.join(fixtureA, 'rename', 'gamma.txt')
  const gammaRenamed = path.join(fixtureA, 'rename', 'gamma-renamed.txt')
  await t('整理建议（同名同大小候选）', async () => {
    const r = await apiGet(fresh.base, '/api/organize/suggestions')
    assert(r.status === 200 && r.data.ok !== false, '整理建议接口异常')
    assert(Array.isArray(r.data.large) && Array.isArray(r.data.stale) && Array.isArray(r.data.duplicateGroups), '建议结构不完整')
    const group = (r.data.duplicateGroups || []).find((item) => item.name === 'dup.txt' && Number(item.count) >= 2)
    assert(group, '缺少 dup.txt 重复候选')
    assert(group.rows.length >= 2, '重复候选缺少文件列表')
    return `候选组 ${r.data.duplicateGroups.length} 个`
  })
  await t('重命名并同步索引', async () => {
    const hashBefore = sha256File(gammaPath)
    const r = await apiPost(fresh.base, '/api/organize/rename', { path: gammaPath, name: 'gamma-renamed.txt' })
    assert(r.status === 200 && r.data.ok !== false, `重命名失败：${JSON.stringify(r.data)}`)
    renameOpId = r.data.id
    assert(!fs.existsSync(gammaPath), '旧文件名仍存在')
    assert(fs.existsSync(gammaRenamed), '新文件名不存在')
    assert(sha256File(gammaRenamed) === hashBefore, '重命名后内容变化')
    const found = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'gamma', limit: '20' }))
    const rows = found.data.rows || []
    assert(rows.some((row) => lower(path.resolve(row.path)) === lower(path.resolve(gammaRenamed))), '索引没有同步新文件名')
    assert(!rows.some((row) => lower(path.resolve(row.path)) === lower(path.resolve(gammaPath))), '索引仍保留旧文件名')
    return `op=${renameOpId}`
  })
  await t('撤销重命名', async () => {
    const r = await apiPost(fresh.base, '/api/organize/undo', { id: renameOpId })
    assert(r.status === 200 && r.data.ok !== false, `撤销失败：${JSON.stringify(r.data)}`)
    assert(fs.existsSync(gammaPath), '撤销后原文件未恢复')
    assert(!fs.existsSync(gammaRenamed), '撤销后新文件名残留')
    const ops = await apiGet(fresh.base, '/api/organize/ops')
    const op = (ops.data.rows || []).find((row) => Number(row.id) === Number(renameOpId))
    assert(op && op.undone === true, '操作记录未标记已撤销')
    const double = await apiPost(fresh.base, '/api/organize/undo', { id: renameOpId })
    assert(double.status >= 400, `重复撤销应拒绝（返回 ${double.status}）`)
    return '恢复原文件名 + 防重复撤销'
  })
  let moveOpIds = []
  const targetDir = path.join(fixtureA, 'organize', 'target')
  await t('批量移动且不覆盖同名文件', async () => {
    const r = await apiPost(fresh.base, '/api/organize/move', {
      paths: [path.join(fixtureA, 'organize', 'move-me.txt'), path.join(fixtureA, 'organize', 'collide.txt')],
      targetDir,
    })
    assert(r.status === 200 && r.data.ok !== false, `移动失败：${JSON.stringify(r.data)}`)
    const moved = r.data.moved || []
    assert(moved.length === 2, `移动 ${moved.length} 个，应 2 个`)
    moveOpIds = moved.map((item) => item.id)
    const moveMeTo = path.join(targetDir, 'move-me.txt')
    const collideTo = path.join(targetDir, 'collide (2).txt')
    assert(fs.existsSync(moveMeTo), 'move-me.txt 未移动到位')
    assert(!fs.existsSync(path.join(fixtureA, 'organize', 'move-me.txt')), 'move-me.txt 原地残留')
    assert(fs.existsSync(collideTo), '重名文件未生成带序号的新名字')
    assert((await fsp.readFile(path.join(targetDir, 'collide.txt'), 'utf8')).includes('COLLIDE-EXISTING-CONTENT'), '原有同名文件被覆盖')
    const found = await apiGet(fresh.base, '/api/search?' + new URLSearchParams({ q: 'move-me', limit: '20' }))
    assert(((found.data.rows || []).length) >= 1, '移动后索引搜不到')
    return moved.map((item) => path.basename(item.to)).join(', ')
  })
  await t('撤销移动', async () => {
    for (const id of moveOpIds) {
      const r = await apiPost(fresh.base, '/api/organize/undo', { id })
      assert(r.status === 200 && r.data.ok !== false, `撤销移动失败：${JSON.stringify(r.data)}`)
    }
    assert(fs.existsSync(path.join(fixtureA, 'organize', 'move-me.txt')), '撤销后 move-me.txt 未恢复')
    assert(fs.existsSync(path.join(fixtureA, 'organize', 'collide.txt')), '撤销后 collide.txt 未恢复')
    assert(!fs.existsSync(path.join(targetDir, 'move-me.txt')), '撤销后目标文件残留')
    assert(!fs.existsSync(path.join(targetDir, 'collide (2).txt')), '撤销后序号文件残留')
    return `${moveOpIds.length} 个操作全部回退`
  })
  await t('越界移动被拒绝', async () => {
    const outside = path.join(TEMP_ROOT, 'outside-target')
    const r = await apiPost(fresh.base, '/api/organize/move', { paths: [path.join(fixtureA, 'organize', 'collide.txt')], targetDir: outside })
    assert(r.status >= 400 && r.data.ok === false, `越界移动返回 ${r.status}，应拒绝`)
    assert(!fs.existsSync(outside), '越界目标目录不应被创建')
    return `返回 ${r.status}`
  })
  await t('越界/非法重命名被拒绝', async () => {
    const serverCopy = path.join(copyFresh, 'app', 'server.mjs')
    const hashBefore = sha256File(serverCopy)
    const outside = await apiPost(fresh.base, '/api/organize/rename', { path: serverCopy, name: 'hacked.mjs' })
    assert(outside.status >= 400 && outside.data.ok === false, `越界重命名返回 ${outside.status}，应拒绝`)
    assert(sha256File(serverCopy) === hashBefore, '越界重命名改动了文件')
    const cases = ['bad:name.txt', 'a/b.txt', '..']
    for (const name of cases) {
      const r = await apiPost(fresh.base, '/api/organize/rename', { path: gammaPath, name })
      assert(r.status >= 400 && r.data.ok === false, `非法文件名 ${name} 返回 ${r.status}，应拒绝`)
    }
    assert(fs.existsSync(gammaPath), '非法重命名不应改动文件')
    return '越界 + 非法字符全部拦截'
  })
  await t('撤销不存在的操作被拒绝', async () => {
    const r = await apiPost(fresh.base, '/api/organize/undo', { id: 999999 })
    assert(r.status >= 400 && r.data.ok === false, `不存在操作返回 ${r.status}`)
    return `返回 ${r.status}`
  })

  section('停止全新安装副本')
  await t('停止服务且无残留', async () => {
    await stopServer(fresh)
    await waitFor(() => fresh.exited, { timeout: 8000, interval: 100, label: '服务退出' })
    fresh = null
    return '进程已退出'
  })
}

// 引导默认根：分两段验证，全程不碰真实磁盘。
// 1) 全新安装启动时 roots 为空，未确认引导前不自动选根、不扫描；
// 2) 用 XINHU_HUB_ROOTS 把默认根指到临时目录，端到端跑“跳过向导（用默认根）”：
//    跳过会写入默认根并开始索引；真实机器上这段默认根包含 默认工作区 等目录。
async function runDefaultRootsSection() {
  section('引导默认根与跳过向导')
  const copyDefaults = path.join(TEMP_ROOT, 'defaults', PKG_NAME)
  const fakeHome = path.join(TEMP_ROOT, 'fake-home')
  let server = null
  try {
    await t('生成无配置的全新副本 + 假用户目录', async () => {
      await copyStablePackage(copyDefaults)
      for (const name of ['Desktop', 'Documents', 'Downloads']) {
        await fsp.mkdir(path.join(fakeHome, name), { recursive: true })
      }
      assert(!fs.existsSync(path.join(copyDefaults, 'data', 'sources-v0922.json')), '默认根场景不应预置 sources')
      assert(!fs.existsSync(path.join(copyDefaults, 'data', 'onboarding-v0922.json')), '默认根场景不应预置 onboarding')
      return '无 sources / onboarding / 假 home'
    })
    await t('未确认引导前不自动选择工作区、不扫描', async () => {
      server = await startServer(copyDefaults, opts.port + 20, 'defaults', { USERPROFILE: fakeHome })
      const s = await statusOf(server.base)
      assert(Array.isArray(s.roots) && s.roots.length === 0, `未确认引导前 roots 应为空：${JSON.stringify(s.roots)}`)
      assert(s.onboarding && s.onboarding.done === false, '未点完成引导时 onboarding 应为 false')
      assert(!s.indexing.running && Number(s.files) === 0, '未确认引导前不应扫描磁盘')
      assert(!fs.existsSync(path.join(copyDefaults, 'data', 'sources-v0922.json')), '未确认引导前不应写入 sources')
      return 'roots=[] · onboarding=false · files=0'
    })
    await t('明确拒绝默认根：不写入、不扫描', async () => {
      const r = await apiPost(server.base, '/api/onboarding', { done: true, useDefaultRoots: false })
      assert(r.status === 200 && r.data.ok !== false, `引导接口返回 ${r.status}`)
      assert(Array.isArray(r.data.roots) && r.data.roots.length === 0, `拒绝默认根后 roots=${JSON.stringify(r.data.roots)}`)
      const s = await statusOf(server.base)
      assert(s.onboarding.done === true, '引导状态没有保存')
      assert(!s.indexing.running && Number(s.files) === 0, '工作区为空时不应开始扫描')
      return 'done=true + useDefaultRoots=false → roots 仍为空'
    })
  } finally {
    if (server) {
      try { await stopServer(server) } catch {}
      server = null
    }
  }

  const copySkip = path.join(TEMP_ROOT, 'defaults-skip', PKG_NAME)
  const fakeRoots = [path.join(TEMP_ROOT, 'fake-roots', 'desktop'), path.join(TEMP_ROOT, 'fake-roots', 'documents')]
  let skipServer = null
  try {
    await t('跳过向导：按默认根建立索引（默认根指向临时目录）', async () => {
      await copyStablePackage(copySkip)
      await writeFileP(path.join(fakeRoots[0], 'desktop-note.md'), '# 默认根桌面\n\nDEFAULT-ROOT-DESKTOP-0922\n')
      await writeFileP(path.join(fakeRoots[1], 'doc-note.txt'), 'DEFAULT-ROOT-DOCS-0922\n')
      skipServer = await startServer(copySkip, opts.port + 21, 'defaults-skip', {
        XINHU_HUB_ROOTS: fakeRoots.join(';'),
        USERPROFILE: fakeHome,
      })
      const before = await statusOf(skipServer.base)
      assert(before.onboarding.done === false, '首次启动 onboarding 应为 false')
      assert(!before.indexing.running && Number(before.files) === 0, '确认前不应扫描')
      assert(Array.isArray(before.roots) && before.roots.length === 0, '确认前 roots 应为空')
      // 不传 useDefaultRoots=false，等价于“跳过向导”：使用默认根
      const r = await apiPost(skipServer.base, '/api/onboarding', { done: true })
      assert(r.status === 200 && r.data.done === true, `跳过引导失败：${JSON.stringify(r.data)}`)
      const expected = fakeRoots.map((root) => lower(path.resolve(root))).sort()
      const applied = (r.data.roots || []).map((root) => lower(path.resolve(root))).sort()
      assert(JSON.stringify(applied) === JSON.stringify(expected), `跳过向导后 roots 不符合预期：${applied.join(',')}`)
      const s = await waitFor(async () => {
        const data = await statusOf(skipServer.base)
        if (data.indexing && data.indexing.running) return null
        if (Number(data.files) < 2 || Number(data.lastIndexedAt) <= 0) return null
        return data
      }, { timeout: 30000, interval: 200, label: '跳过向导后的默认根索引' })
      assert(Number(s.files) === 2, `默认根只应索引 2 个临时文件，实际 ${s.files}`)
      const saved = await readJsonP(path.join(copySkip, 'data', 'sources-v0922.json'))
      assert(JSON.stringify((saved || []).map((root) => lower(path.resolve(root))).sort()) === JSON.stringify(expected), '默认根没有写入 sources-v0922.json')
      const found = await apiGet(skipServer.base, '/api/search?' + new URLSearchParams({ q: 'DEFAULT-ROOT-DESKTOP-0922', limit: '10' }))
      assert((found.data.rows || []).length >= 1, '跳过向导后默认根文件没有被索引')
      return `2 个默认根 · ${s.files} 个文件（仅临时目录）`
    })
  } finally {
    if (skipServer) {
      try { await stopServer(skipServer) } catch {}
      skipServer = null
    }
  }
}

async function runLegacyScenario() {
  section('旧部署兼容：只读保留与备份安全')
  const copyLegacy = path.join(TEMP_ROOT, 'legacy', PKG_NAME)
  const fixtureLegacy = path.join(TEMP_ROOT, 'fixtures', 'legacy-workspace')
  let oldBackups = []

  await t('生成旧部署副本、假海拉资料与旧备份', async () => {
    const copied = await copyStablePackage(copyLegacy)
    assert(copied.length >= 8, '副本文件太少')
    const fixture = await makeLegacyFixture(copyLegacy, fixtureLegacy)
    legacyTracked = [...fixture.tracked, ...fixture.oldBackups]
    oldBackups = fixture.oldBackups
    for (const rel of legacyTracked) legacyHashes[rel] = sha256File(path.join(copyLegacy, rel))
    return `${legacyTracked.length} 个旧文件（含 ${oldBackups.length} 个旧备份）`
  })
  await t('旧部署副本首次启动', async () => {
    legacy = await startServer(copyLegacy, opts.port + 10, 'legacy')
    assert(legacy.port >= opts.port, `实际端口 ${legacy.port} 小于 ${opts.port}`)
    return `端口 ${legacy.port}`
  })
  if (!legacy) return
  await t('检测到旧版资料且标记只读', async () => {
    const s = await statusOf(legacy.base)
    assert(s.legacy && s.legacy.found === true, '未检测到旧版资料')
    assert(s.legacy.mode === 'compat-preserved', `legacy.mode=${s.legacy.mode}`)
    assert(s.legacy.preserved === true, 'legacy.preserved 应为 true')
    assert(Array.isArray(s.legacy.files) && s.legacy.files.length >= 3, `旧资料文件数 ${s.legacy.files.length}`)
    const relative = (s.legacy.relativeFiles || []).map((rel) => rel.replace(/\\/g, '/'))
    assert(relative.some((rel) => rel.includes('persona')), '旧资料列表缺少 persona')
    assert(relative.some((rel) => rel.endsWith('facts.json')), '旧资料列表缺少 facts.json')
    assert(/只读|保留/.test(String(s.legacy.note)), '旧资料提示缺少只读说明')
    // 旧数据库 / 旧 sources / 旧 onboarding 只做检测，不当作可导入记忆
    const oldData = (s.legacy.oldData || []).map((rel) => rel.replace(/\\/g, '/'))
    assert(oldData.some((rel) => rel.endsWith('hub.sqlite')), `旧数据库未检测：${oldData.join(',')}`)
    assert(oldData.some((rel) => rel.endsWith('sources.json')), '旧 sources 未检测')
    assert(oldData.some((rel) => rel.endsWith('onboarding.json')), '旧 onboarding 未检测')
    assert(s.legacy.oldDataPreserved === true, '旧数据应标记为原样保留')
    return `${s.legacy.files.length} 个可导入文件 · oldData=${oldData.length}`
  })
  await t('旧 sources.json 只读回退到新配置', async () => {
    const s = await statusOf(legacy.base)
    assert(Array.isArray(s.roots) && s.roots.length === 1, `roots=${JSON.stringify(s.roots)}`)
    assert(lower(path.resolve(s.roots[0])) === lower(path.resolve(fixtureLegacy)), '没有读取旧 sources.json 的索引范围')
    const newSources = path.join(copyLegacy, 'data', 'sources-v0922.json')
    assert(fs.existsSync(newSources), '未生成新 sources-v0922.json')
    const values = await readJsonP(newSources)
    assert(lower(path.resolve(values[0])) === lower(path.resolve(fixtureLegacy)), '新 sources 内容异常')
    assert(sha256File(path.join(copyLegacy, 'data', 'sources.json')) === legacyHashes['data/sources.json'], '旧 sources.json 被改写')
    assert(fs.existsSync(path.join(copyLegacy, 'data', 'hub-v0922.sqlite')), '未生成独立的新数据库')
    const isolation = s.isolation || {}
    assert(isolation.database === 'hub-v0922.sqlite', `isolation.database=${isolation.database}`)
    assert(isolation.backupDir === 'backups/v0924', `isolation.backupDir=${isolation.backupDir}`)
    return '新配置独立、旧文件不动'
  })
  await t('导入旧资料为只读记忆', async () => {
    const r = await apiPost(legacy.base, '/api/memory/import-legacy')
    assert(r.status === 200 && r.data.ok !== false, `导入旧资料失败：${JSON.stringify(r.data)}`)
    assert(Number(r.data.count) >= 2, `导入 ${r.data.count} 条，应 >=2`)
    const found = await apiGet(legacy.base, '/api/memory?' + new URLSearchParams({ q: '海拉' }))
    const rows = found.data.rows || []
    const locked = rows.find((row) => row.locked === true)
    assert(locked, '导入的记忆不是只读锁定')
    assert(String(locked.source || '').includes('legacy'), '旧资料记忆来源标记异常')
    const facts = await apiGet(legacy.base, '/api/memory?' + new URLSearchParams({ q: '旧事实' }))
    assert((facts.data.rows || []).some((row) => String(row.title || '').includes('旧事实')), 'facts.json 没有导入')
    legacyLockedId = locked.id
    return `导入 ${r.data.count} 条，锁定记忆 id=${locked.id}`
  })
  await t('只读记忆不可修改或删除', async () => {
    const totalBefore = await memoryTotal(legacy.base)
    const update = await apiPost(legacy.base, '/api/memory', { id: legacyLockedId, title: '尝试改写', content: 'x' })
    assert(update.status >= 400 && update.data.ok === false, `只读记忆竟然可改（${update.status}）`)
    const del = await apiPost(legacy.base, '/api/memory', { delete: legacyLockedId })
    assert(del.status >= 400 && del.data.ok === false, `只读记忆竟然可删（${del.status}）`)
    const totalAfter = await memoryTotal(legacy.base)
    assert(totalAfter === totalBefore, `只读记忆数量变化：${totalBefore} → ${totalAfter}`)
    return '改/删均被拒绝'
  })
  await t('重复导入旧资料不产生重复记忆', async () => {
    const totalBefore = (await statusOf(legacy.base)).memories
    const r = await apiPost(legacy.base, '/api/memory/import-legacy')
    assert(r.status === 200 && r.data.ok !== false, '重复导入失败')
    const totalAfter = (await statusOf(legacy.base)).memories
    assert(totalAfter === totalBefore, `重复导入新增了记忆：${totalBefore} → ${totalAfter}`)
    return `memories=${totalAfter} 未变`
  })
  await t('运行中旧资料与旧备份零改动', async () => {
    for (const rel of legacyTracked) {
      assert(fs.existsSync(path.join(copyLegacy, rel)), `旧文件不见了：${rel}`)
      assert(sha256File(path.join(copyLegacy, rel)) === legacyHashes[rel], `旧文件被改写：${rel}`)
    }
    return `${legacyTracked.length} 个文件 sha256 一致`
  })
  await t('停止旧部署副本（第一次）', async () => {
    await stopServer(legacy)
    await waitFor(() => legacy.exited, { timeout: 8000, interval: 100, label: '旧部署服务退出' })
    legacy = null
    return '进程已退出'
  })
  await t('模拟用户手工写入带 BOM 的新配置', async () => {
    // 用户可能用记事本另存为 UTF-8 带 BOM；新版配置读取必须容忍 BOM。
    const bom = Buffer.from([0xEF, 0xBB, 0xBF])
    await writeBufP(path.join(copyLegacy, 'data', 'sources-v0922.json'), Buffer.concat([bom, Buffer.from(JSON.stringify([fixtureLegacy], null, 2), 'utf8')]))
    await writeBufP(path.join(copyLegacy, 'data', 'onboarding-v0922.json'), Buffer.concat([bom, Buffer.from(JSON.stringify({ done: true, version: VERSION }, null, 2), 'utf8')]))
    return 'sources-v0922.json / onboarding-v0922.json 均带 BOM'
  })
  await t('第二次启动：BOM 配置生效且旧备份不被删除', async () => {
    legacy = await startServer(copyLegacy, opts.port + 11, 'legacy2')
    const s = await statusOf(legacy.base)
    assert(s.onboarding && s.onboarding.done === true, '带 BOM 的 onboarding 配置没有生效')
    assert(Array.isArray(s.roots) && lower(path.resolve(s.roots[0])) === lower(path.resolve(fixtureLegacy)), '带 BOM 的 sources 配置没有生效')
    for (const rel of oldBackups) {
      assert(fs.existsSync(path.join(copyLegacy, rel)), `旧备份被删除了：${rel}`)
      assert(sha256File(path.join(copyLegacy, rel)) === legacyHashes[rel], `旧备份被改写：${rel}`)
    }
    const ownBackupDir = path.join(copyLegacy, 'data', 'backups', 'v0924')
    await waitFor(() => {
      try { return fs.readdirSync(ownBackupDir).some((name) => name.endsWith('.sqlite')) } catch { return false }
    }, { timeout: 15000, interval: 200, label: '新版自己的数据库备份生成' })
    for (const rel of oldBackups) {
      assert(sha256File(path.join(copyLegacy, rel)) === legacyHashes[rel], `轮换时改动了旧备份：${rel}`)
    }
    const ownBackups = fs.readdirSync(ownBackupDir).filter((name) => name.endsWith('.sqlite'))
    assert(ownBackups.every((name) => name.startsWith('hub-before-0.9.24-')), '新版备份文件名不在独立命名空间')
    return `旧备份 ${oldBackups.length} 个全部保留 · 新备份 ${ownBackups.length} 个`
  })
  await t('第二次启动后旧资料仍零改动', async () => {
    for (const rel of legacyTracked) {
      assert(sha256File(path.join(copyLegacy, rel)) === legacyHashes[rel], `第二次启动改动了旧文件：${rel}`)
    }
    return `${legacyTracked.length} 个文件 sha256 一致`
  })
  await t('停止旧部署副本（第二次）', async () => {
    await stopServer(legacy)
    await waitFor(() => legacy.exited, { timeout: 8000, interval: 100, label: '旧部署服务退出' })
    legacy = null
    return '进程已退出'
  })
  await t('停止后旧资料与旧备份仍零改动', async () => {
    for (const rel of legacyTracked) {
      assert(sha256File(path.join(copyLegacy, rel)) === legacyHashes[rel], `停止后旧文件被改写：${rel}`)
    }
    return `${legacyTracked.length} 个文件 sha256 一致`
  })
}

async function runPackageSection() {
  section('打包与 zip 纯净性')
  const distDir = path.join(TEMP_ROOT, 'dist')
  const candidateZip = path.join(distDir, PKG_NAME + '.zip')
  const packLog = path.join(distDir, 'pack.log')
  await t('打包脚本生成候选 zip（仅临时目录）', async () => {
    await fsp.mkdir(distDir, { recursive: true })
    const script = path.join(PKG_ROOT, 'tests', 'build-package.ps1')
    assert(fs.existsSync(script), '缺少 tests/build-package.ps1')
    const code = await runProcess(findPowerShell(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-SourcePath', PKG_ROOT, '-OutputPath', candidateZip], packLog)
    assert(code === 0, `打包脚本退出码 ${code}，日志：${packLog}`)
    assert(fs.existsSync(candidateZip), '打包脚本没有生成 zip')
    const size = fs.statSync(candidateZip).size
    assert(size > 5000, `zip 太小（${size} 字节）`)
    producedZip = candidateZip
    return `${path.basename(candidateZip)} · ${(size / 1024).toFixed(1)} KB`
  })
  await t('zip 不含 data/、数据库与运行时垃圾', async () => {
    const result = verifyZipAgainstPackage(candidateZip, PKG_ROOT)
    return `${result.count} 个条目 · ${(result.bytes / 1024).toFixed(1)} KB`
  })
  await t('zip 内关键文件与当前包目录一致', async () => {
    const zip = readZip(candidateZip)
    const prefix = PKG_NAME + '/'
    const entryByName = new Map(zip.entries.map((entry) => [entry.name, entry]))
    for (const rel of ['app/server.mjs', 'app/public/index.html', 'README.md', 'package.json']) {
      const entry = entryByName.get(prefix + rel)
      assert(entry, `zip 缺少 ${rel}`)
      const inZip = crypto.createHash('sha256').update(readZipEntry(zip, entry)).digest('hex')
      assert(inZip === sha256File(path.join(PKG_ROOT, rel)), `zip 内 ${rel} 与当前目录不一致`)
    }
    return '4 个关键文件哈希一致'
  })
  await t('自检期间包源码未被并发修改', async () => {
    const changed = []
    for (const rel of snapshotFiles) {
      const disk = path.join(PKG_ROOT, rel.replace(/\//g, path.sep))
      if (!fs.existsSync(disk)) { changed.push(rel + '（已删除）'); continue }
      if (sha256File(disk) !== snapshotHashes[rel]) changed.push(rel)
    }
    assert(changed.length === 0, `以下文件在自检期间被修改，请等 worker 收尾后复跑：${changed.join(', ')}`)
    return `${snapshotFiles.length} 个文件未变化`
  })
}

// ── 收尾 ──────────────────────────────────────────────────────────────────
async function finish() {
  for (const server of activeServers.slice()) {
    try { await stopServer(server) } catch {}
  }
  const total = summary.pass + summary.fail
  log('')
  log('────────────────────────────────────────')
  log(`总计：${total} 项 · 通过 ${summary.pass} · 失败 ${summary.fail}`)
  if (summary.fail > 0) {
    log('失败项：')
    for (const test of summary.tests.filter((item) => !item.ok)) log(`  - ${test.name}：${test.error}`)
  }
  log(`临时目录：${TEMP_ROOT}`)
  log(`报告：${path.join(TEMP_ROOT, REPORT_NAME)}`)
  if (producedZip) log(`候选 zip（未覆盖正式包）：${producedZip}`)

  const report = [
    `XINHU 数字中枢 v${VERSION} 自检报告`,
    `时间：${new Date().toISOString()}`,
    `包目录：${PKG_ROOT}`,
    `临时目录：${TEMP_ROOT}`,
    `总计：${total} 项 · 通过 ${summary.pass} · 失败 ${summary.fail}`,
    '',
    ...summary.tests.map((test) => `[${test.ok ? 'PASS' : 'FAIL'}] ${test.name} (${test.ms}ms)${test.ok ? (test.detail ? ' · ' + test.detail : '') : ' · ' + test.error}`),
    '',
    ...summary.tests.filter((test) => !test.ok).flatMap((test) => ['', `--- ${test.name} ---`, test.stack || test.error]),
  ].join('\n')
  try { await fsp.writeFile(path.join(TEMP_ROOT, REPORT_NAME), report, 'utf8') } catch {}

  const ok = summary.fail === 0
  if (!ok) {
    log('')
    log(`自检未通过（失败 ${summary.fail} 项）；已保留临时目录方便排查。`)
  } else if (!opts.keep) {
    log('')
    log('自检全部通过；清理临时目录（--keep 可保留）。')
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }) } catch (error) { log('清理临时目录失败：' + error.message) }
  } else {
    log('')
    log('自检全部通过；按 --keep 保留临时目录。')
  }
  return ok
}

async function run() {
  if (opts.help) { printHelp(); process.exitCode = 0; return }
  if (opts.zipOnly) {
    const ok = await runZipOnly()
    process.exitCode = ok ? 0 : 1
    return
  }
  try {
    await main()
  } catch (error) {
    summary.fail++
    summary.tests.push({ name: '未捕获异常', ok: false, error: error && error.message ? error.message : String(error), stack: error && error.stack ? String(error.stack) : '' })
    log('')
    log('FATAL  ' + (error && error.stack ? error.stack : error))
    for (const server of activeServers.slice()) {
      try { await stopServer(server) } catch {}
    }
    if (TEMP_ROOT) log('临时目录：' + TEMP_ROOT)
    process.exitCode = 1
    return
  }
  const ok = await finish()
  process.exitCode = ok ? 0 : 1
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  for (const server of activeServers.slice()) {
    try { server.child.kill() } catch {}
  }
  process.exitCode = 1
})

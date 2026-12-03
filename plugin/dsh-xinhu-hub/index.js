/**
 * dsh-xinhu-hub · XINHU 数字中枢 / 弧梦互通桥 DSH 插件
 *
 * 安装后自动完成：
 *   - 部署内置的 XINHU Hub（独立本地服务，默认 127.0.0.1:4787）
 *   - 启动 Hub
 *   - 提供互通桥工具（认路 / 跨工作区搜索 / 共用记忆召回 / 记住 / 读文件 / 打开）
 *   - 从 GitHub Release 自动检查并更新 Hub（SHA256 校验，失败回滚）
 *
 * 不读取 DSH 会话/账号/密钥；不修改 DSH profile。
 * 版本：1.0.1
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const inject = ['tools', 'systemPrompt']

const PLUGIN_VERSION = '1.0.1'
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_FILE = path.join(PACKAGE_DIR, 'config.json')
const PAYLOAD_DIR = path.join(PACKAGE_DIR, 'payload')
const DEFAULT_CONFIG = {
  hubHome: '',
  hubPort: 4787,
  githubRepo: '499596849-jpg/arcdream-hub',
  autoUpdate: true,
  updateIntervalHours: 6,
  assetPattern: '^XINHU-Hub-.*\\.zip$',
  allowUnverified: false,
  legacyHubRoot: '',
  legacyWorkspaceRoot: '',
}

const JSON_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

const state = {
  startedAt: Date.now(),
  child: null,
  starting: false,
  startPromise: null,
  config: null,
  hubHome: '',
  hubUrl: '',
  lastCheckAt: 0,
  latest: null,
  update: { status: 'idle', error: '', appliedAt: 0, pending: null },
  lastError: '',
}

function loadConfig() {
  const cfg = { ...DEFAULT_CONFIG }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (raw[key] !== undefined && raw[key] !== null) cfg[key] = raw[key]
    }
  } catch {}
  cfg.hubPort = Math.max(1024, Math.min(65535, Number(cfg.hubPort) || 4787))
  cfg.updateIntervalHours = Math.max(1, Math.min(168, Number(cfg.updateIntervalHours) || 6))
  cfg.autoUpdate = cfg.autoUpdate !== false
  cfg.allowUnverified = cfg.allowUnverified === true
  cfg.githubRepo = String(cfg.githubRepo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '')
  try { cfg.assetPattern = new RegExp(String(cfg.assetPattern || DEFAULT_CONFIG.assetPattern), 'i') } catch { cfg.assetPattern = /^XINHU-Hub-.*\.zip$/i }
  state.config = cfg
  state.hubHome = path.resolve(cfg.hubHome || process.env.XINHU_HUB_HOME || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'xinhu-hub'))
  state.hubUrl = `http://127.0.0.1:${cfg.hubPort}`
  return cfg
}
function fmtError(error) { return String(error && error.message ? error.message : error).slice(0, 500) }
function exists(file) { try { return fs.existsSync(file) } catch { return false } }
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return fallback } }
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}
function appDir() { return path.join(state.hubHome, 'app') }
function serverFile() { return path.join(appDir(), 'server.mjs') }
function versionFile() { return path.join(state.hubHome, 'version.json') }
function localVersion() { return String(readJson(versionFile(), {}).version || '0.0.0') }

function copyDirSync(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) copyDirSync(src, dst)
    else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
    }
  }
}
function ensureInstalled() {
  if (exists(serverFile()) && exists(path.join(appDir(), 'public', 'index.html'))) return { installed: false, version: localVersion() }
  if (!exists(path.join(PAYLOAD_DIR, 'app', 'server.mjs'))) throw new Error('插件内置 Hub payload 缺失')
  fs.mkdirSync(state.hubHome, { recursive: true })
  const tmp = appDir() + '.installing-' + Date.now()
  copyDirSync(path.join(PAYLOAD_DIR, 'app'), tmp)
  if (exists(appDir())) {
    const backup = appDir() + '.bak-' + Date.now()
    try { fs.renameSync(appDir(), backup) } catch {}
  }
  fs.renameSync(tmp, appDir())
  const payloadVersion = String(readJson(path.join(PAYLOAD_DIR, 'version.json'), {}).version || '0.0.0')
  writeJson(versionFile(), { version: payloadVersion, installedAt: Date.now(), source: 'bundled' })
  return { installed: true, version: payloadVersion }
}

async function hubFetch(pathname, options = {}, timeoutMs = 4000) {
  const res = await fetch(state.hubUrl + pathname, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!res.ok || (data && data.ok === false)) {
    throw new Error((data && data.error) || (data && data.raw) || ('HTTP ' + res.status))
  }
  return data
}
async function hubPing(timeoutMs = 900) {
  try {
    const data = await hubFetch('/api/status', {}, timeoutMs)
    return data && data.ok ? data : null
  } catch { return null }
}
function pidFile() { return path.join(state.hubHome, 'hub.pid') }
function readManagedPid() {
  try { return Number(fs.readFileSync(pidFile(), 'utf8').trim()) || 0 } catch { return 0 }
}
function managedHubPids() {
  const ids = new Set()
  try {
    if (process.platform === 'win32') {
      const target = path.join(state.hubHome, 'app', 'server.mjs').replace(/'/g, "''")
      const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','electron.exe','DeepSeek Harness.exe') -and $_.CommandLine -and $_.CommandLine -like '*${target}*' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8', windowsHide: true })
      String(out.stdout || '').split(/\r?\n/).forEach((line) => { const n = Number(line.trim()); if (n > 0) ids.add(n) })
    } else {
      const out = spawnSync('pgrep', ['-f', path.join(state.hubHome, 'app', 'server.mjs')], { encoding: 'utf8', windowsHide: true })
      String(out.stdout || '').split(/\r?\n/).forEach((line) => { const n = Number(line.trim()); if (n > 0) ids.add(n) })
    }
  } catch {}
  const filePid = readManagedPid()
  if (filePid > 0) ids.add(filePid)
  if (state.child && state.child.pid) ids.add(state.child.pid)
  return [...ids]
}
function processMatchesHub(pid) {
  if (!pid) return false
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', `try { (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine } catch { '' }`], { encoding: 'utf8', windowsHide: true })
      const cmd = String(out.stdout || '').toLowerCase()
      return cmd.includes('server.mjs') && cmd.includes(path.basename(state.hubHome).toLowerCase())
    }
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('server.mjs')
  } catch { return false }
}
function stopManagedHub() {
  const pids = managedHubPids()
  state.child = null
  let killed = false
  for (const pid of pids) {
    if (!processMatchesHub(pid)) continue
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else process.kill(pid, 'SIGTERM')
      killed = true
    } catch {}
  }
  try { fs.unlinkSync(pidFile()) } catch {}
  return killed
}
function startLog(line) {
  try {
    fs.mkdirSync(state.hubHome, { recursive: true })
    fs.appendFileSync(path.join(state.hubHome, 'hub-start.log'), new Date().toISOString() + ' ' + line + '\n')
  } catch {}
}
function nodeExecutable() {
  const candidates = [
    process.env.XINHU_NODE_EXE,
    process.env.NODE_EXE,
    'C:\\Program Files\\nodejs\\node.exe',
    path.join(path.dirname(process.execPath), 'node.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate } catch {}
  }
  try {
    const out = spawnSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true })
    const first = String(out.stdout || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean)
    if (first && exists(first)) return first
  } catch {}
  return process.execPath
}
async function _startHub() {
  if (state.starting) return await waitForHub(120000)
  let status = await hubPing(500)
  if (status) return status
  startLog('startHub hubHome=' + state.hubHome + ' server=' + serverFile() + ' pids=' + managedHubPids().join(','))
  // A large Hub database can take more than a few seconds to open or index.
  // Never kill an existing managed Hub just because /api/status is briefly
  // slow: that would turn a healthy indexing Hub into an update rollback.
  if (managedHubPids().length) {
    status = await waitForHub(120000).catch(() => null)
    if (status) return status
    throw new Error('Hub 进程仍在，但暂时没有响应（可能正在索引）；稍后重试，不会重启它')
  }
  if (!exists(serverFile())) ensureInstalled()
  state.starting = true
  try {
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      XINHU_HUB_NO_BROWSER: '1',
      XINHU_HUB_NO_AUTO_INDEX: '1',
      XINHU_HUB_SKIP_BACKUP: '1',
      XINHU_HUB_PORT: String(state.config.hubPort),
    }
    let child
    try {
      // Prefer the real node.exe. In a DSH desktop host process.execPath is the
      // Electron executable; ELECTRON_RUN_AS_NODE works for most plugins, but a
      // Hub with a large SQLite index has been observed to accept the port and
      // then stop answering. node.exe is the stable choice when it is available.
      const exe = nodeExecutable()
      const args = [serverFile()]
      const opts = { cwd: state.hubHome, detached: true, stdio: 'ignore', windowsHide: true, env }
      if (path.basename(exe).toLowerCase() === path.basename(process.execPath).toLowerCase()) opts.env = { ...env, ELECTRON_RUN_AS_NODE: '1' }
      const outFd = fs.openSync(path.join(state.hubHome, 'hub-start.log'), 'a')
      opts.stdio = ['ignore', outFd, outFd]
      startLog('spawn exe=' + exe + ' node=' + (exe !== process.execPath))
      child = spawn(exe, args, opts)
      try { fs.closeSync(outFd) } catch {}
    } catch (error) {
      startLog('spawn-node-error=' + fmtError(error))
      child = spawn(process.execPath, [serverFile()], { cwd: state.hubHome, detached: true, stdio: 'ignore', windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } })
    }
    child.on('error', (error) => startLog('child-error=' + fmtError(error)))
    child.on('exit', (code, signal) => startLog('child-exit code=' + code + ' signal=' + signal + ' pid=' + child.pid))
    child.unref()
    state.child = child
    try { fs.writeFileSync(pidFile(), String(child.pid), 'utf8') } catch {}
    startLog('spawned pid=' + child.pid)
  } finally {
    state.starting = false
  }
  return await waitForHub(120000)
}
function startHub() {
  if (state.startPromise) return state.startPromise
  state.startPromise = _startHub().finally(() => { state.startPromise = null })
  return state.startPromise
}
async function waitForHub(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300))
    const status = await hubPing(700)
    if (status) return status
  }
  throw new Error('XINHU Hub 启动超时')
}
function stopOwnHub() {
  return stopManagedHub()
}

/* ---------- GitHub release update ---------- */
function versionParts(value) {
  return String(value || '').replace(/^v/i, '').split(/[.+-]/).map((x) => Number(x) || 0)
}
function versionGt(a, b) {
  const aa = versionParts(a), bb = versionParts(b)
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if ((aa[i] || 0) !== (bb[i] || 0)) return (aa[i] || 0) > (bb[i] || 0)
  }
  return false
}
async function githubLatest() {
  const repo = state.config.githubRepo
  if (!repo) throw new Error('未配置 githubRepo')
  const headers = { 'user-agent': 'dsh-xinhu-hub/' + PLUGIN_VERSION, accept: 'application/vnd.github+json' }
  if (process.env.GITHUB_TOKEN) headers.authorization = 'Bearer ' + process.env.GITHUB_TOKEN
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, { headers, signal: AbortSignal.timeout(12000) })
  if (!res.ok) throw new Error('GitHub Release 检查失败：HTTP ' + res.status)
  const releases = await res.json()
  const candidates = []
  for (const release of Array.isArray(releases) ? releases : []) {
    if (release.draft || release.prerelease) continue
    const version = String(release.tag_name || release.name || '').replace(/^v/i, '')
    const asset = (release.assets || []).find((item) => state.config.assetPattern.test(String(item.name || '')))
    if (!version || !asset) continue
    candidates.push({ release, version, asset })
  }
  if (!candidates.length) throw new Error('GitHub Release 里没有匹配的 Hub 包')
  candidates.sort((a, b) => versionGt(a.version, b.version) ? -1 : (versionGt(b.version, a.version) ? 1 : 0))
  const { release, version, asset } = candidates[0]
  const digest = asset && typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(asset.digest) ? asset.digest.slice(7) : ''
  return {
    repo, tag: release.tag_name || '', version,
    name: release.name || '', publishedAt: release.published_at || '',
    asset: { id: asset.id, name: asset.name, size: asset.size, url: asset.browser_download_url, digest },
  }
}
function extractZip(zipFile, dest) {
  fs.mkdirSync(dest, { recursive: true })
  if (process.platform === 'win32') {
    const quote = (s) => "'" + String(s).replace(/'/g, "''") + "'"
    const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Expand-Archive -LiteralPath ${quote(zipFile)} -DestinationPath ${quote(dest)} -Force`], { windowsHide: true, stdio: 'ignore' })
    if (result.status !== 0) throw new Error('解压失败（Expand-Archive）')
    return
  }
  const result = spawnSync('unzip', ['-o', zipFile, '-d', dest], { windowsHide: true, stdio: 'ignore' })
  if (result.status !== 0) throw new Error('解压失败（unzip）')
}
function findServerRoot(root) {
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    if (exists(path.join(dir, 'server.mjs')) && path.basename(dir) === 'app') return dir
    if (depth >= 4) continue
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) if (entry.isDirectory() && entry.name !== 'data' && entry.name !== 'node_modules') stack.push({ dir: path.join(dir, entry.name), depth: depth + 1 })
  }
  return ''
}
async function applyRelease(release) {
  if (!release.asset) throw new Error('Release 里没有匹配的 Hub zip 资源')
  if (!release.asset.digest && !state.config.allowUnverified) throw new Error('Release 资源没有 GitHub SHA256 digest；为避免供应链风险，默认不更新')
  const downloads = path.join(state.hubHome, 'downloads')
  const staging = path.join(state.hubHome, 'staging-' + Date.now())
  fs.mkdirSync(downloads, { recursive: true })
  const zipFile = path.join(downloads, `xinhu-hub-${release.version}.zip`)
  const res = await fetch(release.asset.url, { headers: { 'user-agent': 'dsh-xinhu-hub/' + PLUGIN_VERSION }, signal: AbortSignal.timeout(120000) })
  if (!res.ok) throw new Error('下载 Hub 更新失败：HTTP ' + res.status)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (release.asset.digest) {
    const actual = crypto.createHash('sha256').update(buffer).digest('hex')
    if (actual.toLowerCase() !== release.asset.digest.toLowerCase()) throw new Error('Hub 更新 SHA256 校验失败')
  }
  fs.writeFileSync(zipFile, buffer)
  extractZip(zipFile, staging)
  const stagedApp = findServerRoot(staging)
  if (!stagedApp) throw new Error('更新包里找不到 app/server.mjs')
  const oldVersionData = readJson(versionFile(), {})
  const oldVersion = String(oldVersionData.version || '')
  // Stop every Hub process that belongs to this managed directory, even if it
  // is currently hung and /api/status does not answer. Otherwise the new Hub
  // would hit EADDRINUSE and the update would silently leave two processes.
  if (managedHubPids().length) {
    if (!stopManagedHub()) throw new Error('Hub 当前由外部启动，自动更新需要先关闭它')
    await new Promise((r) => setTimeout(r, 900))
    if (managedHubPids().length) {
      await new Promise((r) => setTimeout(r, 900))
      if (managedHubPids().length) throw new Error('旧 Hub 进程未能停止，已中止更新')
    }
  }
  const backup = appDir() + '.bak-' + release.version + '-' + Date.now()
  let moved = false
  try {
    if (exists(appDir())) { fs.renameSync(appDir(), backup); moved = true }
    fs.cpSync(stagedApp, appDir(), { recursive: true })
  } catch (error) {
    try {
      if (moved && exists(backup)) { if (exists(appDir())) fs.rmSync(appDir(), { recursive: true, force: true }); fs.renameSync(backup, appDir()) }
    } catch {}
    throw error
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
  }
  writeJson(versionFile(), { version: release.version, updatedAt: Date.now(), source: release.tag || 'github-release' })
  try {
    const started = await startHub()
    if (!started || String(started.version) !== String(release.version)) {
      throw new Error('新版本启动后版本号异常：' + String((started && started.version) || 'unknown'))
    }
  } catch (error) {
    try { stopManagedHub() } catch {}
    await new Promise((r) => setTimeout(r, 500))
    try {
      if (exists(appDir())) fs.rmSync(appDir(), { recursive: true, force: true })
      if (exists(backup)) fs.renameSync(backup, appDir())
    } catch {}
    try { writeJson(versionFile(), oldVersionData) } catch {}
    try { await startHub() } catch {}
    throw new Error('新版本启动失败，已回滚：' + fmtError(error))
  }
  state.update = { status: 'updated', error: '', appliedAt: Date.now(), version: release.version }
  return { ok: true, version: release.version }
}
async function checkForUpdate({ apply = false } = {}) {
  state.lastCheckAt = Date.now()
  try {
    const release = await githubLatest()
    state.latest = release
    const current = localVersion()
    const newer = release.version && versionGt(release.version, current)
    if (!newer) {
      state.update = { status: 'current', error: '', appliedAt: state.update.appliedAt || 0, version: current }
      return { ok: true, updateAvailable: false, current, latest: release.version, asset: release.asset ? release.asset.name : '' }
    }
    const result = { ok: true, updateAvailable: true, current, latest: release.version, asset: release.asset ? release.asset.name : '', applied: false }
    if (apply) {
      const applied = await applyRelease(release)
      result.applied = true
      result.version = applied.version
      state.update = { status: 'updated', error: '', appliedAt: Date.now(), version: applied.version }
    } else {
      state.update = { status: 'available', error: '', appliedAt: state.update.appliedAt || 0, pending: release.version }
    }
    return result
  } catch (error) {
    state.update = { ...state.update, status: 'error', error: fmtError(error) }
    return { ok: false, error: fmtError(error) }
  }
}

/* ---------- Hub bridge API ---------- */
async function ensureOnboarding(status) {
  if (!status || !status.onboarding || status.onboarding.done !== false) return status
  try {
    await hubFetch('/api/onboarding', { method: 'POST', body: JSON.stringify({ done: true, useDefaultRoots: false }) }, 6000)
    return await hubPing(1200) || status
  } catch { return status }
}
async function ensureHub() {
  const status = await startHub()
  return await ensureOnboarding(status)
}
async function bridgeRoute(instruction) {
  await ensureHub()
  return hubFetch('/api/bridge/route', { method: 'POST', body: JSON.stringify({ instruction }) }, 8000)
}
async function bridgeSearch(q, limit = 20) {
  await ensureHub()
  const data = await hubFetch('/api/search?' + new URLSearchParams({ q, limit: String(limit) }), {}, 8000)
  if (data && Array.isArray(data.rows) && data.rows.length) return { ...data, source: 'hub' }
  const legacy = legacySearch(q, limit)
  return legacy || { ...data, source: 'hub' }
}
function legacySearch(q, limit) {
  const root = state.config.legacyHubRoot
  if (!root) return null
  const dbFile = path.join(root, 'data', 'index', 'hub.db')
  if (!exists(dbFile)) return null
  let db
  try {
    db = new DatabaseSync(dbFile, { readOnly: true })
    db.exec('PRAGMA busy_timeout=2000')
    const like = '%' + String(q).replace(/[\\%_]/g, '\\$&') + '%'
    const prefix = path.join(state.config.legacyWorkspaceRoot || '') + path.sep
    const prefixLike = prefix.replace(/[\\%_]/g, '\\$&') + '%'
    const rows = db.prepare("SELECT path,name,dir,ext,size,mtime,root,project FROM files WHERE (name LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\') AND path LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT ?").all(like, like, prefixLike, Math.max(1, Math.min(50, Number(limit) || 20)))
    return {
      ok: true,
      rows: rows.map((row) => ({ path: row.path, name: row.name, dir: row.dir, ext: row.ext, size: row.size, mtime: row.mtime, root: row.root, project: row.project })),
      total: rows.length,
      mode: 'legacy-index',
      source: 'ArcDreamHub index',
      hint: 'XINHU Hub 还没建自己的索引，本次先查旧 ArcDreamHub 索引；在 Hub 里选工作区后会自动建新索引。',
    }
  } catch { return null } finally { try { db && db.close() } catch {} }
}
async function bridgeRecall(q = '', date = '', limit = 20) {
  await ensureHub()
  return hubFetch('/api/bridge/recall?' + new URLSearchParams({ q, date, limit: String(limit) }), {}, 8000)
}
async function bridgeImport(ids) {
  await ensureHub()
  return hubFetch('/api/bridge/import-memory', { method: 'POST', body: JSON.stringify({ ids }) }, 8000)
}
async function bridgeRemember(content, title = '', kind = 'note') {
  await ensureHub()
  return hubFetch('/api/bridge/remember', { method: 'POST', body: JSON.stringify({ content, title, kind }) }, 8000)
}
async function bridgeRead(file) {
  await ensureHub()
  return hubFetch('/api/bridge/read?' + new URLSearchParams({ path: file }), {}, 8000)
}
async function bridgeOpen(target) {
  await ensureHub()
  return hubFetch('/api/bridge/open', { method: 'POST', body: JSON.stringify({ path: target }) }, 5000)
}
async function hubStatus() {
  const started = await startHub()
  await ensureOnboarding(started)
  let status = started
  try { status = await hubPing(3000) || started } catch {}
  let bridge = null
  try { bridge = await hubFetch('/api/bridge/status', {}, 5000) } catch {}
  return {
    pluginVersion: PLUGIN_VERSION,
    hubUrl: state.hubUrl,
    hubHome: state.hubHome,
    localVersion: localVersion(),
    running: true,
    status,
    bridge,
    update: state.update,
    latest: state.latest ? { version: state.latest.version, tag: state.latest.tag, asset: state.latest.asset && state.latest.asset.name } : null,
    tools: ['xinhu_hub_status', 'xinhu_hub_open', 'xinhu_hub_update', 'xinhu_bridge_route', 'xinhu_bridge_search', 'xinhu_bridge_recall', 'xinhu_bridge_import', 'xinhu_bridge_remember', 'xinhu_bridge_read', 'xinhu_bridge_open'],
  }
}

/* ---------- Tools ---------- */
const TOOLS = [
  {
    name: 'xinhu_hub_status',
    description: 'XINHU 数字中枢 / 弧梦互通桥状态：Hub 版本、地址、索引/工作区、共用记忆、自动更新状态。安装本插件后直接可用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { return await hubStatus() },
  },
  {
    name: 'xinhu_hub_open',
    description: '打开 XINHU 数字中枢的本地网页（会确保 Hub 已启动）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      await ensureHub()
      try {
        if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', state.hubUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
        else if (process.platform === 'darwin') spawn('open', [state.hubUrl], { detached: true, stdio: 'ignore' }).unref()
        else spawn('xdg-open', [state.hubUrl], { detached: true, stdio: 'ignore' }).unref()
      } catch {}
      return { ok: true, url: state.hubUrl }
    },
  },
  {
    name: 'xinhu_hub_update',
    description: '检查并安装 XINHU Hub 更新。来源是插件配置里的 GitHub Release；只接受带 SHA256 digest 的包，失败会回滚。',
    parameters: { type: 'object', properties: { apply: { type: 'boolean', description: 'true=发现新版就安装；false=只检查' } }, additionalProperties: false },
    async execute(args = {}) { return await checkForUpdate({ apply: args.apply === true }) },
  },
  {
    name: 'xinhu_bridge_route',
    description: '互通桥认路：一句指令 → 最可能的工作区、执行目录、样例文件。只读。',
    parameters: { type: 'object', properties: { instruction: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['instruction'], additionalProperties: false },
    async execute(args) { return await bridgeRoute(String(args.instruction || '').trim()) },
  },
  {
    name: 'xinhu_bridge_search',
    description: '在 XINHU Hub 已索引的跨工作区范围里按文件名/路径/正文搜索。',
    parameters: { type: 'object', properties: { q: { type: 'string', minLength: 1, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['q'], additionalProperties: false },
    async execute(args) { return await bridgeSearch(String(args.q || ''), args.limit || 20) },
  },
  {
    name: 'xinhu_bridge_recall',
    description: '召回弧梦互通桥的共用记忆（默认不含 QQ 来源）。',
    parameters: { type: 'object', properties: { q: { type: 'string', maxLength: 300 }, date: { type: 'string', maxLength: 10 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
    async execute(args) { return await bridgeRecall(String(args.q || ''), String(args.date || ''), args.limit || 20) },
  },
  {
    name: 'xinhu_bridge_import',
    description: '把互通桥召回结果中的指定记忆导入 Hub 记忆区（只读锁定）。',
    parameters: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 100 } }, required: ['ids'], additionalProperties: false },
    async execute(args) { return await bridgeImport(args.ids || []) },
  },
  {
    name: 'xinhu_bridge_remember',
    description: '用户明确说“记住”时，把内容写入共用记忆库（会先隐去常见凭据）。',
    parameters: { type: 'object', properties: { content: { type: 'string', minLength: 1, maxLength: 8000 }, title: { type: 'string', maxLength: 200 }, kind: { type: 'string', maxLength: 40 } }, required: ['content'], additionalProperties: false },
    async execute(args) { return await bridgeRemember(String(args.content || ''), String(args.title || ''), String(args.kind || 'note')) },
  },
  {
    name: 'xinhu_bridge_read',
    description: '读取互通桥范围内的文本文件（≤512KB）。',
    parameters: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['path'], additionalProperties: false },
    async execute(args) { return await bridgeRead(String(args.path || '')) },
  },
  {
    name: 'xinhu_bridge_open',
    description: '在资源管理器打开互通桥范围内的文件或目录。',
    parameters: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['path'], additionalProperties: false },
    async execute(args) { return await bridgeOpen(String(args.path || '')) },
  },
]

function bootstrap() {
  ensureInstalled()
  // Check update before starting a cold Hub; if it is already running, leave it
  // alone and only record that an update is available until the next restart.
  setTimeout(async () => {
    try {
      const status = await hubPing(700)
      if (state.config.autoUpdate) {
        const check = await checkForUpdate({ apply: false })
        if (check.updateAvailable) {
          if (status) {
            const stopped = stopManagedHub()
            if (stopped) {
              await new Promise((r) => setTimeout(r, 700))
              await checkForUpdate({ apply: true })
            }
          } else {
            await checkForUpdate({ apply: true })
          }
        }
      }
      await startHub()
      const started = await hubPing(1500)
      await ensureOnboarding(started)
    } catch (error) {
      state.lastError = fmtError(error)
    }
  }, 200)
}

export function apply(ctx) {
  loadConfig()
  state.startedAt = Date.now()
  const disposers = []
  for (const tool of TOOLS) {
    const run = tool.execute
    disposers.push(ctx.tools.register({
      ...tool,
      output: JSON_OUTPUT,
      execute: async (args) => {
        try {
          const result = await run(args || {})
          return JSON.parse(JSON.stringify(result === undefined ? { ok: true } : result))
        } catch (error) {
          return { ok: false, error: fmtError(error), hint: '检查 XINHU Hub 是否已安装/启动；可调用 xinhu_hub_status。' }
        }
      },
    }))
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    disposers.push(ctx.systemPrompt.section({
      name: 'xinhu-hub-bridge',
      order: 855,
      text: () => 'XINHU 数字中枢 / 弧梦互通桥已由 dsh-xinhu-hub 插件托管（默认 http://127.0.0.1:4787）。需要跨工作区找文件/认路/翻共用记忆时，优先用 xinhu_bridge_route、xinhu_bridge_search、xinhu_bridge_recall、xinhu_bridge_read；只有用户明确说“记住”时才调用 xinhu_bridge_remember。Hub 更新走 GitHub Release 自动检查，失败会回滚。',
    }))
  }
  const cleanup = () => {
    for (const dispose of disposers) { try { dispose && dispose() } catch {} }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      bootstrap()
      const hours = Math.max(1, Number(state.config.updateIntervalHours) || 6)
      const timer = setInterval(async () => {
        try {
          if (!state.config.autoUpdate) return
          const status = await hubPing(700)
          if (!status) await checkForUpdate({ apply: true })
          else await checkForUpdate({ apply: false })
        } catch {}
      }, hours * 3600 * 1000)
      if (timer.unref) timer.unref()
      return () => { clearInterval(timer); cleanup(); stopOwnHub() }
    })
  } else {
    bootstrap()
  }
}

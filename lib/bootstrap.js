/**
 * First-run bootstrap for an npm-installed bundle.
 *
 * npm packages ship code only (crawled EPLAN help pages are not redistributed
 * inside the npm tarball). On activation, when any default documentation DB is
 * missing from `data/`, the bundle downloads the prebuilt index archive from the
 * project's GitHub Release in the background and extracts it atomically, and
 * resolves a working Python interpreter into `runtime/python-path.txt`.
 *
 * Everything here is best-effort and non-throwing towards the caller: a machine
 * without network or Python still activates the host plugin normally.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const INDEX_ZIP_URL =
  'https://github.com/shangyunqiang1/DSH_Eplan/releases/download/offline-indexes-v0.2.3/DSH_Eplan-offline-indexes.zip'

// SQLite indexes used by the four documentation rows that ship enabled.
// eplan2025-guide.sqlite + eecpro-help.sqlite + eplan2025.sqlite ~ 50 MB raw.
export const DEFAULT_DBS = ['eplan2025.sqlite', 'eplan2025-guide.sqlite', 'eecpro-help.sqlite']

const inflight = new Map()
const states = new Map()
let pythonCache = { root: null, value: undefined }

function dataDirOf(root) {
  return process.env.EPLAN_DATA_DIR || path.join(root, 'data')
}

export function missingIndexes(root) {
  const dir = dataDirOf(root)
  return DEFAULT_DBS.filter((f) => {
    try {
      const st = fs.statSync(path.join(dir, f))
      return !st.isFile() || st.size === 0
    } catch {
      return true
    }
  })
}

export function getBootstrapStatus(root) {
  const python = resolvePython(root, { write: false })
  const st = states.get(path.resolve(root))
  const missing = missingIndexes(root)
  return {
    pythonResolved: python || null,
    missingIndexes: missing,
    indexes: st || { state: missing.length === 0 ? 'ready' : 'pending', missing, error: null },
  }
}

function runCapture(cmd, args, timeoutMs = 6000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/** Find a real Python interpreter (not the Microsoft Store stub) that has sqlite3. */
export function resolvePython(root, { write = true } = {}) {
  const key = path.resolve(root)
  if (pythonCache.root === key && pythonCache.value !== undefined) {
    if (pythonCache.value && write) writePythonFile(root, pythonCache.value)
    return pythonCache.value
  }
  const runtimeFile = path.join(root, 'runtime', 'python-path.txt')
  const tryExe = (exe) => {
    if (!exe || typeof exe !== 'string') return null
    const clean = exe.trim().replace(/^"|"$/g, '')
    if (!clean || !path.isAbsolute(clean) || !fs.existsSync(clean)) return null
    const out = runCapture(clean, ['-c', 'import sqlite3,sys;sys.stdout.write(sys.executable)'])
    return out && out.trim() ? clean : null
  }

  let found = null
  try {
    if (fs.existsSync(runtimeFile)) {
      const existing = tryExe(fs.readFileSync(runtimeFile, 'utf8').split(/\r?\n/)[0])
      if (existing) { found = existing; pythonCache = { root: key, value: found }; if (write) writePythonFile(root, found); return found }
    }
  } catch { /* fall through */ }

  const candidates = []
  if (process.env.EPLAN_DSH_PYTHON) candidates.push(process.env.EPLAN_DSH_PYTHON)
  // `py -3` resolves the official python.org launcher even when PATH is broken.
  const fromPy = runCapture('py', ['-3', '-c', 'import sys;sys.stdout.write(sys.executable)'])
  if (fromPy && fromPy.trim()) candidates.push(fromPy.trim())
  const whereOut = runCapture('where.exe', ['python'])
  if (whereOut) {
    for (const line of whereOut.split(/\r?\n/)) {
      const p = line.trim()
      if (p && !/\\WindowsApps\\/i.test(p)) candidates.push(p)
    }
  }
  for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'), 'C:\\Program Files']) {
    if (!base) continue
    try {
      for (const child of fs.readdirSync(base)) {
        if (/^Python3/i.test(child)) candidates.push(path.join(base, child, 'python.exe'))
      }
    } catch { /* dir absent */ }
  }

  for (const cand of [...new Set(candidates)]) {
    const ok = tryExe(cand)
    if (ok) { found = ok; break }
  }
  pythonCache = { root: key, value: found }
  if (found && write) writePythonFile(root, found)
  return found
}

function writePythonFile(root, pythonExe) {
  try {
    const dir = path.join(root, 'runtime')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'python-path.txt')
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim() : ''
    if (current !== pythonExe) fs.writeFileSync(file, pythonExe, 'ascii')
  } catch { /* read-only install dir: launcher falls back to python on PATH */ }
}

function extractZip(zipPath, stageDir) {
  try {
    execFileSync('tar.exe', ['-xf', zipPath, '-C', stageDir], { windowsHide: true, timeout: 120000, stdio: 'ignore' })
    return
  } catch { /* try PowerShell Expand-Archive below */ }
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${stageDir.replace(/'/g, "''")}' -Force`],
    { windowsHide: true, timeout: 180000, stdio: 'ignore' },
  )
}

/**
 * Ensure the default offline indexes exist. Resolves to a status object and
 * never rejects. Pass `options.zipPath` in tests to skip the network download.
 */
export function ensureOfflineIndexes(root, options = {}) {
  const key = path.resolve(root)
  if (inflight.has(key)) return inflight.get(key)
  const missing = missingIndexes(root)
  const prev = states.get(key)
  if (missing.length === 0) {
    const ready = { state: 'ready', missing: [], error: null, finishedAt: (prev && prev.finishedAt) || new Date().toISOString() }
    states.set(key, ready)
    return Promise.resolve(ready)
  }

  const log = (msg) => {
    try { if (typeof options.log === 'function') options.log(msg) } catch { /* ignore */ }
  }
  const st = { state: 'downloading', missing, error: null, startedAt: new Date().toISOString() }
  states.set(key, st)

  const job = (async () => {
    const dataDir = dataDirOf(root)
    fs.mkdirSync(dataDir, { recursive: true })
    let tmpZip = null
    let stageDir = null
    try {
      if (options.zipPath) {
        tmpZip = options.zipPath
      } else {
        const baseUrl = options.url || INDEX_ZIP_URL
        // Try the origin URL first, then public GitHub download accelerators (same
        // approach as dshmarket). Never accept an HTML error page served as HTTP 200.
        const prefixes = [
          '',
          process.env.DSHM_GITHUB_PROXY ? process.env.DSHM_GITHUB_PROXY.replace(/\/+$/, '') + '/' : null,
          'https://gh-proxy.com/',
          'https://ghproxy.net/',
        ].filter((p, i, arr) => p !== null && arr.indexOf(p) === i)
        const candidates = [...new Set(prefixes.map((p) => p + baseUrl))]
        tmpZip = path.join(os.tmpdir(), `dsh-eplan-indexes-${process.pid}-${Date.now()}.zip`)
        let lastErr = null
        let downloaded = false
        for (const candidate of candidates) {
          try {
            log(`[dsh-eplan] downloading offline documentation indexes (~40 MB) from ${candidate.slice(0, 60)}...`)
            const resp = await fetch(candidate, {
              redirect: 'follow',
              signal: AbortSignal.timeout(options.timeoutMs || 150000),
              headers: { 'user-agent': 'dsh-eplan-index-bootstrap' },
            })
            if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`)
            await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmpZip))
            const size = fs.statSync(tmpZip).size
            const head = Buffer.alloc(4)
            const fd = fs.openSync(tmpZip, 'r')
            try { fs.readSync(fd, head, 0, 4, 0) } finally { fs.closeSync(fd) }
            if (size < 1024 * 1024 || head[0] !== 0x50 || head[1] !== 0x4b) {
              throw new Error(`not a valid zip archive (size=${size})`)
            }
            downloaded = true
            break
          } catch (err) {
            lastErr = err
            try { if (fs.existsSync(tmpZip)) fs.rmSync(tmpZip, { force: true }) } catch { /* ignore */ }
            log(`[dsh-eplan] source failed (${String((err && err.message) || err)}), trying next mirror...`)
          }
        }
        if (!downloaded) throw lastErr || new Error('all download mirrors failed')
      }
      st.state = 'extracting'
      stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eplan-index-stage-'))
      extractZip(tmpZip, stageDir)
      // The release archive stores entries under data/; also tolerate flat archives.
      const stagedData = fs.existsSync(path.join(stageDir, 'data')) ? path.join(stageDir, 'data') : stageDir
      let installed = 0
      for (const f of DEFAULT_DBS) {
        const target = path.join(dataDir, f)
        if (fs.existsSync(target) && fs.statSync(target).size > 0) continue // never overwrite an existing DB
        const src = path.join(stagedData, f)
        if (!fs.existsSync(src)) continue
        const tmpTarget = target + `.installing-${process.pid}`
        fs.copyFileSync(src, tmpTarget)
        fs.renameSync(tmpTarget, target)
        installed += 1
      }
      const remaining = missingIndexes(root)
      const finalState = {
        state: remaining.length === 0 ? 'ready' : 'error',
        installed,
        missing: remaining,
        error: remaining.length === 0 ? null : `Archive did not provide: ${remaining.join(', ')}`,
        finishedAt: new Date().toISOString(),
      }
      states.set(key, finalState)
      log(finalState.state === 'ready'
        ? `[dsh-eplan] offline documentation indexes ready (${installed} file(s) installed); reload documentation MCP clients to pick them up`
        : `[dsh-eplan] offline index extraction incomplete: ${finalState.error}`)
      return finalState
    } catch (err) {
      const finalState = {
        state: 'error',
        missing: missingIndexes(root),
        error: String((err && err.message) || err),
        finishedAt: new Date().toISOString(),
      }
      states.set(key, finalState)
      log(`[dsh-eplan] offline index bootstrap failed (non-fatal, retry on next start): ${finalState.error}`)
      return finalState
    } finally {
      try { if (!options.zipPath && tmpZip && fs.existsSync(tmpZip)) fs.rmSync(tmpZip, { force: true }) } catch { /* ignore */ }
      try { if (stageDir && fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })().finally(() => {
    inflight.delete(key)
  })

  inflight.set(key, job)
  return job
}

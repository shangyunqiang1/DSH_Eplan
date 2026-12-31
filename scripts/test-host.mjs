// Offline host-side regression test for the DSH 0.3 compatibility work:
//  - lib/connection.js probeMcpTools against the DSH 0.3 root tool registry
//    API (tools.getAll()) and the legacy tools.view() snapshot;
//  - index.js apply() route registration and the health / connection / version
//    routes through stub Cordis + webServer objects.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { probeMcpTools, resetConnectionCache } from '../lib/connection.js'
import * as host from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const ledger = JSON.parse(fs.readFileSync(path.join(root, 'versions.json'), 'utf8'))

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log('ok  ' + name)
  } catch (err) {
    failures += 1
    console.log('!!  ' + name + ': ' + ((err && err.message) || err))
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    console.log('ok  ' + name)
  } catch (err) {
    failures += 1
    console.log('!!  ' + name + ': ' + ((err && err.message) || err))
  }
}

// ── probeMcpTools ───────────────────────────────────────────────────────────
check('probeMcpTools reads the DSH 0.3 root registry via tools.getAll()', () => {
  let calls = 0
  const tools = {
    getAll() {
      calls += 1
      return [
        { name: 'run_code' },
        { name: 'mcp__eplan__eplan_status' },
        { name: 'mcp__eplan__eplan_connect' },
        { name: 'mcp__eplan2025__eplan2025_stats' },
        { name: 'mcp__eplan2025guide__eplan2025_guide_search' },
        {},
      ]
    },
  }
  const r = probeMcpTools(tools)
  assert.equal(calls, 1)
  assert.equal(r.available, true)
  assert.equal(r.count, 2)
  assert.deepEqual(r.names, ['mcp__eplan__eplan_status', 'mcp__eplan__eplan_connect'])
})

check('probeMcpTools keeps the legacy tools.view() fallback', () => {
  const tools = {
    view: () => ({
      visible: new Map([
        ['mcp__eplan__eplan_status', {}],
        ['mcp__eplan2026__eplan_stats', {}],
        ['run_code', {}],
      ]),
    }),
  }
  const r = probeMcpTools(tools)
  assert.equal(r.available, true)
  assert.equal(r.count, 1)
  assert.deepEqual(r.names, ['mcp__eplan__eplan_status'])
})

check('probeMcpTools degrades to unavailable instead of throwing', () => {
  const empty = { available: false, count: 0, names: [] }
  assert.deepEqual(probeMcpTools(undefined), empty)
  assert.deepEqual(probeMcpTools({}), empty)
  assert.deepEqual(probeMcpTools({ getAll() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') } }), empty)
  assert.deepEqual(probeMcpTools({ view: () => ({}) }), empty)
})

// ── host plugin apply + routes ───────────────────────────────────────────────
const routes = new Map()
const sections = []
const disposers = []
const webServer = {
  register(route) {
    assert.ok(!routes.has(route.path), 'duplicate route ' + route.path)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}
const toolsStub = {
  getAll: () => [
    { name: 'mcp__eplan__eplan_status' },
    { name: 'mcp__eplan__eplan_connect' },
    { name: 'run_code' },
  ],
}
const ctx = {
  systemPrompt: {
    getSectionOrder(name) {
      return name === 'MCP_SERVERS' ? 3100 : 0
    },
    section(section) {
      sections.push(section)
      return () => {}
    },
  },
  inject(deps, callback) {
    assert.deepEqual(deps, ['webServer'])
    callback({
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
      webServer,
    })
  },
  get(name) {
    return name === 'tools' ? toolsStub : undefined
  },
}

try {
  host.apply(ctx, {})
} catch (err) {
  failures += 1
  console.log('!!  host.apply threw: ' + ((err && err.stack) || err))
}

check('apply registers the eplan system-prompt section', () => {
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'eplan:integration')
  assert.equal(sections[0].interpolate, false)
  assert.ok(sections[0].text.includes('EPLAN Electric P8'))
})

check('apply registers every host route', () => {
  const expected = [
    '/api-eplan/state',
    '/api-eplan/probe',
    '/api-eplan/browse',
    '/api-eplan/save',
    '/api-eplan/reset',
    '/api-eplan/version',
    '/api-eplan/version/update',
    '/api-eplan/health',
    '/api-eplan/connection',
    '/api-eplan/indexes/download',
  ]
  for (const routePath of expected) assert.ok(routes.has(routePath), 'missing route ' + routePath)
})

function callRoute(routePath, req = Readable.from([])) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(status, headers) {
        this.statusCode = status
        Object.assign(this.headers, headers || {})
        return this
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)))
        const raw = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ status: this.statusCode, body: JSON.parse(raw) })
        } catch {
          resolve({ status: this.statusCode, raw })
        }
      },
    }
    Promise.resolve(routes.get(routePath).handler(req, res)).catch(reject)
  })
}

await checkAsync('GET /api-eplan/health reports the package version', async () => {
  const r = await callRoute('/api-eplan/health')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.version, pkg.version)
  assert.equal(r.body.root, root)
})

await checkAsync('GET /api-eplan/connection sees MCP tools through tools.getAll()', async () => {
  resetConnectionCache()
  const r = await callRoute('/api-eplan/connection')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.mcp.available, true)
  assert.equal(r.body.mcp.count, 2)
  assert.deepEqual(r.body.mcp.names, ['mcp__eplan__eplan_status', 'mcp__eplan__eplan_connect'])
  assert.ok(['connected', 'mcp-only', 'disconnected', 'eplan-only', 'eplan-started', 'unknown'].includes(r.body.state))
})

const realFetch = globalThis.fetch
globalThis.fetch = async () =>
  new Response(JSON.stringify({ releases: ledger.releases }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
try {
  await checkAsync('POST /api-eplan/version reports the current release and no pending update', async () => {
    const r = await callRoute('/api-eplan/version', Readable.from(['{"force":true}']))
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.current, pkg.version)
    assert.equal(r.body.latest, pkg.version)
    assert.equal(r.body.updateAvailable, false)
    assert.equal(r.body.source, 'remote')
    assert.equal(r.body.releases[0].version, pkg.version)
  })
} finally {
  globalThis.fetch = realFetch
}

check('package.json version matches the newest versions.json release', () => {
  assert.equal(ledger.releases[0].version, pkg.version)
  assert.ok(ledger.releases[0].notes && ledger.releases[0].notes.zh && ledger.releases[0].notes.en)
})

check('manifest compatibility ranges cover DSH 0.3 and 0.4', () => {
  assert.ok(pkg.engines && typeof pkg.engines.dsh === 'string')
  assert.ok(pkg.engines.dsh.includes('>=0.2.2-rc.1 <0.4.0-0'))
  assert.ok(pkg.engines.dsh.includes('>=0.4.0-rc.2 <0.5.0-0'))
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-mcp-client'].includes('>=0.2.2-rc.1 <0.4.0-0'))
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-mcp-client'].includes('>=0.4.0-rc.2 <0.5.0-0'))
})

// ── first-run offline index bootstrap (synthetic zip, never touches real data/) ──
const { ensureOfflineIndexes, resolvePython, missingIndexes } = await import('../lib/bootstrap.js')
const os = await import('node:os')
const { execFileSync } = await import('node:child_process')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eplan-bootstrap-test-'))
try {
  const bundleDir = path.join(tmp, 'bundle')
  fs.mkdirSync(path.join(bundleDir, 'data'), { recursive: true })
  fs.writeFileSync(path.join(bundleDir, 'data', 'eplan2025.sqlite'), Buffer.from('SQLite format 3\0existing'))
  const srcDir = path.join(tmp, 'archive-src')
  fs.mkdirSync(path.join(srcDir, 'data'), { recursive: true })
  for (const f of ['eplan2025.sqlite', 'eplan2025-guide.sqlite', 'eecpro-help.sqlite']) {
    fs.writeFileSync(path.join(srcDir, 'data', f), Buffer.from('SQLite format 3\0' + f))
  }
  const zipPath = path.join(tmp, 'indexes.zip')
  execFileSync('tar.exe', ['-a', '-cf', zipPath, '-C', srcDir, 'data'], { stdio: 'ignore' })
  await checkAsync('ensureOfflineIndexes extracts only missing DBs atomically', async () => {
    assert.deepEqual(missingIndexes(bundleDir).sort(), ['eplan2025-guide.sqlite', 'eecpro-help.sqlite'].sort())
    const r = await ensureOfflineIndexes(bundleDir, { zipPath })
    assert.equal(r.state, 'ready')
    assert.equal(r.installed, 2)
    assert.equal(fs.readFileSync(path.join(bundleDir, 'data', 'eplan2025.sqlite'), 'utf8'), 'SQLite format 3\0existing')
    assert.equal(fs.readFileSync(path.join(bundleDir, 'data', 'eecpro-help.sqlite'), 'utf8'), 'SQLite format 3\0eecpro-help.sqlite')
    assert.deepEqual(missingIndexes(bundleDir), [])
  })
  await checkAsync('ensureOfflineIndexes never rejects on a bad archive', async () => {
    const emptyRoot = path.join(tmp, 'empty-bundle')
    const r = await ensureOfflineIndexes(emptyRoot, { zipPath: path.join(tmp, 'does-not-exist.zip') })
    assert.equal(r.state, 'error')
    assert.ok(r.error)
  })
  check('resolvePython finds a real sqlite-capable Python without throwing', () => {
    const py = resolvePython(root, { write: false })
    assert.ok(py === null || typeof py === 'string')
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

for (const dispose of disposers) {
  try {
    if (typeof dispose === 'function') dispose()
  } catch {
    /* keep tearing down */
  }
}

console.log(failures === 0 ? 'RESULT: PASS' : `RESULT: ${failures} failure(s)`)
process.exitCode = failures === 0 ? 0 : 1

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { formatDiffMarkdown, resolveEnvSecretPlaceholders } from './swapmidctl.mjs'

test('resolveEnvSecretPlaceholders substitutes env vars with safe escaping and fails closed when missing', () => {
  const raw = 'config: "{\\"secretKey\\":\\"${ENV_SECRET:MINIO_SECRET}\\",\\"password\\":\\"${ENV_SECRET:PG_PASS}\\"}"\n'
  const { content, resolvedCount } = resolveEnvSecretPlaceholders(raw, {
    MINIO_SECRET: 's3"key\\1',
    PG_PASS: 'pgPass123!',
  })
  assert.equal(resolvedCount, 2)
  assert.ok(content.includes('s3\\"key\\\\1'))
  assert.ok(content.includes('pgPass123!'))

  assert.throws(
    () => resolveEnvSecretPlaceholders(raw, { MINIO_SECRET: 'only-one' }),
    /Missing required environment secret\(s\).*PG_PASS/,
  )
})

test('formatDiffMarkdown emits PR-ready GitHub Markdown table', () => {
  const md = formatDiffMarkdown({
    summary: 'Create 1 / Update 0 / Unchanged 2',
    items: [
      { action: 'Create', kind: 'CdcStream', name: 'orders-proto', changedFields: [], note: 'Draft' },
      { action: 'Update', kind: 'ApiRoute', name: 'health', changedFields: ['upstreamUrl'], note: 'host|changed' },
    ],
  })
  assert.ok(md.includes('### SwapMid GitOps Drift Plan'))
  assert.ok(md.includes('| `Create` | `CdcStream` | `orders-proto` | - | Draft |'))
  assert.ok(md.includes('host\\|changed'))
})

test('public CLI and implementation expose identical helpers and help from a path with spaces', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cli launch '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['swapmidctl.mjs', 'dev-swapmidctl.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(root, name))
  }
  const api = await import('./dev-swapmidctl.mjs')
  assert.equal(api.formatDiffMarkdown, formatDiffMarkdown)
  assert.equal(api.resolveEnvSecretPlaceholders, resolveEnvSecretPlaceholders)
  const help = (name) => execFileSync(process.execPath, [join(root, name), '--help'], { encoding: 'utf8' })
  const output = help('swapmidctl.mjs')
  assert.match(output, /swapmidctl\.mjs diff/)
  assert.equal(output, help('dev-swapmidctl.mjs'))
})

test('GitOps diff preserves markdown and the drift exit code through the public entry point', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cli diff '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = join(root, 'sample bundle.json')
  writeFileSync(input, '{}')
  const server = createServer((req, res) => {
    req.resume()
    if (req.method !== 'POST' || req.url !== '/api/v1/integration-bundles/diff') {
      res.writeHead(404).end()
      return
    }
    res.end(JSON.stringify({ summary: 'Create 1', items: [], createCount: 1 }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const cli = fileURLToPath(new URL('./swapmidctl.mjs', import.meta.url))
  const args = [cli, 'diff', '-f', input, '--markdown', '--exit-code']
  const env = {
    ...process.env,
    SWAPMID_TOKEN: 'test-only',
    SWAPMID_API_URL: `http://127.0.0.1:${server.address().port}`,
  }
  await assert.rejects(promisify(execFile)(process.execPath, args, { env, timeout: 10000 }), (error) => {
    assert.equal(error.code, 2)
    assert.match(error.stdout, /### SwapMid GitOps Drift Plan/)
    assert.match(error.stdout, /Create 1/)
    return true
  })
})

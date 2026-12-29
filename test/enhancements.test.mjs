import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { apply } from '../index.js'

async function withServer(handler, fn) {
  const requests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      const entry = { method: req.method, url: req.url, body }
      requests.push(entry)
      const reply = handler(entry) ?? { status: 200, body: {} }
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try { return await fn(`http://127.0.0.1:${port}`, requests) } finally { server.close() }
}

function makeCtx() {
  const handlers = new Map()
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (t) => tools.push(t) },
    on(event, fn) { handlers.set(event, fn) },
    effect(fn) { return fn() },
    systemPrompt: { getSectionOrder: () => 900, section: () => () => {} },
  }
  return { ctx, handlers, tools }
}

const session = { id: 'sess-x', header: { cwd: '/tmp/dsh-test' } }
const userMessage = (text) => ({ id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

test('auto-action on successful write tool, not on read-only command or failure', async () => {
  await withServer((entry) => {
    if (entry.url.endsWith('/actions')) return { status: 201, body: { action: { id: 'act-1' } } }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const { ctx, handlers } = makeCtx()
    apply(ctx, { url, project: 'data', autoAction: true, recall: false, capture: false })
    handlers.get('session/created')?.(session)
    await new Promise((r) => setImmediate(r))
    const emit = (name, args, isError = false) => handlers.get('tools/result')?.(
      { name, arguments: args, agent: { session } }, { isError, content: [], output: {} })
    emit('bash', { command: 'ls -la' })
    emit('file_write', { path: '/tmp/a.md' }, true)
    emit('bash', { command: 'make check' })
    emit('bash', { command: 'cd /workspace && sleep 15; echo done' })
    emit('file_edit', { path: '/tmp/b.md' })
    await new Promise((r) => setTimeout(r, 60))
    await new Promise((r) => setTimeout(r, 50))
    const created = requests.filter((r) => r.url.endsWith('/actions'))
    assert.equal(created.length, 2)
    assert.equal(requests.filter((r) => r.url.endsWith('/actions/update')).length, 2)
  })
})

test('conditional graph enrichment appended when query matches a concept', async () => {
  await withServer((entry) => {
    if (entry.url.endsWith('/graph/query')) return { status: 200, body: { nodes: [{ name: '冷链仓' }] } }
    if (entry.url.endsWith('/search')) return { status: 200, body: { results: [] } }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const { ctx, handlers } = makeCtx()
    apply(ctx, { url, project: 'data', graphRecall: true, capture: false })
    handlers.get('session/created')?.(session)
    await new Promise((r) => setImmediate(r))
    const decision = await handlers.get('agent/pre-step')?.(
      { agent: { session }, messages: [userMessage('冷链仓盘点问题')], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage('冷链仓盘点问题')] }))
    assert.ok(requests.some((r) => r.url.endsWith('/graph/query')))
    assert.match(decision.messages.at(-1).content[0].text, /<agentmemory-graph>[\s\S]*冷链仓/)
  })
})

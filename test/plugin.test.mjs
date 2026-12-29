import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply } = await import('../index.js')

function makeCtx() {
  const handlers = new Map()
  const disposers = []
  const warnings = []
  const sections = []
  const ctx = {
    logger: { warn: (m) => warnings.push(m) },
    on(event, fn) { handlers.set(event, fn) },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    systemPrompt: {
      getSectionOrder: () => 900,
      section: (s) => { sections.push(s); return () => {} },
    },
    handlers, warnings, sections, disposers,
  }
  return ctx
}

async function withServer(handler, fn) {
  const requests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined
      const entry = { method: req.method, url: req.url, auth: req.headers.authorization, body }
      requests.push(entry)
      const reply = handler(entry) ?? { status: 200, body: {} }
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return await fn(`http://127.0.0.1:${port}`, requests)
  } finally {
    server.close()
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function session(id = 'sess-1') {
  return { id, header: { cwd: '/tmp/dsh-test' } }
}

function userMessage(text) {
  return { id: 'm-' + Math.random(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

const SEARCH_RESULTS = [
  { obsId: 'hsm_a', layer: 'memory', memoryType: 'fact', narrative: '用户偏好简洁直接的中文回复。', score: 0.9 },
  { obsId: 'hsm_b', layer: 'memory', memoryType: 'fact', narrative: 'NAS 是 UGREEN DXP4800。', score: 0.8 },
]

test('session/created posts session/start with cwd and project', async () => {
  await withServer((req) => {
    if (req.url.endsWith('/session/start')) return { status: 200, body: { session: {}, context: '' } }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, secret: 'sekret', project: 'data', agentId: 'dsh' })
    ctx.handlers.get('session/created')(session())
    await delay(80)
    const start = requests.find((r) => r.url.endsWith('/session/start'))
    assert.ok(start, 'session/start was called')
    assert.equal(start.body.sessionId, 'sess-1')
    assert.equal(start.body.cwd, '/tmp/dsh-test')
    assert.equal(start.body.project, 'data')
    assert.equal(start.body.agentId, 'dsh')
    assert.equal(start.auth, 'Bearer sekret')
    for (const d of ctx.disposers) await d()
  })
})

test('user/message and assistant/message are captured as prompt_submit and stop', async () => {
  await withServer(() => ({ status: 200, body: { success: true } }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', recall: false })
    const s = session('sess-2')
    ctx.handlers.get('session/created')(s)
    ctx.handlers.get('session/event')(s, {
      seq: 1, type: 'user/message', time: Date.now(),
      data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '帮我看看插件' }], source: { kind: 'user' } },
    })
    ctx.handlers.get('session/event')(s, {
      seq: 2, type: 'assistant/message', time: Date.now(),
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } },
    })
    await delay(100)
    const observes = requests.filter((r) => r.url.endsWith('/observe'))
    const submit = observes.find((r) => r.body.hookType === 'prompt_submit')
    const stop = observes.find((r) => r.body.hookType === 'stop')
    assert.ok(submit, 'prompt_submit captured')
    assert.equal(submit.body.data.prompt, '帮我看看插件')
    assert.ok(stop, 'stop captured')
    assert.equal(stop.body.data.last_assistant_message, '好的')
    for (const d of ctx.disposers) await d()
  })
})

test('injected agentmemory message is not captured back', async () => {
  await withServer(() => ({ status: 200, body: {} }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data' })
    const s = session('sess-3')
    ctx.handlers.get('session/created')(s)
    ctx.handlers.get('session/event')(s, {
      seq: 3, type: 'user/message', time: Date.now(),
      data: { id: 'x', role: 'user', content: [{ type: 'text', text: 'recall text' }], source: { kind: 'agentmemory', form: 'recall' } },
    })
    await delay(60)
    const submits = requests.filter((r) => r.url.endsWith('/observe') && r.body.hookType === 'prompt_submit')
    assert.equal(submits.length, 0)
    for (const d of ctx.disposers) await d()
  })
})

test('agent/pre-step recalls for the current prompt and injects a sourced user message', async () => {
  await withServer((req) => {
    if (req.url.endsWith('/search')) return { status: 200, body: { results: SEARCH_RESULTS, matched_count: 2 } }
    if (req.url.endsWith('/context')) return { status: 200, body: { context: '<agentmemory-context project="data">pinned</agentmemory-context>' } }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', readAgentId: '*', recall: true })
    const s = session('sess-4')
    ctx.handlers.get('session/created')(s)
    const decision = await ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage('DSH 插件怎么写')] }),
    )
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 2)
    const injected = decision.messages[1]
    assert.equal(injected.role, 'user')
    assert.equal(injected.source.kind, 'agentmemory')
    assert.match(injected.content[0].text, /agentmemory-recall/)
    assert.match(injected.content[0].text, /NAS 是 UGREEN DXP4800/)
    const search = requests.find((r) => r.url.endsWith('/search'))
    assert.equal(search.body.query, 'DSH 插件怎么写')
    assert.equal(search.body.agentId, '*')
    assert.equal(search.body.project, 'data')
    assert.equal(search.body.format, 'narrative')
    const contextCall = requests.find((r) => r.url.endsWith('/context'))
    assert.equal(contextCall.body.agentId, '*')
    for (const d of ctx.disposers) await d()
  })
})

test('repeated recall dedupes already-injected observations', async () => {
  await withServer((req) => {
    if (req.url.endsWith('/search')) return { status: 200, body: { results: SEARCH_RESULTS } }
    return { status: 200, body: {} }
  }, async (url) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', sessionContext: false })
    const s = session('sess-5')
    ctx.handlers.get('session/created')(s)
    const run = () => ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage('同一个问题')] }),
    )
    const first = await run()
    assert.equal(first.messages.length, 2)
    const second = await run()
    assert.equal(second.messages.length, 1, 'no duplicate injection')
    for (const d of ctx.disposers) await d()
  })
})

test('tool-only steps and rejected steps do not trigger recall', async () => {
  await withServer((req) => ({ status: 200, body: { results: SEARCH_RESULTS } }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data' })
    const s = session('sess-6')
    ctx.handlers.get('session/created')(s)
    const toolOnly = await ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [{ id: 't', role: 'tool', content: [{ type: 'text', text: 'x' }], source: { kind: 'tool' } }] }),
    )
    assert.equal(toolOnly.messages.length, 1)
    const rejected = await ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'reject' }),
    )
    assert.equal(rejected.kind, 'reject')
    assert.equal(requests.filter((r) => r.url.endsWith('/search')).length, 0)
    for (const d of ctx.disposers) await d()
  })
})

test('tool/call + tool/result are captured and memory_* tools are filtered', async () => {
  await withServer(() => ({ status: 201, body: { success: true } }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', recall: false })
    const s = session('sess-7')
    ctx.handlers.get('session/created')(s)
    ctx.handlers.get('session/event')(s, { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } })
    ctx.handlers.get('session/event')(s, { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'out' }], isError: false } } })
    ctx.handlers.get('session/event')(s, { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'memory_recall', arguments: '{}' } })
    ctx.handlers.get('session/event')(s, { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'x' }], isError: false } } })
    await delay(100)
    const observes = requests.filter((r) => r.url.endsWith('/observe'))
    const toolUse = observes.find((r) => r.body.hookType === 'post_tool_use')
    assert.ok(toolUse)
    assert.equal(toolUse.body.data.tool_name, 'bash')
    assert.equal(toolUse.body.data.tool_output, 'out')
    assert.equal(observes.filter((r) => r.body.data?.tool_name === 'memory_recall').length, 0)
    for (const d of ctx.disposers) await d()
  })
})

test('system prompt section is registered with stable text', async () => {
  await withServer(() => ({ status: 200, body: {} }), async (url) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data' })
    assert.equal(ctx.sections.length, 1)
    assert.equal(ctx.sections[0].name, 'agentmemory:usage')
    assert.equal(ctx.sections[0].interpolate, false)
    assert.match(ctx.sections[0].text, /agentmemory-recall/)
    for (const d of ctx.disposers) await d()
  })
})

test('failed observations spill to the spool file and are retried', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'am-spool-'))
  let failObserve = true
  await withServer((req) => {
    if (req.url.endsWith('/observe')) {
      return failObserve ? { status: 503, body: {} } : { status: 201, body: { success: true } }
    }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', recall: false, spoolPath: join(dir, 'spool.jsonl') })
    const s = session('sess-8')
    ctx.handlers.get('session/created')(s)
    ctx.handlers.get('session/event')(s, { seq: 1, type: 'user/message', time: Date.now(), data: { id: 'u', role: 'user', content: [{ type: 'text', text: '离线测试' }], source: { kind: 'user' } } })
    await delay(80)
    const { readFileSync } = await import('node:fs')
    const lines = readFileSync(join(dir, 'spool.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(lines.length, 1, 'spooled one observation')
    assert.equal(JSON.parse(lines[0]).body.hookType, 'prompt_submit')
    for (const d of ctx.disposers) await d()
  })
})

test('inbox prefetch is reused by the following pre-step (one search request)', async () => {
  await withServer((req) => {
    if (req.url.endsWith('/search')) return { status: 200, body: { results: SEARCH_RESULTS } }
    return { status: 200, body: {} }
  }, async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', sessionContext: false })
    const s = session('sess-9')
    ctx.handlers.get('session/created')(s)
    ctx.handlers.get('agent/inbox/inserted')({ agent: { session: s }, message: userMessage('预取测试') })
    const decision = await ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage('预取测试')] }),
    )
    assert.equal(decision.messages.length, 2)
    assert.equal(requests.filter((r) => r.url.endsWith('/search')).length, 1)
    for (const d of ctx.disposers) await d()
  })
})

test('trivial prompts skip recall entirely; slash commands too', async () => {
  await withServer((req) => ({ status: 200, body: { results: SEARCH_RESULTS } }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', sessionContext: false })
    const s = session('sess-10')
    ctx.handlers.get('session/created')(s)
    const run = (text) => ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage(text)] }),
    )
    for (const text of ['继续', '好的', 'ok', '1', '/clear']) {
      const d = await run(text)
      assert.equal(d.messages.length, 1, `no injection for ${text}`)
    }
    assert.equal(requests.filter((r) => r.url.endsWith('/search')).length, 0)
    for (const d of ctx.disposers) await d()
  })
})

test('the same prompt is only searched once per session', async () => {
  await withServer((req) => ({ status: 200, body: { results: SEARCH_RESULTS } }), async (url, requests) => {
    const ctx = makeCtx()
    apply(ctx, { url, project: 'data', sessionContext: false })
    const s = session('sess-11')
    ctx.handlers.get('session/created')(s)
    const run = () => ctx.handlers.get('agent/pre-step')(
      { agent: { session: s }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMessage('重复的问题')] }),
    )
    await run()
    await run()
    assert.equal(requests.filter((r) => r.url.endsWith('/search')).length, 1)
    for (const d of ctx.disposers) await d()
  })
})

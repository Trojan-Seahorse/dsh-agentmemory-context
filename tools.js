/**
 * dsh-agentmemory-context — optional tool registration (B plan).
 *
 * Uses DSH's own `defineTool` / `ctx.tools.register` from `@deepseek-ai/dsh-tools`,
 * resolved lazily so the plugin still loads in unit tests without the DSH runtime.
 *
 * Three small tools, all `deferLoading: true` (never bloat the default tool list):
 *  - memory_note   : explicit save (POST /agentmemory/remember)
 *  - memory_ask    : explicit query (POST /agentmemory/search)
 *  - action_done   : record a completed action (actions + actions/update)
 *
 * The plugin fills project / agentId / sessionId automatically; the model only
 * supplies the semantic payload.
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function loadDshTools() {
  try {
    return require('@deepseek-ai/dsh-tools')
  } catch {
    return null
  }
}

const textBlock = (text) => [{ type: 'text', text }]
const renderText = (_args, value) => textBlock(typeof value === 'string' ? value : JSON.stringify(value))

function defineOurTools(post, stateForSession, cfg, recordAutoAction) {
  const { defineTool } = loadDshTools() ?? {}
  if (!defineTool) return []

  const resolveScope = (sessionId) => {
    const state = sessionId ? stateForSession(sessionId) : undefined
    return {
      project: state?.project ?? cfg.project,
      agentId: cfg.agentId,
      sessionId,
    }
  }

  const tool = (name, description, parameters, execute, extra = {}) => defineTool({
    name,
    description,
    parameters,
    deferLoading: true,
    output: { schema: { type: 'string' }, render: renderText },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id
      const scope = resolveScope(sessionId)
      return execute(args, scope, exec)
    },
    ...extra,
  })

  const tools = [
    tool(
      'memory_note',
      'Save an important insight, decision or preference to long-term memory. Project and identity are filled automatically.',
      {
        content: { type: 'string', required: true, description: 'The insight or decision to remember' },
        type: { type: 'string', description: 'Optional memory type: fact, pattern, preference, workflow, architecture, bug' },
        concepts: { type: 'array', items: { type: 'string' }, description: 'Optional concept tags' },
      },
      async (args, scope, exec) => {
        const body = {
          content: String(args.content || '').trim(),
          ...(args.type ? { type: String(args.type) } : {}),
          ...(Array.isArray(args.concepts) ? { concepts: args.concepts.map(String) } : {}),
          ...(scope.project ? { project: scope.project } : {}),
          agentId: scope.agentId,
          sessionId: scope.sessionId,
        }
        if (!body.content) return 'memory_note: content is empty'
        const r = await post('/remember', body, exec?.signal)
        const id = r.body?.memory?.id || r.body?.id || '(saved)'
        return r.status === 200 || r.status === 201
          ? `Saved to memory: ${id}`
          : `memory_note failed (HTTP ${r.status})`
      },
    ),
    tool(
      'memory_ask',
      'Search past memories and observations explicitly. Project and cross-agent scope are filled automatically.',
      {
        query: { type: 'string', required: true, description: 'What to look for' },
        limit: { type: 'number', description: 'Max results (default 5)' },
      },
      async (args, scope, exec) => {
        const query = String(args.query || '').trim()
        if (!query) return 'memory_ask: query is empty'
        const r = await post('/search', {
          query,
          limit: Math.max(1, Math.min(20, Number(args.limit) || 5)),
          ...(scope.project ? { project: scope.project } : {}),
          format: 'narrative',
          token_budget: cfg.recallBudget,
          agentId: cfg.readAgentId,
        }, exec?.signal, cfg.recallTimeoutMs)
        const results = Array.isArray(r.body?.results) ? r.body.results : []
        if (results.length === 0) return 'No relevant memories found.'
        return results.map((item, i) => {
          const line = (typeof item.narrative === 'string' && item.narrative.trim())
            || (typeof item.title === 'string' && item.title.trim()) || JSON.stringify(item)
          return `${i + 1}. ${line.slice(0, 400)}`
        }).join('\n')
      },
    ),
    tool(
      'action_done',
      'Record a completed work item so it can crystallize into a crystal and lessons. Project and identity are filled automatically.',
      {
        title: { type: 'string', required: true, description: 'Short title of the completed work' },
        result: { type: 'string', description: 'Outcome description' },
      },
      async (args, scope, exec) => {
        const title = String(args.title || '').trim()
        if (!title) return 'action_done: title is empty'
        const created = await post('/actions', {
          title,
          description: args.result ? String(args.result) : '',
          ...(scope.project ? { project: scope.project } : {}),
          createdBy: scope.agentId,
        }, exec?.signal)
        const id = created.body?.action?.id || created.body?.id
        if (!id) return `action_done: create failed (HTTP ${created.status})`
        const updated = await post('/actions/update', {
          actionId: id,
          status: 'done',
          result: args.result ? String(args.result) : '',
        }, exec?.signal)
        if (updated.status === 200) recordAutoAction?.(scope.sessionId, title)
        return updated.status === 200
          ? `Action completed: ${id}`
          : `action_done: update failed (HTTP ${updated.status})`
      },
    ),
  ]
  return tools
}

export function registerOptionalTools(ctx, helpers) {
  const tools = defineOurTools(helpers.post, helpers.sessionState, helpers.cfg, helpers.recordAutoAction)
  if (tools.length === 0) return
  for (const tool of tools) {
    ctx.tools?.register?.(tool)
  }
  try {
    ctx.logger?.info?.(`agentmemory-context: registered ${tools.length} deferred tools`)
  } catch {}
}

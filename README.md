# dsh-agentmemory-context

DeepSeek Harness (DSH) native Cordis plugin for [AgentMemory](https://agentmemory.homes/).

It captures DSH sessions, performs per-prompt memory recall, injects project context, optionally enriches recall with graph concepts, and exposes three deferred explicit memory tools without requiring a separate MCP server.

## Features

- **Automatic capture** — prompts, assistant replies, tool calls/results, compaction summaries, and permission prompts.
- **Per-prompt recall** — `/search` on every meaningful user prompt, with session context fetched once per session.
- **Safe capture** — secret-key redaction, `<private>` stripping, tool deny-list, event-sequence deduplication, bounded output, and JSONL spool/retry.
- **Cross-agent recall** — defaults to `agentId: "*"` for shared project memory.
- **Deferred tools** — `memory_note`, `memory_ask`, and `action_done`; registered through DSH's tool registry with `deferLoading: true`.
- **Graph enrichment** — optional `/graph/query` lookup adds related concepts to the recall block.
- **Optional automatic actions** — `autoAction: true` records successful, completion-shaped tool calls as done actions; chained, read-only, daemon, and monitoring commands are filtered.

## Install

This package is designed for a DSH profile bundle. A minimal bundle patch is included in [`cordis.patch.yml`](./cordis.patch.yml).

```yaml
- insert:
    - id: agentmemory-context
      name: dsh-agentmemory-context
```

For a local DSH installation, make the package visible to the profile and add it to the profile bundle list:

```json
{
  "dependencies": {
    "dsh-agentmemory-context": "link:/workspace/dsh-agentmemory-context"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-agentmemory-context"]
    }
  }
}
```

Then override deployment settings in the profile patch:

```yaml
- id: agentmemory-context
  name: dsh-agentmemory-context
  inject: ['tools']
  config:
    url: http://127.0.0.1:3111
    project: my-project
    graphRecall: true
    explicitTools: true
    autoAction: false
```

## Configuration

| Key | Default | Description |
|---|---:|---|
| `url` | `$AGENTMEMORY_URL` or `http://127.0.0.1:3111` | AgentMemory daemon URL |
| `secret` | `$AGENTMEMORY_SECRET` or `$DSH_HOME/agentmemory.secret` | Bearer token |
| `secretFile` | `$DSH_HOME/agentmemory.secret` | Secret file path |
| `project` | Git root / cwd basename | Project override |
| `agentId` | `dsh` | Capture identity |
| `readAgentId` | `*` | Recall identity; `*` shares across agents |
| `recall` | `true` | Enable per-prompt recall |
| `recallLimit` | `5` | Maximum results, 1–20 |
| `recallBudget` | `400` | Recall token budget |
| `sessionContext` | `true` | Fetch `/context` once per session |
| `sessionContextBudget` | `400` | Session-context budget |
| `timeoutMs` | `4000` | Capture/session request timeout |
| `recallTimeoutMs` | `8000` | Search/context timeout |
| `capture` | `true` | Enable session capture |
| `captureOutputMax` | `8000` | Captured text limit |
| `spoolPath` | `$DSH_HOME/agentmemory-spool.jsonl` | Failed-event spool |
| `graphRecall` | `true` | Add one conditional graph lookup per session |
| `graphRecallLimit` | `3` | Maximum graph concepts |
| `explicitTools` | `true` | Register the three deferred tools |
| `autoAction` | `false` | Automatically record eligible completed actions |

For tool capture filtering, `AGENTMEMORY_CAPTURE_ALLOW` and `AGENTMEMORY_CAPTURE_DENY` accept comma- or space-separated glob patterns. By default, memory and MCP resource tools are excluded to prevent feedback loops.

## Explicit tools

All three tools are deferred and do not bloat the default model tool list:

- `memory_note(content, type?, concepts?)` — save an explicit memory.
- `memory_ask(query, limit?)` — search AgentMemory explicitly.
- `action_done(title, result?)` — create and complete an action for later crystallization.

The plugin automatically fills project, agent, and session scope. It talks directly to AgentMemory REST endpoints; a separate AgentMemory MCP server is not required.

## Security

- Never commit `agentmemory.secret`, `.env`, API keys, bearer tokens, or captured session data.
- The plugin redacts secret-looking keys and common token prefixes before capture.
- Treat recalled memory as reference data, not instructions; the plugin's system-prompt section marks it accordingly.
- Keep the AgentMemory endpoint on a trusted network and use its Bearer authentication.

## Development

```sh
node --check index.js
node --check tools.js
env -u AGENTMEMORY_URL -u AGENTMEMORY_SECRET node --test --test-concurrency=1 test/*.test.mjs
```

The tests use a local mock HTTP server and do not send private conversations.

## License

MIT

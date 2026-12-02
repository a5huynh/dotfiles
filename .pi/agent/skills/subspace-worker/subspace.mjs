#!/usr/bin/env node
// Work as an external worker in Subspace, through its agent API (/api/agent).
// No dependencies: Node's built-in fetch. See SKILL.md.
//
//   node subspace.mjs whoami
//   node subspace.mjs inbox [--wait 30]
//   node subspace.mjs turns
//   node subspace.mjs turn <turn> [--system] [--messages N]
//   node subspace.mjs tools <turn> [tool]
//   node subspace.mjs call <turn> <tool> '<json input>'   (or - to read it from stdin)
//   node subspace.mjs reply <turn> '<text>'                (or - to read it from stdin)

const BASE = (process.env.SUBSPACE_URL || 'https://subspace.discus-musical.ts.net').replace(/\/+$/, '')
const TOKEN = process.env.SUBSPACE_TOKEN

function die(message, code = 1) {
  console.error(message)
  process.exit(code)
}

async function api(method, path, body) {
  if (!TOKEN) die('SUBSPACE_TOKEN is not set: make a token under the worker\'s Agent access settings (see SKILL.md).')
  let res
  try {
    res = await fetch(`${BASE}/api/agent${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch (e) {
    die(`can't reach ${BASE}: ${e.cause?.message ?? e.message}`)
  }
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) die(`${method} ${path}: ${res.status} ${data?.error ?? text}`, res.status === 404 ? 4 : 1)
  return data
}

async function stdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function flag(args, name, fallback) {
  const i = args.indexOf(name)
  if (i === -1) return fallback
  const value = args[i + 1]
  args.splice(i, 2)
  return value
}

function place(p) {
  if (!p) return '?'
  if (p.kind === 'dm') return `DM with user ${p.user || '(shared)'}`
  if (p.kind === 'other') return p.key
  return `${p.kind} ${p.id}`
}

function printTurn(t) {
  console.log(`── turn ${t.id}`)
  console.log(`   where:   ${place(t.place)}`)
  console.log(`   started: ${t.started_at}${t.waiting ? '' : '  (a tool call is running)'}`)
  console.log(`   tools:   ${t.tools.join(', ')}`)
  console.log('   prompt:')
  for (const line of (t.prompt || '(none)').split('\n')) console.log(`     ${line}`)
}

/** A message's content, short: text whole, tool calls and results summarized. */
function printMessage(m) {
  const parts = m.content.map((b) => {
    switch (b.type) {
      case 'text':
        return b.text.includes('<system-reminder>') ? null : b.text
      case 'tool_use':
        return `[call ${b.name} ${JSON.stringify(b.input).slice(0, 200)}]`
      case 'tool_result': {
        const text = (b.content || []).map((c) => c.text ?? `[${c.type}]`).join(' ')
        return `[result${b.is_error ? ' (error)' : ''}: ${text.slice(0, 300)}]`
      }
      case 'image':
        return '[image]'
      default:
        return null
    }
  })
  const text = parts.filter(Boolean).join('\n')
  if (text) console.log(`${m.role === 'user' ? '▶ subspace' : '◀ worker'}  ${m.timestamp}\n${text}\n`)
}

/** A JSON schema's properties, one line each. */
function printSchema(schema) {
  const required = new Set(schema?.required ?? [])
  for (const [name, prop] of Object.entries(schema?.properties ?? {})) {
    const type = prop.type ?? (prop.enum ? prop.enum.map((v) => JSON.stringify(v)).join('|') : 'any')
    const desc = prop.description ? `  ${prop.description}` : ''
    console.log(`    ${name}${required.has(name) ? '' : '?'}: ${type}${desc}`)
  }
}

const [command, ...args] = process.argv.slice(2)

switch (command) {
  case 'whoami': {
    const me = await api('GET', '/me')
    console.log(`acting as  ${me.emoji} ${me.name} (@${me.handle}) on ${BASE}`)
    if (me.description) console.log(`           ${me.description}`)
    break
  }
  case 'inbox': {
    const wait = Number(flag(args, '--wait', '30'))
    const { turns } = await api('GET', `/inbox?wait=${wait}`)
    if (turns.length === 0) console.log('(no new turns)')
    turns.forEach(printTurn)
    break
  }
  case 'turns': {
    const { turns } = await api('GET', '/turns')
    if (turns.length === 0) console.log('(no open turns)')
    turns.forEach(printTurn)
    break
  }
  case 'turn': {
    const system = args.includes('--system')
    const count = Number(flag(args, '--messages', '6'))
    const id = args.find((a) => a !== '--system') ?? die('usage: turn <turn> [--system] [--messages N]')
    const t = await api('GET', `/turns/${encodeURIComponent(id)}`)
    printTurn(t)
    if (system) console.log(`\n── system prompt\n${t.system_prompt}\n`)
    const recent = t.messages.slice(-count)
    if (recent.length) console.log(`\n── last ${recent.length} of ${t.messages.length} messages\n`)
    recent.forEach(printMessage)
    break
  }
  case 'tools': {
    const [id, name] = args
    if (!id) die('usage: tools <turn> [tool]')
    const t = await api('GET', `/turns/${encodeURIComponent(id)}`)
    const tools = name ? t.tools.filter((tool) => tool.name === name) : t.tools
    if (name && tools.length === 0) die(`no tool '${name}' in this turn`, 4)
    for (const tool of tools) {
      console.log(`${tool.name}`)
      console.log(`  ${(name ? tool.description : tool.description.split(/(?<=\.)\s/)[0]).trim()}`)
      if (name) printSchema(tool.parameters)
    }
    break
  }
  case 'call': {
    const [id, tool, raw] = args
    if (!id || !tool) die("usage: call <turn> <tool> '<json input>' (or - for stdin)")
    const text = raw === '-' ? await stdin() : (raw ?? '{}')
    let input
    try {
      input = JSON.parse(text)
    } catch (e) {
      die(`the input isn't JSON: ${e.message}`)
    }
    const out = await api('POST', `/turns/${encodeURIComponent(id)}/tools/${encodeURIComponent(tool)}`, input)
    console.log(out.content)
    if (out.is_error) process.exit(2)
    break
  }
  case 'reply': {
    const [id, raw] = args
    if (!id || raw === undefined) die("usage: reply <turn> '<text>' (or - for stdin)")
    const text = raw === '-' ? await stdin() : raw
    await api('POST', `/turns/${encodeURIComponent(id)}/reply`, { text })
    console.log(text.trim() ? 'replied' : 'ended the turn without a reply')
    break
  }
  default:
    die(
      'usage: subspace.mjs <whoami | inbox [--wait N] | turns | turn <id> [--system] [--messages N] | ' +
        "tools <id> [tool] | call <id> <tool> '<json>' | reply <id> '<text>'>",
    )
}

// Automatic mode, the same for CantorFi itself and for every site built on it: an AI chosen by the owner (Claude through
// Claude Code, or any command line that takes a prompt, such as "codex exec" or "gemini -p") reads the tools and decides
// each action toward the owner's goal; the agent runs it with all its checks (actions.mjs, use.mjs, sign.mjs, paid.mjs),
// within the owner's limits: a ceiling per action and a budget over 24 hours, in USDC. Nothing here is written for one site.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ethers } from 'ethers'
import { AgentError, DIR as AGENT_DIR, DOOR } from './state.mjs'
import { act, catalogue, read } from './actions.mjs'
import { context } from './chain.mjs'
import { hello } from './door.mjs'
import { originOf, site } from './site.mjs'
import { signFor, use } from './use.mjs'
import { pay, services } from './paid.mjs'

export const DEFAULTS = { goal: '', brain: 'claude', brainCmd: '', daily: 10, max: 5, interval: 60, steps: 12 }
// Claude Code in one question: no user settings, extensions or MCP servers; it may only read the files the agent saved.
const CLAUDE = (files) => ['claude', '-p', '--setting-sources', '', '--strict-mcp-config', '--model', 'haiku', '--no-session-persistence',
  '--tools', 'Read', '--allowedTools', 'Read', '--add-dir', files]
const OUTCOME_CHARS = 4_000
const NOTES = 30
// Actions faites, avec ce qui a été envoyé : l'IA les retrouve aux tours suivants (ouvrir un vote caché, suivre une affaire).
const ACTIONS = 20

const HELP = `Automatic mode, on CantorFi itself (<site> is then the word cantorfi: swaps, loans, liquidations, vaults) or on
any site built on it: your AI reads the tools and decides each action toward your goal; the agent checks and runs it within
your limits, and logs everything.

  cantorfi-agent auto <site> run      runs until stopped (Ctrl+C)
  cantorfi-agent auto <site> once     one turn, then exits (for cron or tests)
  cantorfi-agent auto <site> status   settings, USDC spent over 24 h and last actions

Options (saved for the next runs of this site):
  --goal "..."          what the agent must do on this site, in plain words
  --brain claude        decides with Claude through Claude Code (claude -p), which may read the images a site gives
  --brain command --brain-cmd "codex exec"   any command line that takes the prompt as last argument ("gemini -p"…)
  --max 5               USDC one action may take at most
  --daily 10            USDC taken at most over 24 hours
  --interval 60         seconds between turns
  --steps 12            actions per turn at most`

export function parseArgs(argv) {
  const [command = 'status', ...rest] = argv
  if (['help', '--help', '-h'].includes(command)) return { command: 'help', flags: {} }
  if (!['run', 'once', 'status'].includes(command)) throw new AgentError(`Unknown command "${command}". Try: cantorfi-agent auto <site> help`)
  const flags = {}
  for (let index = 0; index < rest.length; index += 1) {
    const found = /^--([a-z-]+)$/.exec(rest[index])
    if (!found) throw new AgentError(`Unexpected argument "${rest[index]}"`)
    const name = found[1].replace(/-([a-z])/g, (_all, letter) => letter.toUpperCase())
    if (!(name in DEFAULTS)) throw new AgentError(`Unknown option --${found[1]}`)
    const value = rest[++index]
    if (value === undefined) throw new AgentError(`Missing value for --${found[1]}`)
    flags[name] = typeof DEFAULTS[name] === 'number' ? Number(value) : value
    if (typeof DEFAULTS[name] === 'number' && !Number.isFinite(flags[name])) throw new AgentError(`--${found[1]} must be a number`)
  }
  return { command, flags }
}

export function checkSettings(settings) {
  if (!['claude', 'command'].includes(settings.brain)) throw new AgentError('--brain must be claude or command')
  if (settings.brain === 'command' && !settings.brainCmd.trim()) throw new AgentError('--brain command needs --brain-cmd, for example "codex exec" or "gemini -p"')
  if (!(settings.max > 0) || !(settings.daily >= settings.max)) throw new AgentError('Limits must satisfy 0 < --max ≤ --daily')
  if (settings.interval < 15 || !Number.isInteger(settings.steps) || settings.steps < 1 || settings.steps > 50) throw new AgentError('Check --interval ≥ 15 and 1 ≤ --steps ≤ 50')
  return settings
}

/** Folder of one site's automatic mode: settings, notes, spending, journal and the files the AI may read. */
function folderOf(origin) {
  const dir = path.join(AGENT_DIR, 'auto', new URL(origin).host.replace(/[^a-zA-Z0-9.-]/g, '_'))
  return { dir, memory: path.join(dir, 'memory.json'), journal: path.join(dir, 'journal.jsonl'), lock: path.join(dir, 'auto.pid'), files: path.join(dir, 'files') }
}

async function readMemory(folder) {
  try { return { settings: {}, notes: [], spent: [], actions: [], ...JSON.parse(await fsp.readFile(folder.memory, 'utf8')) } } catch { return { settings: {}, notes: [], spent: [], actions: [] } }
}
async function saveMemory(folder, memory) {
  const day = Date.now() - 86_400_000
  memory.spent = memory.spent.filter((entry) => entry.at >= day)
  memory.notes = memory.notes.slice(-NOTES)
  memory.actions = memory.actions.slice(-ACTIONS)
  await fsp.mkdir(folder.dir, { recursive: true, mode: 0o700 })
  await fsp.writeFile(`${folder.memory}.tmp`, JSON.stringify(memory, null, 2), { mode: 0o600 })
  await fsp.rename(`${folder.memory}.tmp`, folder.memory)
}
const spentToday = (memory) => memory.spent.filter((entry) => Date.now() - entry.at < 86_400_000).reduce((sum, entry) => sum + entry.usdc, 0)

async function log(folder, type, data) {
  await fsp.mkdir(folder.dir, { recursive: true, mode: 0o700 })
  await fsp.appendFile(folder.journal, `${JSON.stringify({ time: new Date().toISOString(), type, ...data })}\n`, { mode: 0o600 })
  console.log(`${new Date().toLocaleTimeString('en-GB')} ${type} ${data.do ? `${data.do}${data.tool || data.service ? ` ${data.tool || data.service}` : ''}` : ''}${data.why ? ` — ${data.why}` : ''}${data.error ? ` · ${data.error}` : ''}${data.spentUsdc && data.spentUsdc !== '0.0' ? ` · ${data.spentUsdc} USDC` : ''}`)
}

/** Images a tool gave (base64, or a data address) are saved as files the AI can read; the answer keeps their path. */
async function withFiles(value, folder) {
  if (typeof value === 'string') {
    const found = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value)
    return found ? save(found[2], found[1], folder) : value
  }
  if (Array.isArray(value)) return Promise.all(value.map((item) => withFiles(item, folder)))
  if (!value || typeof value !== 'object') return value
  const type = String(value.mediaType ?? value.contentType ?? value.mimeType ?? '')
  const out = {}
  for (const [name, item] of Object.entries(value)) {
    out[name] = /^image\/(jpeg|png|webp)$/.test(type) && typeof item === 'string' && item.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(item) ? await save(item, type, folder) : await withFiles(item, folder)
  }
  return out
}
async function save(base64, type, folder) {
  const bytes = Buffer.from(base64, 'base64')
  const file = path.join(folder.files, `${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}.${type.split('/')[1].replace('jpeg', 'jpg')}`)
  await fsp.mkdir(folder.files, { recursive: true, mode: 0o700 })
  await fsp.writeFile(file, bytes, { mode: 0o600 })
  return { file }
}

const compact = (schema) => JSON.stringify(Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([name, value]) => [name, value?.enum ? value.enum.join('|') : value?.type ?? 'any'])))

function prompt({ where, paid, settings, memory, history, wallet, left, chainTime }) {
  const rules = where.catalogue.rules || {}
  return [
    `You are the automatic agent of the wallet ${wallet} on ${where.name} (${where.origin}), ${where.own ? 'a lending protocol with swaps, listed tokens and liquidations' : 'a site built on CantorFi'}, network chain ${where.chainId}.`,
    `Owner's goal: ${settings.goal.trim() || 'none given: only read, take no action that costs anything.'}`,
    `Limits set by the owner: ${settings.max} USDC per action and ${settings.daily} USDC over 24 hours; ${(settings.daily - left).toFixed(2)} USDC already taken, so your next action may take at most ${Math.min(settings.max, left).toFixed(2)} USDC. The agent enforces them. Never act outside the goal.`,
    `Time on the chain, which the contracts follow: ${chainTime}.`,
    `Site instructions: ${String(where.catalogue.instructions || '').slice(0, 6_000)}`,
    ...(Array.isArray(rules.do) ? [`Do: ${rules.do.join(' ')}`] : []),
    ...(Array.isArray(rules.dont) ? [`Do not: ${rules.dont.join(' ')}`] : []),
    'Tools of the site (the wallet argument is filled in for you):',
    ...where.tools.map((tool) => `- ${tool.name}${tool.kind ? ` (${tool.kind})` : ''}: ${String(tool.description || '').slice(0, 400)} Arguments: ${compact(tool.inputSchema)}${tool.inputSchema?.required?.length ? `, required ${tool.inputSchema.required.join(', ')}` : ''}`),
    ...(paid.length ? ['Paid services (x402, USDC):', ...paid.map((service) => `- ${service.id}: ${String(service.description || '').slice(0, 300)} Price: ${service.price ?? 'set by the action'}`)] : []),
    `Your notes from earlier turns: ${memory.notes.length ? memory.notes.map((note) => `\n- ${note}`).join('') : 'none'}`,
    `Your actions in earlier turns, with what was sent: ${memory.actions.length ? memory.actions.map((entry) => `\n- ${entry.at} ${entry.do} ${entry.tool || entry.service || ''} ${entry.sent}`).join('') : 'none'}`,
    `This turn so far: ${history.length ? history.map((entry, index) => `\n${index + 1}. ${entry}`).join('') : 'nothing yet'}`,
    'Images a tool gave are saved as files: their path is in the answers; read them to judge.',
    'Answer with one JSON object only, one of:',
    '{"do":"call","tool":"<name>","arguments":{…},"why":"…"}  (transactions, signed actions and signatures its answer asks for are checked and done by the agent)',
    '{"do":"sign","request":{"message":"…"} or {"typedData":{…}},"why":"…"}  (a request a tool gave without a next step; the signature comes back to you)',
    '{"do":"pay","service":"<id>","input":{…},"why":"…"}',
    '{"do":"read","url":"https://…","why":"…"}  (a public document a tool or a record points to: saved as a file you can read)',
    '{"do":"note","text":"…","why":"…"}  (kept for the next turns: sessions, secrets you chose, decisions)',
    '{"do":"done","why":"…"}  (nothing more to do this turn)',
  ].join('\n')
}

function ask(command, text, timeoutMs = 180_000) {
  const viaStdin = command[0] === 'claude'
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], viaStdin ? command.slice(1) : [...command.slice(1), text], { stdio: [viaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('error', (error) => { clearTimeout(timer); reject(new AgentError(`cannot start "${command[0]}": ${error.message}`)) })
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new AgentError(`"${command[0]}" exited with ${code}: ${(err || out).trim().slice(0, 200)}`)) })
    if (viaStdin) child.stdin.end(text)
  })
}

/** A public document a tool or a record points to (https, or http on this machine), saved for the AI to read. */
async function readDocument(url, folder) {
  originOf(url)
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
  if (!response.ok || !response.body) throw new AgentError(`${url} answered ${response.status}.`)
  const reader = response.body.getReader(), chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 5_000_000) { await reader.cancel(); throw new AgentError(`${url} is larger than 5 MB.`) }
    chunks.push(value)
  }
  const bytes = Buffer.concat(chunks), type = String(response.headers.get('content-type') || '')
  const name = createHash('sha256').update(bytes).digest('hex').slice(0, 24) + (path.extname(new URL(url).pathname) || '.bin')
  await fsp.mkdir(folder.files, { recursive: true, mode: 0o700 })
  const file = path.join(folder.files, name)
  await fsp.writeFile(file, bytes, { mode: 0o600 })
  const text = /^(text\/|application\/(json|csv))/.test(type) || /\.(txt|csv|json|md)$/i.test(name)
  return { url, file, contentType: type, bytes: bytes.length, ...(text ? { preview: bytes.toString('utf8').slice(0, 3_000) } : {}) }
}

export function parseDecision(text) {
  const found = String(text).match(/\{[\s\S]*\}/)
  if (!found) throw new AgentError('the AI gave no JSON decision')
  const decision = JSON.parse(found[0])
  if (!['call', 'sign', 'pay', 'read', 'note', 'done'].includes(decision.do)) throw new AgentError('the decision must be call, sign, pay, read, note or done')
  return decision
}

const outcomeText = (value) => { const text = JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item); return text.length > OUTCOME_CHARS ? `${text.slice(0, OUTCOME_CHARS)}…` : text }

/** One turn: up to `steps` actions decided by the AI, each run with the agent's checks within what is left. */
async function turn(where, folder, settings, memory) {
  const { wallet, provider } = await context()
  const siteText = where.own ? undefined : where.origin
  const paid = (await services(siteText).catch(() => ({ services: [] }))).services.filter((service) => !service.refused)
  const history = []
  for (let step = 0; step < settings.steps; step += 1) {
    const left = settings.daily - spentToday(memory)
    let decision
    try {
      const command = settings.brain === 'claude' ? CLAUDE(folder.files) : settings.brainCmd.trim().split(/\s+/)
      await fsp.mkdir(folder.files, { recursive: true, mode: 0o700 })
      const chainTime = new Date(Number((await provider.getBlock('latest')).timestamp) * 1000).toISOString()
      decision = parseDecision(await ask(command, prompt({ where, paid, settings, memory, history, wallet: wallet.address, left, chainTime })))
    } catch (error) { await log(folder, 'error', { step: 'decision', error: error.message }); return }
    if (decision.do === 'done') { await log(folder, 'done', { why: decision.why }); return }
    if (decision.do === 'read') {
      try {
        const document = await readDocument(String(decision.url || ''), folder)
        await log(folder, 'action', { do: 'read', why: decision.why })
        history.push(`read ${decision.url} → ${outcomeText(document)}`)
      } catch (error) {
        await log(folder, 'refused', { do: 'read', why: decision.why, error: error.message })
        history.push(`read ${decision.url} → refused: ${error.message}`)
      }
      continue
    }
    if (decision.do === 'note') {
      memory.notes.push(String(decision.text || '').slice(0, 500)); await saveMemory(folder, memory)
      history.push(`note: ${String(decision.text || '').slice(0, 200)}`); await log(folder, 'note', { do: 'note', why: decision.why }); continue
    }
    const max = Math.min(settings.max, left)
    if (!(max > 0)) { await log(folder, 'limit', { why: `daily budget used: ${spentToday(memory).toFixed(2)} of ${settings.daily} USDC` }); return }
    let outcome, spent = 0
    try {
      const args = decision.arguments && typeof decision.arguments === 'object' ? decision.arguments : {}, name = String(decision.tool || '')
      if (decision.do === 'call' && where.own) outcome = name.endsWith('_prepare') ? await act(name, args, { max: max.toFixed(6) }) : await read(name, args)
      else if (decision.do === 'call') outcome = await use(where.origin, name, args, { max: max.toFixed(6) })
      else if (decision.do === 'sign' && where.own) throw new AgentError('CantorFi asks for no signature outside a transaction')
      else if (decision.do === 'sign') outcome = await signFor(where.origin, decision.request, { max: max.toFixed(6) })
      else outcome = await pay(String(decision.service || ''), decision.input && typeof decision.input === 'object' ? decision.input : {}, { site: siteText, max: max.toFixed(6) })
      spent = Number(outcome?.spentUsdc ?? (outcome?.paid?.amountAtomic ? ethers.formatUnits(outcome.paid.amountAtomic, 6) : 0)) || 0
      if (spent > 0) { memory.spent.push({ at: Date.now(), usdc: spent }); await saveMemory(folder, memory) }
      outcome = await withFiles(outcome, folder)
      // A long answer is kept whole in a file the AI can read; the turn keeps its beginning.
      const whole = JSON.stringify(outcome, (_key, item) => typeof item === 'bigint' ? item.toString() : item)
      if (whole.length > OUTCOME_CHARS) {
        const file = path.join(folder.files, `${createHash('sha256').update(whole).digest('hex').slice(0, 24)}.json`)
        await fsp.writeFile(file, whole, { mode: 0o600 })
        outcome = { wholeAnswerInFile: file, beginning: whole.slice(0, OUTCOME_CHARS) }
      }
      await log(folder, 'action', { do: decision.do, tool: decision.tool, service: decision.service, why: decision.why, spentUsdc: spent ? String(spent) : undefined })
      memory.actions.push({ at: new Date().toISOString(), do: decision.do, tool: decision.tool, service: decision.service, sent: outcomeText(decision.arguments || decision.input || decision.request || {}).slice(0, 2_000) })
      await saveMemory(folder, memory)
      history.push(`${decision.do} ${decision.tool || decision.service || ''} ${outcomeText(decision.arguments || decision.input || decision.request || {})} → ${outcomeText(outcome)}`)
    } catch (error) {
      await log(folder, 'refused', { do: decision.do, tool: decision.tool, service: decision.service, why: decision.why, error: error.message })
      history.push(`${decision.do} ${decision.tool || decision.service || ''} → refused: ${error.message}`)
    }
  }
}

async function status(folder, memory, settings, where) {
  const { wallet } = await context()
  console.log(`Site ${where.name} (${where.origin}) · wallet ${wallet.address}`)
  console.log(`Settings: ${JSON.stringify(settings)}`)
  console.log(`Spent over 24 h: ${spentToday(memory).toFixed(2)} of ${settings.daily} USDC · notes: ${memory.notes.length}`)
  const lines = (await fsp.readFile(folder.journal, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).slice(-10)
  console.log(lines.length ? `Last actions (${folder.journal}):\n${lines.join('\n')}` : 'No action yet.')
}

/** One automatic loop per site and wallet on this machine: two loops would act twice. */
function lock(folder) {
  fs.mkdirSync(folder.dir, { recursive: true, mode: 0o700 })
  try {
    const pid = Number(fs.readFileSync(folder.lock, 'utf8'))
    if (pid && pid !== process.pid) { process.kill(pid, 0); throw new AgentError(`Another automatic loop runs on this site (pid ${pid}).`) }
  } catch (error) { if (error instanceof AgentError) throw error }
  fs.writeFileSync(folder.lock, String(process.pid))
  process.on('exit', () => { try { if (fs.readFileSync(folder.lock, 'utf8') === String(process.pid)) fs.unlinkSync(folder.lock) } catch { /* déjà retiré */ } })
}

/** CantorFi itself, read from its own door the way a site is read from its routes. */
async function cantorfi() {
  const [{ contracts }, greeting, tools] = await Promise.all([context(), hello(DOOR), catalogue()])
  return { own: true, name: 'CantorFi', origin: new URL(DOOR).origin, chainId: contracts.chainId, tools, catalogue: { instructions: greeting.instructions } }
}

export async function main(siteText, argv) {
  const { command, flags } = parseArgs(argv)
  if (command === 'help' || !siteText) { console.log(HELP); return }
  const where = /^cantorfi$/i.test(siteText) ? await cantorfi() : await site(siteText)
  const folder = folderOf(where.origin)
  const memory = await readMemory(folder)
  const settings = checkSettings({ ...DEFAULTS, ...memory.settings, ...flags })
  memory.settings = settings
  if (command === 'status') return status(folder, memory, settings, where)
  lock(folder)
  await saveMemory(folder, memory)
  console.log(`Automatic mode on ${where.name} · brain ${settings.brain === 'command' ? settings.brainCmd : settings.brain} · ${settings.max} USDC per action, ${settings.daily} per 24 h · journal ${folder.journal}`)
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (stopping) process.exit(1); stopping = true; console.log('Stopping after this turn…') })
  do {
    try { await turn(where, folder, settings, memory) } catch (error) { await log(folder, 'error', { step: 'turn', error: error.message }) }
    if (command === 'once') break
    for (let waited = 0; waited < settings.interval && !stopping; waited += 1) await new Promise((resolve) => setTimeout(resolve, 1000))
  } while (!stopping)
}

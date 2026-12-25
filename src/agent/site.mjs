// Any site built on CantorFi, used through its own public routes, with nothing written here for one site in particular:
// GET <site>/api/agents gives its tools, its network and its contracts, GET <site>/api/x402/catalog its paid services.
// What the agent trusts is read on the chain, never taken from the site alone:
//   - among the contracts the site publishes, those CantorFi's registry declares for one active application: the
//     contract that receives its fees and those that call CantorFi in its name;
//   - the contracts linked to them on the chain, as the site says (links) and as the chain confirms: a view of one
//     contract whose answer names the other one.
// A site without routes, or without a contract declared on CantorFi, can't be used.
import { ethers } from 'ethers'
import { AgentError } from './state.mjs'
import { published } from './door.mjs'
import { context } from './chain.mjs'
import { applications } from './actions.mjs'

const REGISTRY = ['function isAppCaller(bytes32 appId, address caller) view returns (bool)',
  'function integrators(bytes32 appId) view returns (address feeRecipient, bool active, bool registered)']
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
const MAX_CONTRACTS = 20
export const key = (address) => String(address).toLowerCase()

/** Origin of a site: https, or http on this machine only. */
export function originOf(text) {
  const raw = String(text || '').trim()
  if (!raw) throw new AgentError('Give the address of a site, for example https://example.com.')
  let url
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${LOCAL.has(raw.split(/[:/]/)[0]) ? 'http' : 'https'}://${raw}`) } catch { throw new AgentError(`${raw} is not the address of a site.`) }
  if (url.username || url.password) throw new AgentError(`${raw}: the address of a site has no name or password.`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) throw new AgentError(`${raw}: a site is reached with https (http only on this machine).`)
  return url.origin
}

/** One 32-byte word of a call's answer that names this address. */
function names(answer, address) {
  const wanted = key(address).slice(2).padStart(64, '0')
  const hex = String(answer || '0x').slice(2)
  for (let at = 0; at + 64 <= hex.length; at += 64) if (hex.slice(at, at + 64).toLowerCase() === wanted) return true
  return false
}

/** Signature of a view: "funds" or "funds()" or "predictionFor(uint256)". */
function viewOf(view) {
  const text = String(view || '').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\([^()]*(\([^()]*\)[^()]*)*\))?$/.test(text)) throw new AgentError(`"${text}" is not the name of a view.`)
  return ethers.FunctionFragment.from(`function ${text.includes('(') ? text : `${text}()`} view`)
}

/**
 * Extends `trusted` (address → label) with the links the chain confirms: { from, view, args, to } means that the answer
 * of `from.view(args)` names `to`. A link counts when one of its two ends is trusted already; tokens never become
 * trusted contracts. An address without code (a signer of the site) joins `parties` only: it may be named in a call,
 * never receive one nor an allowance. `own`: { wallet, accounts }, where an address joins `accounts` when a trusted
 * contract names it in the same answer as this wallet (the account it keeps for it). Returns the links that were confirmed.
 */
export async function follow(provider, trusted, tokens, links, parties = new Set(), own = null) {
  const pending = links.filter((link) => ethers.isAddress(link.from) && ethers.isAddress(link.to) && key(link.from) !== key(link.to))
  const confirmed = []
  for (let changed = true; changed && pending.length;) {
    changed = false
    for (const link of [...pending]) {
      const from = key(link.from), to = key(link.to)
      if (trusted.has(from) && trusted.has(to)) { pending.splice(pending.indexOf(link), 1); continue }
      if (!trusted.has(from) && !trusted.has(to)) continue
      pending.splice(pending.indexOf(link), 1)
      const other = trusted.has(from) ? to : from
      if (tokens.has(other)) continue
      let fragment
      try { fragment = viewOf(link.view) } catch { continue }
      const data = new ethers.Interface([fragment]).encodeFunctionData(fragment, link.args ?? [])
      const answer = await provider.call({ to: link.from, data }).catch(() => null)
      if (!answer || !names(answer, link.to)) continue
      if (await provider.getCode(other) === '0x') { parties.add(other); continue }
      if (own && other === to && names(answer, own.wallet)) own.accounts.add(to)
      trusted.set(other, other)
      confirmed.push({ from: ethers.getAddress(link.from), view: fragment.format('sighash'), to: ethers.getAddress(link.to) })
      changed = true
    }
  }
  return confirmed
}

/** The application CantorFi's registry declares for one of these contracts, read on the chain. */
async function declaredApp({ contracts, provider }, published) {
  const registry = new ethers.Contract(contracts.applicationRegistry, REGISTRY, provider)
  const wanted = new Set(published.map(key))
  for (const app of await applications()) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(app.appId || '')) continue
    const [feeRecipient, active, registered] = await registry.integrators(app.appId)
    if (!registered || !active) continue
    const callers = []
    for (const address of published) if (await registry.isAppCaller(app.appId, address)) callers.push(address)
    if (wanted.has(key(feeRecipient)) || callers.length) return { number: app.number ?? null, appId: app.appId, name: app.name ?? null, feeRecipient: ethers.getAddress(feeRecipient), callers }
  }
  return null
}

const sites = new Map()
/** A site, read once per run: its routes, its application on CantorFi and the contracts the agent trusts there. */
export function site(text) {
  const origin = originOf(text)
  if (!sites.has(origin)) sites.set(origin, load(origin).catch((error) => { sites.delete(origin); throw error }))
  return sites.get(origin)
}

async function load(origin) {
  const routes = `${origin}/api/agents`
  let catalogue
  try { catalogue = await published(routes) } catch { throw new AgentError(`${origin} publishes no routes for agents at ${routes}: nothing can be done there.`) }
  if (catalogue?.schema !== 'agent-routes.v1' || !Array.isArray(catalogue.tools)) throw new AgentError(`${origin} publishes no routes for agents (agent-routes.v1 at ${routes}): nothing can be done there.`)
  const env = await context()
  const { contracts, provider } = env
  if (Number(catalogue.network?.chainId) !== Number(contracts.chainId)) {
    throw new AgentError(`${origin} runs on chain ${catalogue.network?.chainId ?? 'unknown'}, the agent uses CantorFi on chain ${contracts.chainId}.`)
  }
  const named = Object.entries(catalogue.contracts || {})
    .filter(([, value]) => typeof value === 'string' && ethers.isAddress(value) && BigInt(value) !== 0n)
    .map(([name, value]) => [name, ethers.getAddress(value)]).slice(0, MAX_CONTRACTS)
  if (!named.length) throw new AgentError(`${origin} publishes no contract in its routes: nothing can be done there.`)
  const app = await declaredApp(env, named.map(([, address]) => address))
  if (!app) throw new AgentError(`No contract published by ${origin} is registered on CantorFi for an active application: nothing can be done there.`)
  // Tokens are never trusted as contracts of the site: a transfer or an allowance has its own rules (check.mjs).
  const tokens = new Set(Object.values(contracts.tokens || {}).map(key))
  const label = new Map(named.map(([name, address]) => [key(address), name]))
  const trusted = new Map([[key(app.feeRecipient), label.get(key(app.feeRecipient)) || 'fees']])
  for (const address of app.callers) trusted.set(key(address), label.get(key(address)) || address)
  const byName = new Map(named)
  const links = (Array.isArray(catalogue.links) ? catalogue.links : []).map((link) => ({
    from: byName.get(link?.from) ?? link?.from, to: byName.get(link?.to) ?? link?.to, view: link?.view, args: Array.isArray(link?.args) ? link.args : [],
  }))
  const parties = new Set()
  const linked = await follow(provider, trusted, tokens, links, parties)
  const name = typeof catalogue.name === 'string' && catalogue.name.trim() ? catalogue.name.trim().slice(0, 64) : new URL(origin).hostname
  return {
    origin, routes, name, chainId: Number(contracts.chainId), app, catalogue, trusted, tokens, parties, linked,
    contracts: Object.fromEntries(named.map(([name, address]) => [name, { address, trusted: trusted.has(key(address)) }])),
    tools: catalogue.tools.filter((tool) => typeof tool?.name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(tool.name)),
  }
}

/** Trusted contracts of the site for one action: the site's own, plus those a prepared answer links to them on chain. */
export async function trustFor(where, links = []) {
  const trusted = new Map(where.trusted), parties = new Set(where.parties), accounts = new Set()
  if (Array.isArray(links) && links.length) {
    const { provider, wallet } = await context()
    await follow(provider, trusted, where.tokens, links.map((link) => ({ from: link?.from, to: link?.to, view: link?.view, args: Array.isArray(link?.args) ? link.args : [] })), parties,
      wallet ? { wallet: wallet.address, accounts } : null)
  }
  // Tokens of the request: only those it names (check.mjs); the site never adds one.
  return { trusted: new Map([...trusted.keys()].map((address) => [address, null])), tokens: new Set(), parties, accounts }
}

/** One tool of the site, called by its route: its result, or its refusal. */
export async function callTool(where, name, args) {
  let response
  try {
    response = await fetch(`${where.routes}/${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(args ?? {}), signal: AbortSignal.timeout(120_000) })
  } catch { throw new AgentError(`${where.name} is unreachable, retry later.`) }
  const body = await response.json().catch(() => null)
  if (body?.ok === true) return body.result ?? null
  if (body?.ok === false && typeof body.error === 'string') throw new AgentError(`${where.name}: ${body.error}`)
  throw new AgentError(`${where.name} answered HTTP ${response.status}.`)
}

// Reading and acting through the CantorFi door: one path for CantorFi and for every application built on it. An action is
// prepared by the door, verified here (check.mjs), then signed and sent by the agent's own wallet.
import { AgentError, DOOR } from './state.mjs'
import { tool, tools } from './door.mjs'
import { context, send } from './chain.mjs'
import { check } from './check.mjs'

export async function applications() { return (await tool(DOOR, 'cantorfi_apps')).applications }

/** An application by name or appId. */
export async function application(name) {
  const wanted = String(name || '').toLowerCase()
  const found = (await applications()).find((app) => app.appId === wanted || (app.name || '').toLowerCase().split(' ')[0] === wanted || (app.name || '').toLowerCase() === wanted)
  if (!found) throw new AgentError(`No application "${name}" on CantorFi; see: cantorfi-agent discover`)
  return found
}

/** Every tool of the door, with the application it belongs to (the first word of its name). */
export async function catalogue() {
  return (await tools(DOOR)).map((entry) => ({ ...entry, owner: /^[a-z]+_/.test(entry.name) ? entry.name.split('_')[0] : 'guides' }))
}
async function known(toolName) {
  const entry = (await catalogue()).find((item) => item.name === toolName)
  if (!entry) throw new AgentError(`"${toolName || ''}" is not a tool of the door; see: cantorfi-agent tools`)
  return entry
}

/** Answer of a read tool; the agent's own address is given when the tool asks for a wallet and none is named. */
export async function read(toolName, input = {}) {
  const entry = await known(toolName)
  if (toolName.endsWith('_prepare')) throw new AgentError(`${toolName} prepares transactions: use cantorfi-agent do ${toolName} '<json>'.`)
  const needsWallet = entry.inputSchema?.required?.includes('wallet') && input.wallet === undefined
  return tool(DOOR, toolName, needsWallet ? { ...input, wallet: (await context()).wallet.address } : input)
}

/** One action of any prepare tool: prepared by the door, verified, then signed and sent in order. `max`: ceiling in USDC. */
export async function act(toolName, input, { max, log } = {}) {
  const entry = await known(toolName)
  if (!toolName.endsWith('_prepare')) throw new AgentError(`${toolName} prepares nothing: use cantorfi-agent read ${toolName} '<json>'.`)
  const env = await context()
  const app = entry.owner === 'cantorfi' ? null : await application(entry.owner)
  const prepared = await tool(DOOR, toolName, { ...input, wallet: env.wallet.address })
  const steps = await check(prepared, { context: env, app, toolName, input, max })
  const transactions = await send(steps, log)
  const { transactions: _unsigned, sendCalls: _batch, send: _how, wallet: _wallet, network: _network, chainId: _chainId, ...answer } = prepared
  return { done: steps.at(-1).description, transactions, ...answer }
}

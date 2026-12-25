// Reading and acting on CantorFi through its door. An action is prepared by the door, verified here (check.mjs), then
// signed and sent by the agent's own wallet. A site built on CantorFi is used through its own routes (site.mjs, use.mjs).
import { ethers } from 'ethers'
import { AgentError, DOOR } from './state.mjs'
import { tool, tools } from './door.mjs'
import { context, send } from './chain.mjs'
import { cantorfiTrust, check } from './check.mjs'

/** Applications registered on CantorFi, read from the chain by the door. */
export async function applications() { return (await tool(DOOR, 'cantorfi_apps')).applications }

/** Every tool of the door. */
export async function catalogue() { return tools(DOOR) }

async function known(toolName) {
  const entry = (await catalogue()).find((item) => item.name === toolName)
  if (!entry) throw new AgentError(`"${toolName || ''}" is not a tool of the CantorFi guide; see: cantorfi-agent tools. A site's tools: cantorfi-agent site <site>`)
  return entry
}

/** Answer of a read tool; the agent's own address is given when the tool asks for a wallet and none is named. */
export async function read(toolName, input = {}) {
  const entry = await known(toolName)
  if (toolName.endsWith('_prepare')) throw new AgentError(`${toolName} prepares transactions: use cantorfi-agent do ${toolName} '<json>'.`)
  const needsWallet = entry.inputSchema?.required?.includes('wallet') && input.wallet === undefined
  return tool(DOOR, toolName, needsWallet ? { ...input, wallet: (await context()).wallet.address } : input)
}

/** One action of a CantorFi prepare tool: prepared by the door, verified, then signed and sent in order. `max`: ceiling in USDC. */
export async function act(toolName, input, { max, log } = {}) {
  await known(toolName)
  if (!toolName.startsWith('cantorfi_') || !toolName.endsWith('_prepare')) throw new AgentError(`${toolName} prepares nothing on CantorFi: use cantorfi-agent read ${toolName} '<json>', or cantorfi-agent call <site> for a site's tool.`)
  const env = await context()
  const prepared = await tool(DOOR, toolName, { ...input, wallet: env.wallet.address })
  // The door plays the action first and says in plain words why it would fail.
  if (/would fail/.test(prepared.warning ?? '')) throw new AgentError(`${prepared.warning} Nothing was signed.`)
  const { steps, usdcTaken } = await check(prepared, { context: env, trust: await cantorfiTrust(env, input), input, max })
  const transactions = await send(steps, log)
  const { transactions: _unsigned, sendCalls: _batch, send: _how, wallet: _wallet, network: _network, chainId: _chainId, ...answer } = prepared
  return { done: steps.at(-1).description, transactions, spentUsdc: ethers.formatUnits(usdcTaken, 6), ...answer }
}

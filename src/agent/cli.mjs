#!/usr/bin/env node
// cantorfi-agent: one agent, one wallet, for CantorFi and for every site built on it. CantorFi is reached through its door;
// a site through its own public routes (<site>/api/agents), with nothing written here for one site in particular: the
// agent reads what the site offers, checks on the chain that its contracts are declared on CantorFi or linked to them,
// and only then signs with its own wallet and pays its x402 services.
import { ethers } from 'ethers'
import { AgentError, DIR, DOOR, KEY_KEPT_IN, VERSION } from './state.mjs'
import { hello, tool } from './door.mjs'
import { context } from './chain.mjs'
import { act, applications, catalogue, read } from './actions.mjs'
import { pay, services } from './paid.mjs'
import { site } from './site.mjs'
import { signFor, use } from './use.mjs'
import { liquidate } from './liquidate.mjs'

const HELP = `cantorfi-agent ${VERSION}: one agent with its own wallet for CantorFi and every site built on it.

CantorFi, through its guide:
  cantorfi-agent wallet                              address and balances (the wallet is created at first use)
  cantorfi-agent discover                            applications registered on CantorFi, vaults and paid services
  cantorfi-agent tools                               every tool of the guide, with what to give
  cantorfi-agent read <tool> ['<json>']              answer of a read tool
  cantorfi-agent do <cantorfi_…_prepare> '<json>' [--max <usdc>]
                                                     one action: prepared by the guide, verified here, signed by the
                                                     wallet and sent in order. --max: USDC it may take
  cantorfi-agent position                            what the wallet has supplied and owes
  cantorfi-agent supply|borrow|repay|withdraw <vault> <amount>
  cantorfi-agent claim-interest <vault>
  cantorfi-agent stake <vault> <cvt> [--days <1-365>] | unstake <vault> | claim-rewards <vault>
  cantorfi-agent swap <from> <to> <amount> [--slippage <percent>]
  cantorfi-agent liquidate [--min-reward <usdc>] [--max <usdc>] [--daily <usdc>] [--once | --status | --help]
                                                     watches every open loan (pass paid once with x402) and liquidates
                                                     the unhealthy ones for the bonus, within your limits

Any site built on CantorFi (it publishes its routes at <site>/api/agents):
  cantorfi-agent site <site>                         its application on CantorFi, the contracts checked on chain, its
                                                     tools and its paid services
  cantorfi-agent call <site> <tool> ['<json>'] [--max <usdc>]
                                                     runs one tool to its end: what its answer asks (transactions, a
                                                     signed action, a signature) is checked, signed and sent
  cantorfi-agent sign <site> '<json>' [--max <usdc>] signs a request the site gave: {"message": "…"} or {"typedData": {…}}
  cantorfi-agent auto cantorfi|<site> run|once|status|help    automatic mode: your AI decides, within your limits

Paid per call in USDC (x402): no ETH, no allowance, no account
  cantorfi-agent services [<site>]
  cantorfi-agent pay <service id> ['<json>'] [--site <site>] [--max <usdc>]

Wallet key: ${KEY_KEPT_IN} (never sent). Guide: ${DOOR}. State: ${DIR}`

const out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2))
const json = (text, label) => { try { return JSON.parse(text ?? '{}') } catch { throw new AgentError(`${label} must be JSON, for example '{"action":"supply","vault":"USDC","amount":"25"}'.`) } }
const log = (event) => console.error(`  ${event.step} → ${event.transaction}`)
/** Splits arguments into plain ones and --options; \`--name value\`, or \`--name a b\` for an option of two values. */
function options(args, pairs = []) {
  const plain = [], flags = {}
  for (let index = 0; index < args.length; index += 1) {
    if (!args[index].startsWith('--')) { plain.push(args[index]); continue }
    const name = args[index].slice(2)
    if (args[index + 1] === undefined) throw new AgentError(`--${name} needs a value.`)
    flags[name] = pairs.includes(name) ? [args[index + 1], args[index + 2]] : args[index + 1]
    index += pairs.includes(name) ? 2 : 1
  }
  return { plain, flags }
}
const isAmount = (value) => /^\d+(\.\d+)?$/.test(value || '')
const usage = (text) => { throw new AgentError(`Usage: cantorfi-agent ${text}`) }

async function vaultAction(action, args) {
  const { plain: [vault, amount], flags } = options(args)
  const takesAmount = ['supply', 'borrow', 'repay', 'withdraw', 'stake'].includes(action)
  if (!vault || (takesAmount && !isAmount(amount))) usage(`${action.replace('_', '-')} <vault>${takesAmount ? ' <amount>' : ''}${action === 'stake' ? ' [--days <1-365>]' : ''}`)
  return act('cantorfi_prepare', { action, vault, ...(takesAmount ? { amount } : {}), ...(flags.days ? { lockDays: Number(flags.days) } : {}) }, { max: flags.max, log })
}

async function swap(args) {
  const { plain: [from, to, amount], flags } = options(args)
  if (!from || !to || !isAmount(amount)) usage('swap <from> <to> <amount> [--slippage <percent>]')
  return act('cantorfi_prepare', { action: 'swap', from, to, amount, ...(flags.slippage ? { slippage: Number(flags.slippage) } : {}) }, { max: flags.max, log })
}

const commands = {
  help: async () => HELP,
  wallet: async () => {
    const { provider, wallet, contracts } = await context()
    const usdc = new ethers.Contract(contracts.tokens.USDC, ['function balanceOf(address) view returns (uint256)'], provider)
    const [tokens, gas] = await Promise.all([usdc.balanceOf(wallet.address), provider.getBalance(wallet.address)])
    return { address: wallet.address, network: contracts.network, chainId: contracts.chainId, usdc: ethers.formatUnits(tokens, 6), eth: ethers.formatEther(gas),
      keyKeptIn: KEY_KEPT_IN, note: 'USDC alone pays x402 services; ETH is needed to send transactions.' }
  },
  discover: async () => {
    const [door, apps, vaults, clientVaults, paid] = await Promise.all([hello(DOOR), applications(), tool(DOOR, 'cantorfi_vaults'), tool(DOOR, 'cantorfi_client_vaults'), services()])
    return { guide: DOOR, server: `${door.serverInfo.title || door.serverInfo.name} ${door.serverInfo.version}`,
      applications: apps.map((app) => ({ number: app.number, name: app.name, appId: app.appId, contract: app.feeRecipient })),
      sites: 'A site built on CantorFi publishes its routes at <site>/api/agents: cantorfi-agent site <site>',
      vaults: vaults.items, applicationVaults: clientVaults.vaults ?? clientVaults.items ?? clientVaults,
      paidServices: paid.services.map(({ id, price, resource }) => ({ id, price, resource })) }
  },
  tools: async () => (await catalogue())
    .map((entry) => ({ name: entry.name, what: entry.description, give: entry.inputSchema?.properties ?? {}, required: entry.inputSchema?.required ?? [] })),
  read: (name, input) => read(name, json(input, 'The arguments')),
  do: (name, input, ...rest) => act(name, json(input, 'The action'), { max: options(rest).flags.max, log }),
  services: (where) => services(where),
  pay: (id, ...rest) => {
    const { plain: [input], flags } = options(rest)
    return pay(id, json(input, 'The input'), { max: flags.max, site: flags.site })
  },
  site: async (where) => {
    if (!where) usage('site <site>')
    const found = await site(where)
    const paid = await services(found.origin).catch((error) => ({ services: [], error: error.message }))
    return { site: found.origin, name: found.name, network: found.chainId,
      application: { number: found.app.number, name: found.app.name, appId: found.app.appId, feeContract: found.app.feeRecipient },
      contracts: found.contracts, linkedOnChain: found.linked,
      tools: found.tools.map((entry) => ({ name: entry.name, kind: entry.kind, what: entry.description, give: entry.inputSchema?.properties ?? {}, required: entry.inputSchema?.required ?? [] })),
      paidServices: paid.services, instructions: found.catalogue.instructions, rules: found.catalogue.rules }
  },
  call: (where, name, ...rest) => {
    if (!where || !name) usage("call <site> <tool> ['<json>'] [--max <usdc>]")
    const { plain: [input], flags } = options(rest)
    return use(where, name, json(input, 'The arguments'), { max: flags.max, log })
  },
  sign: (where, request, ...rest) => {
    if (!where || !request) usage("sign <site> '{\"message\": \"…\"}' | '{\"typedData\": {…}}'")
    return signFor(where, json(request, 'The request'), { max: options(rest).flags.max })
  },
  auto: async (where, ...args) => { await (await import('./auto.mjs')).main(where, args.length ? args : ['help']) },
  position: () => read('cantorfi_position'),
  supply: (...args) => vaultAction('supply', args),
  borrow: (...args) => vaultAction('borrow', args),
  repay: (...args) => vaultAction('repay', args),
  withdraw: (...args) => vaultAction('withdraw', args),
  stake: (...args) => vaultAction('stake', args),
  unstake: (...args) => vaultAction('unstake', args),
  'claim-rewards': (...args) => vaultAction('claim_rewards', args),
  'claim-interest': (...args) => vaultAction('claim_interest', args),
  swap: (...args) => swap(args),
  liquidate: (...args) => liquidate(args),
}

const [name = 'help', ...args] = process.argv.slice(2)
const command = commands[name]
try {
  if (!command) throw new AgentError(`Unknown command "${name}". Try: cantorfi-agent help`)
  const result = await command(...args)
  if (result !== undefined) out(result)
  process.exit(process.exitCode ?? 0)
} catch (error) {
  console.error(error instanceof AgentError ? error.message : (error?.shortMessage || error?.message || String(error)))
  process.exit(1)
}

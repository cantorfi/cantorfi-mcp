#!/usr/bin/env node
// cantorfi-agent: one agent, one wallet, one door. It connects to CantorFi only, finds there every application built on
// CantorFi with its tools, reads, prepares an action, verifies it, signs it with its own wallet, and pays x402 services.
// What an application needs beyond this common path lives in one module of this repository (src/apps), never in a second
// agent.
import { readFile } from 'node:fs/promises'
import { ethers } from 'ethers'
import { AgentError, DIR, DOOR, KEY_KEPT_IN, VERSION } from './state.mjs'
import { hello, tool } from './door.mjs'
import { context } from './chain.mjs'
import { act, application, applications, catalogue, read } from './actions.mjs'
import { pay, services } from './paid.mjs'

const HELP = `cantorfi-agent ${VERSION}: one agent with its own wallet for CantorFi and every application built on it.

Everything the door offers:
  cantorfi-agent wallet                              address and balances (the wallet is created at first use)
  cantorfi-agent discover                            applications, vaults and paid services
  cantorfi-agent tools [cantorfi|sjothr|…]           every tool, by application, with what to give
  cantorfi-agent read <tool> ['<json>']              answer of a read tool
  cantorfi-agent do <…_prepare> '<json>' [--max <usdc>]
                                                     one action of any prepare tool: prepared by the door, verified here,
                                                     signed by the wallet and sent in order. --max: USDC it may take
  cantorfi-agent services                            services paid per call in USDC (x402), with their prices
  cantorfi-agent pay <service id> '<json>' [--max <usdc>]
                                                     pays one of them: no ETH, no allowance, no account

CantorFi (vault: token symbol, or the address of an application's vault):
  cantorfi-agent position                            what the wallet has supplied and owes
  cantorfi-agent supply|borrow|repay|withdraw <vault> <amount>
  cantorfi-agent claim-interest <vault>
  cantorfi-agent stake <vault> <cvt> [--days <1-365>] | unstake <vault> | claim-rewards <vault>
  cantorfi-agent swap <from> <to> <amount> [--slippage <percent>]

Sjothr:
  cantorfi-agent sjothr campaigns | rules | portfolios | tribunal | founder | positions | loans
  cantorfi-agent sjothr portfolio <poolId> | backer <campaignId> | market [campaignId]
  cantorfi-agent sjothr invest <campaignId> <usdc> [--max <usdc>]
  cantorfi-agent sjothr invest <campaignId> --stock <symbol> <quantity>            sells the stock to pay
  cantorfi-agent sjothr invest <campaignId> <usdc> --lock <symbol> <quantity>      borrows against the stock
  cantorfi-agent sjothr repay <loan> <usdc> | close <loan> [--max <usdc>]          repays a stock loan, takes the stock back
  cantorfi-agent sjothr code [poolId]                the law of the tribunal, checked against its on-chain fingerprint
  cantorfi-agent sjothr vote <poolId> <established findings|none> --reasons <text|@file> [--max <usdc>]
                                                     hidden findings of a juror: default,eligible,loss,goodFaith
  cantorfi-agent sjothr reveal <poolId>              opens them, with the reasons, once hidden votes are closed
  cantorfi-agent sjothr writer <wallet|none>         a founder invites its AI agent's wallet to publish its updates
  cantorfi-agent sjothr progress <update.json> [campaignId]
                                                     publishes {title,text,links,files:[{name,url}]}, files fingerprinted here
  cantorfi-agent sjothr verify <domain> --lei <LEI> | <domain> --name <legal name> --country <XX> --number <official number>
                                                     a company or a verification firm proves who it is with its website

ICARE (live match predictions; it runs on Base Sepolia with test USDC):
  cantorfi-agent icare matches                       open matches
  cantorfi-agent icare bet <matchId> <win|lose> <stake>   stake paid from the ICARE Portfolio or with x402
  cantorfi-agent icare positions | sell <matchId> <win|lose> [units] | activate <code>
  cantorfi-agent icare auto run|once|status|help     autonomous loop within the owner's limits
  cantorfi-agent icare tokens | token buy <symbol> <usdc> | token sell <symbol> <tokens> [--slippage <percent>]
  cantorfi-agent icare tribunal list | once|run --games <id,id> --budget <usdc>

Wallet key: ${KEY_KEPT_IN} (never sent). Door: ${DOOR}. State: ${DIR}`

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
const isId = (value) => /^0x[0-9a-fA-F]{64}$/.test(value || '')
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

async function sjothr(sub, args) {
  const module = await import('../apps/sjothr.mjs')
  const { plain, flags } = options(args, ['stock', 'lock'])
  const [first, second] = plain
  switch (sub) {
    case 'campaigns': case 'rules': case 'tribunal': return read(`sjothr_${sub}`)
    case 'portfolios': return read('sjothr_risk_portfolios')
    case 'portfolio': return isId(first) ? read('sjothr_risk_portfolio', { poolId: first }) : usage('sjothr portfolio <poolId>')
    case 'positions': return read('sjothr_risk_positions')
    case 'founder': return read('sjothr_founder')
    case 'loans': return { stockLoans: await read('sjothr_stock_loans'), creditLoans: await read('sjothr_credit_loans') }
    case 'backer': return isId(first) ? read('sjothr_backer', { campaignId: first }) : usage('sjothr backer <campaignId>')
    case 'market': return read('sjothr_market', first ? { campaignId: first } : {})
    case 'invest': {
      const [stock, quantity] = flags.stock || flags.lock || []
      if (!isId(first) || (flags.stock ? second !== undefined : !isAmount(second)) || ((flags.stock || flags.lock) && !isAmount(quantity))) usage('sjothr invest <campaignId> <usdc> [--lock <symbol> <quantity>] | <campaignId> --stock <symbol> <quantity>')
      const input = flags.stock ? { action: 'invest_with_stock', campaignId: first, stock, stockAmount: quantity }
        : flags.lock ? { action: 'invest_with_stock_loan', campaignId: first, amount: second, stock, stockAmount: quantity } : { action: 'invest', campaignId: first, amount: second }
      return act('sjothr_prepare', { ...input, ...(flags.slippage ? { slippage: flags.slippage } : {}) }, { max: flags.max, log })
    }
    case 'repay': case 'close':
      if (!/^\d+$/.test(first || '') || (sub === 'repay' && !isAmount(second))) usage('sjothr repay <loan> <usdc> | close <loan> [--max <usdc>]')
      return act('sjothr_stock_loan_prepare', { action: sub, positionId: first, ...(sub === 'repay' ? { amount: second } : {}) }, { max: flags.max, log })
    case 'code': return module.code(first)
    case 'vote': {
      if (!isId(first) || !second || !flags.reasons) usage('sjothr vote <poolId> <established findings|none> --reasons <text|@file> [--max <usdc>]. Read: cantorfi-agent sjothr code <poolId>')
      const reasons = flags.reasons.startsWith('@') ? await readFile(flags.reasons.slice(1), 'utf8') : flags.reasons
      return module.vote(first, module.findingsFrom(second), reasons.trim(), flags.max, log)
    }
    case 'reveal': return isId(first) ? module.reveal(first, log) : usage('sjothr reveal <poolId>')
    case 'writer': return /^(0x[0-9a-fA-F]{40}|none)$/.test(first || '') ? module.setWriter(first, log) : usage('sjothr writer <wallet|none>')
    case 'progress':
      if (!first || (second && !isId(second))) usage('sjothr progress <update.json> [campaignId]')
      return module.progress(json(await readFile(first, 'utf8'), 'The update'), second, log)
    case 'verify':
      if (!first || !(flags.lei || (flags.name && flags.country && flags.number))) usage('sjothr verify <domain> --lei <LEI> | <domain> --name <legal name> --country <XX> --number <official number>')
      return module.verify({ domain: first, ...(flags.lei ? { lei: flags.lei } : { legalName: flags.name, country: flags.country, registrationNumber: flags.number }) }, log)
    default: throw new AgentError('Sjothr commands: campaigns, rules, invest, backer, founder, market, loans, repay, close, portfolios, portfolio, positions, tribunal, code, vote, reveal, writer, progress, verify; every other action: cantorfi-agent do sjothr_…_prepare. See: cantorfi-agent help')
  }
}

// ICARE's own door, for its player tokens: the rest goes through its public API.
const ICARE_DOOR = process.env.ICARE_DOOR_URL || 'https://app.icarehub.xyz/api/mcp'
async function icare(sub, args) {
  await application('icare')
  const module = await import('../apps/icare.mjs')
  const { plain, flags } = sub === 'auto' ? { plain: args, flags: {} } : options(args)
  switch (sub) {
    case 'matches': return module.openMatches()
    case 'bet': {
      const [matchId, side, stakeUsdc] = plain
      if (!/^\d+$/.test(matchId || '') || !['win', 'lose'].includes(side) || !isAmount(stakeUsdc)) usage('icare bet <matchId> <win|lose> <stake in USDC>')
      return module.placeBet({ matchId, side, stakeUsdc })
    }
    case 'positions': return module.positions()
    case 'sell': {
      const [matchId, side, units] = plain
      if (!/^\d+$/.test(matchId || '') || !['win', 'lose'].includes(side)) usage('icare sell <matchId> <win|lose> [units]')
      return module.sell({ matchId, side, units })
    }
    case 'season': return module.season()
    case 'activate': return module.activate(plain[0])
    case 'auto': return (await import('../apps/icare-auto.mjs')).main(args.length ? args : ['help'])
    case 'tribunal': return tribunal(module, plain[0], flags)
    case 'tokens': return tool(ICARE_DOOR, 'icare_player_tokens')
    case 'token': {
      const [side, token, amount] = plain
      if (!['buy', 'sell'].includes(side) || !token || !isAmount(amount)) usage('icare token buy <symbol> <usdc> | sell <symbol> <tokens> [--slippage <percent>]')
      return module.tradeToken(ICARE_DOOR, side, token, amount, flags.slippage)
    }
    default: throw new AgentError('ICARE commands: matches, bet, positions, sell, season, activate, auto, tribunal, tokens, token. See: cantorfi-agent help')
  }
}

// ICARE tribunal: the agent buys a 1 USDC ticket per case with x402, reads the sealed proofs and answers.
async function tribunal(module, mode, flags) {
  const config = await (await fetch(`${module.API}/api/tribunal/config`, { signal: AbortSignal.timeout(30_000) })).json()
  if (mode === 'list' || !mode) {
    const { now, cases } = await (await fetch(`${module.API}/api/tribunal/public`, { signal: AbortSignal.timeout(30_000) })).json()
    return { tribunal: config.contract, ticketUsdc: Number(config.priceAtomic) / 1e6, cases: cases.map((item) => ({ caseId: item.caseId, matchId: item.matchId,
      game: item.question?.gameAppId, phase: item.phase, closesInSeconds: Math.max(0, Math.round((item.closesAt - now) / 1000)), tickets: item.ticketCount, responses: item.responseCount })) }
  }
  const games = String(flags.games || '').split(',').map((game) => game.trim()).filter(Boolean)
  if (!['once', 'run'].includes(mode) || !/^\d{1,8}(\.\d{1,6})?$/.test(flags.budget || '') || !games.length) usage('icare tribunal list | once|run --games <id,id> --budget <usdc> (each ticket costs 1 USDC)')
  const network = await module.config()
  // The payment token must be the USDC ICARE publishes for its stakes, on the same chain.
  if (String(config.token).toLowerCase() !== String(network.asset).toLowerCase() || Number(config.chainId) !== Number(network.chainId)) throw new AgentError('The tribunal asks for a token that is not the USDC of ICARE: nothing was signed.')
  const wallet = await module.ensureWallet()
  const { TribunalAgent } = await import('../apps/icare-tribunal/agent.mjs')
  const { scoreImageAnalyzer, endpointAnalyzer } = await import('../apps/icare-tribunal/analyzer.mjs')
  const agent = new TribunalAgent({ apiUrl: module.API, rpcUrl: module.RPC, chainId: Number(config.chainId), token: config.token,
    escrow: config.contract, wallet: new ethers.Wallet(wallet.privateKey), maxBudgetAtomic: ethers.parseUnits(flags.budget, 6), games,
    stateFile: `${DIR}/icare/tribunal-state.json`, log: (event) => console.error(JSON.stringify(event)),
    analyze: flags.analyzer ? endpointAnalyzer({ url: flags.analyzer, token: process.env.CANTORFI_ANALYZER_TOKEN }) : scoreImageAnalyzer({ executable: process.env.CANTORFI_TESSERACT || 'tesseract' }) })
  let stopping = false
  process.on('SIGINT', () => { stopping = true }); process.on('SIGTERM', () => { stopping = true })
  const receipts = []
  try {
    do {
      receipts.push(...await agent.runOnce())
      if (mode === 'once') break
      for (let second = 0; second < 10 && !stopping; second += 1) await new Promise((resolve) => setTimeout(resolve, 1000))
    } while (!stopping)
  } finally { await agent.close() }
  return { processed: receipts }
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
    const [door, apps, vaults, clientVaults, paid, entries] = await Promise.all([hello(DOOR), applications(), tool(DOOR, 'cantorfi_vaults'), tool(DOOR, 'cantorfi_client_vaults'), services(), catalogue()])
    return { door: DOOR, server: `${door.serverInfo.title || door.serverInfo.name} ${door.serverInfo.version}`,
      applications: apps.map((app) => ({ name: app.name, appId: app.appId, site: app.site, registered: app.registered, contract: app.feeRecipient,
        tools: entries.filter((entry) => entry.owner === (app.name || '').toLowerCase().split(' ')[0]).map((entry) => entry.name) })),
      vaults: vaults.items, applicationVaults: clientVaults.vaults ?? clientVaults.items ?? clientVaults,
      paidServices: paid.services.map(({ application: owner, id, price, resource }) => ({ application: owner, id, price, resource })) }
  },
  tools: async (owner) => (await catalogue()).filter((entry) => !owner || entry.owner === owner.toLowerCase())
    .map((entry) => ({ name: entry.name, what: entry.description, give: entry.inputSchema?.properties ?? {}, required: entry.inputSchema?.required ?? [] })),
  read: (name, input) => read(name, json(input, 'The arguments')),
  do: (name, input, ...rest) => act(name, json(input, 'The action'), { max: options(rest).flags.max, log }),
  services,
  pay: (id, input, ...rest) => pay(id, json(input, 'The input'), options(rest).flags.max),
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
  icare: (sub, ...args) => icare(sub, args),
  sjothr: (sub, ...args) => sjothr(sub, args),
}

const [name = 'help', ...args] = process.argv.slice(2)
const command = commands[name]
try {
  if (!command) throw new AgentError(`Unknown command "${name}". Try: cantorfi-agent help`)
  const result = await command(...args)
  if (result !== undefined) out(result)
  process.exit(process.exitCode ?? 0)
} catch (error) {
  console.error(error instanceof AgentError || error?.constructor?.name === 'IcareError' ? error.message : (error?.shortMessage || error?.message || String(error)))
  process.exit(1)
}

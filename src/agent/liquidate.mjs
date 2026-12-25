// Liquidation watch: the agent buys the pass of CantorFi's loan list (x402), reads the health of every open loan every few
// seconds, and liquidates the ones their vault lets anyone liquidate. A loan of the vaults needs no money: in one
// transaction, CantorFi's liquidator takes the deposit, sells it, repays the loan and sends the reward to this wallet. A loan
// of a listed company or against a stock is repaid with the wallet's own USDC, within the owner's limits. What the list says
// is checked on the chain before anything is signed: the vault is one CantorFi's contracts made, the call is the liquidation
// of this loan for this wallet, the contract confirms what it pays, what it gives sells for more than it costs right now, and
// the reward covers the gas.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ethers } from 'ethers'
import { AgentError, DIR, DOOR, readState, saveState } from './state.mjs'
import { tool } from './door.mjs'
import { context, send } from './chain.mjs'
import { cantorfiTrust, check } from './check.mjs'
import { pay } from './paid.mjs'

export const LIQUIDATE_HELP = `cantorfi-agent liquidate: your agent watches the open loans of CantorFi and liquidates the unhealthy ones for the bonus.

  cantorfi-agent liquidate            runs until stopped (Ctrl+C)
  cantorfi-agent liquidate --once     one reading, then exits (for cron)
  cantorfi-agent liquidate --status   settings, repaid over 24 h, collateral still held and last liquidations

Options (saved for the next runs):
  --min-reward 0.10  skips a liquidation that earns less, gas deducted, in USDC
  --max 100          most it repays per loan from the wallet's own money, in USDC
  --daily 1000       most it repays over 24 hours from the wallet's own money, in USDC
  --interval 5       seconds between two readings (2 at least)
  --pass-max 0.15    most it pays for the pass that opens the list, in USDC
  --keep <address>   goods you take and sell yourself, such as the receipts of a warehouse: a loan they secure is repaid with
                     the wallet's own money, within --max and --daily, and they stay in the wallet (several: separated by commas;
                     none: --keep none)

The wallet needs USDC for the pass, paid again when it ends while a loan is open, and some ETH for the gas. The loans of the
vaults need nothing else: the deposit taken repays them, and the reward, sold for USDC, goes to the wallet. Only the loans of
listed companies, the loans against stocks and those secured by the goods given with --keep are repaid with the wallet's own
USDC, within --max and --daily; except for these goods, only when what they give sells for more right now.`

const DEFAULTS = { max: 100, daily: 1000, minReward: 0.1, interval: 5, passMax: 0.15 }
const KEEP = { keep: [] }
const SERVICE = 'cantorfi.liquidations.v1'
const MEMORY = path.join(DIR, 'liquidations.json'), JOURNAL = path.join(DIR, 'liquidations.jsonl'), LOCK = path.join(DIR, 'liquidations.pid')
const DAY = 86_400_000
// Gas with room: an allowance and a liquidation; a liquidation that sells the deposit, then the sale of the reward.
const GAS = 700_000n, WITHOUT_FUNDS_GAS = 1_800_000n
const EMPTY_WAIT = 60
// Collateral kept because selling it would lose: a new price is asked every minute.
const SELL_AGAIN = 60_000

const same = (left, right) => String(left).toLowerCase() === String(right).toLowerCase()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PROTOCOL = ['function getVaultAddress(uint256 vaultId) view returns (address)', 'function getPrice(address token) view returns (uint256)']
const FACTORY = ['function isClientVault(address vault) view returns (bool)']
const CUSTODY = ['function vaultOf(address token) view returns (address)']
const TOKEN = ['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function approve(address spender, uint256 amount) returns (bool)']
const VAULT = new ethers.Interface([
  'function token() view returns (address)', 'function asset() view returns (address)', 'function isLiquidatable() view returns (bool)', 'function loanAccounts() view returns (address)',
  'function liquidatePartial(address borrower, uint256 maxRepayAmount)', 'function liquidate(uint256 maxRepay)',
  'function liquidateLoan(address borrower, address collateralVault, uint256 maxRepay, uint256 minSeized, bool asDeposit, bytes data) returns (uint256 repaid, uint256 seized)',
  'event Liquidated(address indexed caller, uint256 repaid, uint256 collateralSeized, uint256 debtAfter)',
])
// Quote of a loan of the vaults, whichever connected vault holds the deposit that is taken.
const ACCOUNTS = ['function previewLoanLiquidation(address debtVault, address collateralVault, address borrower, uint256 maxRepay, bool asDeposit) view returns (uint256 repayAmount, uint256 collateralSeized, uint256 liquidatorPayout, uint256 protocolFee, uint256 badDebt)']
// Contract that liquidates without anyone's money.
const LIQUIDATOR = new ethers.Interface(['function liquidate((address debtVault, address borrower, address collateralVault, uint256 maxRepay, address recipient, uint256 minProfit, uint256 deadline, bytes32 appId, address adapter, bytes swapData) order) returns (uint256 profit)'])
// Loans an application keeps in its own contract, against a stock.
const STOCK_LOANS = new ethers.Interface([
  'function capitalToken() view returns (address)',
  'function quoteLiquidation(uint256 positionId, uint256 maxRepay) view returns (tuple(bool liquidatable, uint256 price, uint256 ltvBps, uint256 repayAmount, uint256 collateralSeized, uint256 reserveCover, uint256 badDebtLeft))',
  'function liquidate(uint256 positionId, uint256 maxRepay, uint256 minCollateralOut) returns (uint256 repaid, uint256 seized)',
])

export function parseLiquidate(argv) {
  const flags = {}
  let mode = 'run'
  for (let index = 0; index < argv.length; index += 1) {
    const found = /^--([a-z-]+)$/.exec(argv[index])
    if (!found) throw new AgentError(`Unexpected argument "${argv[index]}". Try: cantorfi-agent liquidate --help`)
    if (['once', 'status', 'help'].includes(found[1])) { mode = found[1]; continue }
    const name = found[1].replace(/-([a-z])/g, (_all, letter) => letter.toUpperCase())
    if (name === 'keep') {
      const given = String(argv[++index] ?? '').split(',').map((address) => address.trim())
      if (given.join() !== 'none' && !given.every((address) => ethers.isAddress(address))) throw new AgentError('--keep must be the addresses of the tokens to keep, or none')
      flags.keep = given.join() === 'none' ? [] : given.map((address) => address.toLowerCase())
      continue
    }
    if (!(name in DEFAULTS)) throw new AgentError(`Unknown option --${found[1]}. Try: cantorfi-agent liquidate --help`)
    flags[name] = Number(argv[++index])
    if (!Number.isFinite(flags[name]) || flags[name] < 0) throw new AgentError(`--${found[1]} must be a number`)
  }
  return { mode, flags }
}

async function readMemory() {
  try { return { settings: {}, repaid: [], holding: [], ...JSON.parse(await fsp.readFile(MEMORY, 'utf8')) } } catch { return { settings: {}, repaid: [], holding: [] } }
}
async function saveMemory(memory) {
  memory.repaid = memory.repaid.filter((entry) => Date.now() - entry.at < DAY)
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 })
  await fsp.writeFile(`${MEMORY}.tmp`, JSON.stringify(memory, null, 2), { mode: 0o600 })
  await fsp.rename(`${MEMORY}.tmp`, MEMORY)
}
const repaidToday = (memory) => memory.repaid.filter((entry) => Date.now() - entry.at < DAY).reduce((sum, entry) => sum + entry.usdc, 0)

async function log(type, data) {
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 })
  await fsp.appendFile(JOURNAL, `${JSON.stringify({ time: new Date().toISOString(), type, ...data })}\n`, { mode: 0o600 })
  console.log(`${new Date().toLocaleTimeString('en-GB')} ${type} ${Object.entries(data).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`).join(' ')}`)
}

/** One watch per wallet on this machine: two would race each other. */
function lock() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'))
    if (pid && pid !== process.pid) { process.kill(pid, 0); throw new AgentError(`A liquidation watch already runs with this wallet (pid ${pid}).`) }
  } catch (error) { if (error instanceof AgentError) throw error }
  fs.writeFileSync(LOCK, String(process.pid))
  process.on('exit', () => { try { if (fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK) } catch { /* already gone */ } })
}

/** The pass kept from an earlier payment on this door, while it still opens the list. */
async function keptPass() {
  const kept = (await readState()).liquidationPass
  return kept && kept.door === DOOR && Date.parse(kept.expiresAt) > Date.now() + 5_000 ? kept.pass : null
}
async function buyPass(settings) {
  const { paid, result } = await pay(SERVICE, {}, { max: String(settings.passMax) })
  if (!paid || !result?.pass) throw new AgentError(`The pass was not given: ${result?.reason || result?.error || 'no answer'}`)
  await saveState({ ...await readState(), liquidationPass: { door: DOOR, pass: result.pass, expiresAt: result.passExpiresAt } })
  await log('pass', { paid: paid.amount, until: result.passExpiresAt, transaction: paid.transaction ?? undefined })
  return result.pass
}

/** The contract of the loan, recognized by the CantorFi contract that made it, never on the word of the list; an
 *  application's own loan contract is one of those CantorFi publishes with its addresses. */
async function vaultOf({ contracts, provider }, loan) {
  let made = false
  if (loan.kind === 'cantorfi') made = same(await new ethers.Contract(contracts.protocolRegistry, PROTOCOL, provider).getVaultAddress(loan.vaultId), loan.vault)
  else if (loan.kind === 'application') made = await new ethers.Contract(contracts.clientVaultFactory, FACTORY, provider).isClientVault(loan.vault)
  else if (loan.kind === 'listed-token') made = same(await new ethers.Contract(contracts.listingCustody, CUSTODY, provider).vaultOf(loan.listedToken.token), loan.vault)
  else if (loan.kind === 'stock-loan') made = (contracts.applicationLoanContracts || []).some((entry) => same(entry.contract, loan.vault))
  if (!made) throw new AgentError(`${loan.vault} is not a vault made by CantorFi's contracts: nothing was signed.`)
  const vault = new ethers.Contract(loan.vault, loan.kind === 'stock-loan' ? STOCK_LOANS : VAULT, provider)
  const token = await (loan.kind === 'stock-loan' ? vault.capitalToken() : loan.kind === 'listed-token' ? vault.asset() : vault.token())
  if (!same(token, loan.tokenAddress)) throw new AgentError(`The vault ${loan.vault} does not lend ${loan.tokenAddress}: nothing was signed.`)
  return { vault, token }
}

/** The call that liquidates a loan of the vaults: the deposit of the same vault, or of a connected one. */
function vaultCall(loan) {
  const call = VAULT.parseTransaction({ data: loan.liquidation.transactions.at(-1).data })
  if (call?.name === 'liquidatePartial') return { name: call.name, borrower: call.args[0], amount: call.args[1], from: loan.vault }
  if (call?.name === 'liquidateLoan') return { name: call.name, borrower: call.args[0], from: call.args[1], amount: call.args[2], least: call.args[3], plain: !call.args[4] && call.args[5] === '0x' }
  return { name: call?.name, borrower: loan.borrower, amount: call?.name === 'liquidate' ? call.args[0] : null }
}

/** What the contract itself pays at this block for at most `allowance`: { repay, seized, reward }, the reward in units of the
 *  token of the loan (another token, the assets of a listed company or a stock: their worth), or null when it no longer lets
 *  anyone liquidate. */
async function quoteOf(env, loan, vault, allowance, offer, decimals) {
  const reward = ethers.parseUnits(offer.reward, decimals)
  if (loan.kind === 'stock-loan') {
    const quote = await vault.quoteLiquidation(loan.position, allowance)
    return quote.liquidatable && quote.repayAmount > 0n ? { repay: quote.repayAmount, seized: quote.collateralSeized, reward } : null
  }
  if (loan.kind === 'listed-token') return await vault.isLiquidatable() ? { repay: allowance, reward } : null
  const { from } = vaultCall(loan)
  const quote = await new ethers.Contract(await vault.loanAccounts(), ACCOUNTS, env.provider).previewLoanLiquidation(loan.vault, from, loan.borrower, allowance, false)
  if (quote.repayAmount === 0n) return null
  return { repay: quote.repayAmount, seized: quote.liquidatorPayout, reward: same(from, loan.vault) ? quote.liquidatorPayout - quote.repayAmount : reward }
}

/** What check.mjs may accept for this loan: an allowance to its vault, then its liquidation and no other call. */
function trustOf(loan, token, allowance, quote) {
  const onlyThisLiquidation = (step) => {
    const wrong = () => { throw new AgentError('The transaction is not the liquidation of this loan: nothing was signed.') }
    // At least 98 % of what the contract announces at this block.
    const least = (quote.seized ?? 0n) * 98n / 100n
    if (loan.kind === 'stock-loan') {
      const call = STOCK_LOANS.parseTransaction({ data: step.data })
      if (call?.name !== 'liquidate' || call.args[0] !== BigInt(loan.position) || call.args[1] !== allowance || call.args[2] < least) wrong()
      return
    }
    const call = vaultCall(loan)
    const names = loan.kind === 'listed-token' ? ['liquidate'] : ['liquidatePartial', 'liquidateLoan']
    if (!names.includes(call.name) || !same(call.borrower, loan.borrower) || call.amount !== allowance) wrong()
    if (call.name === 'liquidateLoan' && (!call.plain || call.least < least)) wrong()
  }
  return { trusted: new Map([[String(loan.vault).toLowerCase(), onlyThisLiquidation]]), tokens: new Set([String(token).toLowerCase()]) }
}

/** Price of a token in USD by CantorFi's own oracle, or null when it has none. */
async function priceOf({ contracts, provider }, token) {
  if (same(token, contracts.tokens.USDC)) return 1
  try { return Number(ethers.formatUnits(await new ethers.Contract(contracts.priceOracle, PROTOCOL, provider).getPrice(token), 8)) } catch { return null }
}
async function gasUsd(env, gas) {
  const [ether, fees] = await Promise.all([priceOf(env, env.contracts.tokens.WETH), env.provider.getFeeData()])
  return Number(ethers.formatEther(gas * (fees.gasPrice ?? 0n))) * (ether ?? 5_000)
}
const balance = ({ provider, wallet }, token) => new ethers.Contract(token, TOKEN, provider).balanceOf(wallet.address)

/** A swap of the door, verified: its steps, and what it returns at least. */
async function swap(env, from, to, amount) {
  const input = { action: 'swap', from, to, amount, slippage: 1 }
  const prepared = await tool(DOOR, 'cantorfi_prepare', { ...input, wallet: env.wallet.address })
  const { steps } = await check(prepared, { context: env, trust: await cantorfiTrust(env, input), input, max: '1000000000' })
  return { steps, minimum: String(prepared.minimum).split(' ')[0] }
}

/** What the assets of a liquidation sell for right now, in USDC, at least; null when nothing buys one of them. Asked before
 *  anything is paid. */
async function sellsFor({ contracts, wallet }, assets) {
  const { USDC } = contracts.tokens
  let total = 0
  for (const { address, amount } of assets) {
    if (same(address, USDC)) { total += Number(amount); continue }
    const offer = await tool(DOOR, 'cantorfi_prepare', { action: 'swap', from: address, to: USDC, amount, slippage: 1, wallet: wallet.address }).catch(() => null)
    if (!offer?.minimum) return null
    total += Number(String(offer.minimum).split(' ')[0])
  }
  return total
}

/** Sells back to USDC the assets a liquidation gave; USDC stays as it is. Returns what they brought, or null when they would
 *  bring less than they cost, in USDC: they are kept, and a new price is asked at a later reading. */
async function sellAll(env, assets, cost) {
  const { USDC } = env.contracts.tokens
  const already = assets.filter((asset) => same(asset.token, USDC)).reduce((sum, asset) => sum + Number(asset.amount), 0)
  const offers = []
  for (const asset of assets.filter((entry) => !same(entry.token, USDC))) offers.push(await swap(env, asset.token, USDC, asset.amount).catch(() => null))
  const brings = offers.reduce((sum, offer) => sum + Number(offer?.minimum ?? 0), already)
  if (offers.some((offer) => !offer) || brings < cost) return null
  const before = await balance(env, USDC)
  for (const offer of offers) await send(offer.steps)
  return already + Number(ethers.formatUnits(await balance(env, USDC) - before, 6))
}

/** Balances of the assets a loan pays, before and after its liquidation. */
async function holdings(env, tokens) {
  return Promise.all(tokens.map(async (token) => ({ token, decimals: await new ethers.Contract(token, TOKEN, env.provider).decimals(), held: await balance(env, token) })))
}

/** One liquidation that needs no money: the contract takes the deposit, sells it, repays the loan and sends the reward here. */
async function takeWithoutFunds(env, loan, settings, memory) {
  const { contracts, provider, wallet } = env, { transactions } = loan.liquidation
  const { token } = await vaultOf(env, loan)
  const order = LIQUIDATOR.parseTransaction({ data: transactions[0].data })?.args.order
  if (transactions.length !== 1 || !contracts.loanLiquidator || !same(transactions[0].to, contracts.loanLiquidator) || !order || !same(order.debtVault, loan.vault) || !same(order.borrower, loan.borrower) || !same(order.recipient, wallet.address)) {
    throw new AgentError('The transaction is not the liquidation of this loan for this wallet: nothing was signed.')
  }
  const erc20 = new ethers.Contract(token, TOKEN, provider), decimals = await erc20.decimals()
  let profit
  try { [profit] = LIQUIDATOR.decodeFunctionResult('liquidate', await provider.call({ from: wallet.address, to: transactions[0].to, data: transactions[0].data })) } catch { return { left: 'no longer liquidatable at this price' } }
  const [oracle, gas] = await Promise.all([priceOf(env, token), gasUsd(env, WITHOUT_FUNDS_GAS)])
  const price = oracle ?? (Number(loan.debt) > 0 ? Number(loan.debtInUsdc ?? 0) / Number(loan.debt) : 0)
  const earned = Number(ethers.formatUnits(profit, decimals)) * price - gas
  if (earned < settings.minReward) return { left: `earns ${earned.toFixed(4)} USDC, below --min-reward` }
  const { steps } = await check({ chainId: contracts.chainId, transactions }, { context: env, trust: { trusted: new Map([[String(contracts.loanLiquidator).toLowerCase(), null]]), tokens: new Set() }, input: { action: 'liquidate' } })
  const before = await balance(env, token)
  const hash = (await send(steps)).at(-1)
  const amount = ethers.formatUnits(await balance(env, token) - before, decimals)
  const done = { done: hash, repaid: `${loan.liquidation.repay} ${loan.token}, with the deposit itself` }
  if (same(token, contracts.tokens.USDC)) return { ...done, earned: `${amount} USDC` }
  // The reward is in the token of the loan: sold for USDC, or kept and tried again later.
  const sold = await sellAll(env, [{ token, amount }], 0).catch(() => null)
  if (sold === null) { memory.holding.push({ at: Date.now(), cost: 0, assets: [{ token, amount }] }); await saveMemory(memory) }
  return { ...done, earned: sold === null ? `${amount} ${loan.token}, kept for a later sale` : `${amount} ${loan.token}, sold for ${sold} USDC` }
}

/** One liquidation repaid with what the wallet holds of the token of the loan, or the reason it was left. */
async function take(env, loan, settings, memory) {
  const offer = loan.liquidation
  if (!offer?.transactions) return { left: offer?.why || 'the vault gives no quote' }
  if (offer.receivedAs) return { left: 'the tokens of the deposit are almost all lent: it would be received as a deposit' }
  const { provider, contracts } = env
  const { vault, token } = await vaultOf(env, loan)
  const erc20 = new ethers.Contract(token, TOKEN, provider), decimals = await erc20.decimals()
  const allowance = ethers.parseUnits(offer.allowance, decimals)
  // Without a price of CantorFi's oracle, the one its markets give: it only counts the limits, the vault pays in the token itself.
  const [oracle, gas] = await Promise.all([priceOf(env, token), gasUsd(env, GAS)])
  const price = oracle ?? (loan.debtInUsdc !== null && Number(loan.debt) > 0 ? Number(loan.debtInUsdc) / Number(loan.debt) : null)
  if (price === null) return { left: `nothing trades ${loan.token}: its limits cannot be checked` }
  const quote = await quoteOf(env, loan, vault, allowance, offer, decimals)
  if (!quote) return { left: 'no longer liquidatable' }
  const repayUsd = Number(ethers.formatUnits(allowance, decimals)) * price
  const earned = Number(ethers.formatUnits(quote.reward, decimals)) * price - gas
  if (earned < settings.minReward) return { left: `earns ${earned.toFixed(4)} USDC, below --min-reward` }
  if (repayUsd > settings.daily - repaidToday(memory)) return { left: `repays ${repayUsd.toFixed(2)} USDC, above what is left of --daily` }
  if (repayUsd > settings.max * 1.0001) return { left: `repays ${repayUsd.toFixed(2)} USDC, above --max` }
  // Goods the owner takes and sells himself, at the value the contract counts them for.
  const kept = Boolean(offer.receivedIn?.length) && offer.receivedIn.every(({ address }) => settings.keep.includes(String(address).toLowerCase()))
  // Paid in another token: the market decides what it is worth, before anything is paid.
  if (offer.receivedIn?.length && !kept) {
    const [brings, costs] = [await sellsFor(env, offer.receivedIn), Number(ethers.formatUnits(quote.repay, decimals)) * price + gas]
    if (brings === null) return { left: 'nothing buys what it would give right now' }
    if (brings - costs < settings.minReward) return { left: `what it gives sells for ${brings.toFixed(4)} USDC right now, for ${costs.toFixed(4)} USDC paid` }
  }
  const { steps } = await check({ chainId: contracts.chainId, transactions: offer.transactions }, { context: env, trust: trustOf(loan, token, allowance, quote), input: { action: 'liquidate', token, amount: offer.allowance }, max: settings.max.toFixed(6) })
  const paidIn = (offer.receivedIn || []).map((asset) => asset.address)
  const [before, assets] = await Promise.all([erc20.balanceOf(env.wallet.address), holdings(env, paidIn)])
  const transactions = await send(steps)
  const gained = await erc20.balanceOf(env.wallet.address) - before
  if (!paidIn.length) {
    memory.repaid.push({ at: Date.now(), usdc: Number(ethers.formatUnits(quote.repay, decimals)) * price })
    await saveMemory(memory)
    return { done: transactions.at(-1), repaid: `${ethers.formatUnits(quote.repay, decimals)} ${loan.token}`, earned: `${ethers.formatUnits(gained, decimals)} ${loan.token}` }
  }
  // Paid in the collateral itself (a listed company's assets, a stock): sold at once, or kept until it no longer loses.
  const paid = ethers.formatUnits(-gained, decimals), cost = Number(paid) * price
  memory.repaid.push({ at: Date.now(), usdc: cost })
  const received = (await holdings(env, paidIn)).map((asset, index) => ({ token: asset.token, amount: ethers.formatUnits(asset.held - assets[index].held, asset.decimals) })).filter((asset) => Number(asset.amount) > 0)
  if (kept) {
    await saveMemory(memory)
    return { done: transactions.at(-1), repaid: `${paid} ${loan.token}`, earned: `${received.map(({ token: goods, amount }) => `${amount} of ${goods}`).join(' and ')}, kept to be sold by its owner` }
  }
  const sold = await sellAll(env, received, cost).catch(() => null)
  if (sold === null) memory.holding.push({ at: Date.now(), cost, assets: received })
  await saveMemory(memory)
  return { done: transactions.at(-1), repaid: `${paid} ${loan.token}`, earned: sold === null ? 'collateral kept: selling it now would lose' : `${(sold - cost).toFixed(6)} USDC` }
}

/** Collateral kept from earlier liquidations: sold as soon as it brings back what it cost. */
async function sellHeld(memory) {
  for (const entry of [...memory.holding]) {
    if (Date.now() - (entry.tried ?? 0) < SELL_AGAIN) continue
    entry.tried = Date.now()
    const env = await context()
    const sold = await sellAll(env, entry.assets, entry.cost).catch(() => null)
    if (sold !== null) {
      memory.holding = memory.holding.filter((other) => other !== entry)
      await log('sold', { collateral: entry.assets.map((asset) => `${asset.amount} of ${asset.token}`).join(' and '), cost: `${entry.cost} USDC`, brought: `${sold} USDC` })
    }
    await saveMemory(memory)
  }
}

/** One reading: buys the pass when a loan is open, then takes what can be taken. Returns what was seen. */
async function pass(settings, memory, seen) {
  await sellHeld(memory)
  let key = await keptPass()
  if (!key) {
    const free = await tool(DOOR, 'cantorfi_liquidations')
    if (free.openLoans === 0) return { openLoans: 0, liquidatableNow: 0 }
    key = await buyPass(settings)
  }
  const env = await context()
  const found = { openLoans: 0, liquidatableNow: 0, closest: null }
  for (let from = 0; from !== null;) {
    const list = await tool(DOOR, 'cantorfi_liquidations', { pass: key, from })
    Object.assign(found, { openLoans: list.openLoans, liquidatableNow: list.liquidatableNow, closest: found.closest ?? list.loans[0]?.healthFactor ?? null })
    for (const loan of list.loans.filter((entry) => entry.liquidatable)) {
      // Too small to be worth a call: its whole bonus stays under --min-reward.
      if (loan.debtInUsdc !== null && Number(loan.debtInUsdc) * loan.bonusPercent / 100 < settings.minReward) { found.tooSmall = (found.tooSmall ?? 0) + 1; continue }
      const name = `${loan.vault}:${loan.position ?? loan.borrower}`
      let result
      try {
        result = loan.liquidation?.ownFunds === false ? await takeWithoutFunds(env, loan, settings, memory) : await take(env, await withinMax(env, loan, settings, key, from), settings, memory)
      } catch (error) { result = { left: error?.shortMessage || error?.message || String(error) } }
      // The same refusal is said once, not at every reading.
      const said = result.left?.replace(/-?\d+(\.\d+)?/g, '#')
      if (said && seen.get(name) === said) continue
      seen.set(name, said ?? null)
      await log(result.done ? 'liquidated' : 'left', { vault: loan.vault, borrower: loan.borrower, health: loan.healthFactor, ...(result.done ? { repaid: result.repaid, earned: result.earned, transaction: result.done } : { why: result.left }) })
    }
    // Loans to liquidate come first in the list, the largest first: the next page is read only while this one ends on one that
    // can still pay --min-reward. Thousands of tiny loans never hold the watch back.
    const last = list.loans.at(-1)
    from = list.next !== null && last?.liquidatable && Number(last.debtInUsdc) >= settings.minReward ? list.next : null
  }
  return found
}

/** The offer of a loan cut to the owner's --max, in the token of the loan. */
async function withinMax(env, loan, settings, key, from) {
  // One USDC is one USDC: the price worked out of rounded amounts would ask for a few units more than --max.
  const price = same(loan.tokenAddress, env.contracts.tokens.USDC) ? 1 : Number(loan.debtInUsdc) / Number(loan.debt)
  if (!(price > 0) || !loan.liquidation?.allowance || Number(loan.liquidation.allowance) * price <= settings.max) return loan
  const decimals = await new ethers.Contract(loan.tokenAddress, TOKEN, env.provider).decimals()
  const list = await tool(DOOR, 'cantorfi_liquidations', { pass: key, from, maxRepay: (settings.max / price).toFixed(Math.min(6, Number(decimals))) })
  return list.loans.find((entry) => same(entry.vault, loan.vault) && same(entry.borrower, loan.borrower) && entry.position === loan.position) ?? loan
}

async function status(memory, settings) {
  const { wallet } = await context()
  const lines = (await fsp.readFile(JOURNAL, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).slice(-10)
  return { wallet: wallet.address, settings, repaidOver24hUsdc: Number(repaidToday(memory).toFixed(2)), holding: memory.holding.map(({ cost, assets }) => ({ cost: `${cost} USDC`, assets })), passUntil: (await readState()).liquidationPass?.expiresAt ?? null, last: lines.map((line) => JSON.parse(line)), journal: JOURNAL }
}

export async function liquidate(argv) {
  const { mode, flags } = parseLiquidate(argv)
  if (mode === 'help') return LIQUIDATE_HELP
  const memory = await readMemory()
  const settings = { ...DEFAULTS, ...KEEP, ...memory.settings, ...flags }
  if (!(settings.max > 0) || settings.daily < settings.max || settings.interval < 2) throw new AgentError('Limits must satisfy 0 < --max ≤ --daily and --interval ≥ 2')
  memory.settings = settings
  if (mode === 'status') return status(memory, settings)
  lock()
  await saveMemory(memory)
  const seen = new Map()
  if (mode === 'once') return { ...await pass(settings, memory, seen), settings }
  const { wallet } = await context()
  console.log(`Watching the open loans of CantorFi with ${wallet.address}: every ${settings.interval} s, at most ${settings.max} USDC of its own per loan and ${settings.daily} over 24 h · journal ${JOURNAL}`)
  let stopping = false, last = ''
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { if (stopping) process.exit(1); stopping = true; console.log('Stopping after this reading…') })
  while (!stopping) {
    let wait = settings.interval
    try {
      const found = await pass(settings, memory, seen)
      const line = `loans=${found.openLoans} to liquidate=${found.liquidatableNow}`
      if (line !== last) { last = line; await log('watch', { loans: found.openLoans, liquidatable: found.liquidatableNow, closest: found.closest ?? undefined }) }
      if (found.openLoans === 0) wait = Math.max(wait, EMPTY_WAIT)
    } catch (error) {
      const message = error?.shortMessage || error?.message || String(error)
      // A pass this door no longer takes is dropped; the next reading buys another.
      if (/pass is not valid/.test(message)) await saveState({ ...await readState(), liquidationPass: null })
      if (message !== last) { last = message; await log('error', { why: message }) }
      wait = Math.max(wait, 15)
    }
    for (let waited = 0; waited < wait * 1000 && !stopping; waited += 250) await sleep(250)
  }
  return undefined
}

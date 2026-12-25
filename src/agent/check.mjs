// What the agent verifies before it signs transactions, the same for CantorFi and for every site built on it:
//   - each transaction goes to a contract it can trust: CantorFi's own, or for a site the contracts CantorFi's registry
//     declares for its application and those linked to them on the chain (site.mjs);
//   - no transaction moves a token directly (transfer, transferFrom): a token leaves the wallet only through an allowance.
//     One exception on a site: a token the request names, up to its quantity, sent back to the account a trusted contract
//     keeps for this very wallet (the chain names both in one answer), never USDC;
//   - on a site, no call names a wallet other than this one or a signer the chain links to the site (a trusted contract
//     could otherwise pay someone else);
//   - each token allowance names one of these contracts, in a token of the request, for the quantity asked at most;
//   - a contract whose address is fixed by its code may be placed through the shared factory: it takes nothing but gas;
//   - the USDC taken stay within the owner's ceiling, ETH leaves the wallet only for a swap sold in ETH or a deposit or
//     repayment asked in ETH, and a swap pays this wallet.
// One refusal and nothing is signed.
import { ethers } from 'ethers'
import { AgentError } from './state.mjs'

const ALLOWANCE = new ethers.Interface(['function approve(address spender, uint256 amount) returns (bool)'])
// Direct token moves: never part of a prepared action.
const MOVE = new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)'])
const TOKEN_MOVES = new Set([ethers.id('transfer(address,uint256)').slice(0, 10), ethers.id('transferFrom(address,address,uint256)').slice(0, 10)])
const TOKEN = ['function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function balanceOf(address account) view returns (uint256)']
const FACTORY = ['function isClientVault(address vault) view returns (bool)', 'function shareTokenOfVault(address vault) view returns (address)', 'function stakingOfVault(address vault) view returns (address)']
const VAULT = ['function token() view returns (address)']
const PRICES = ['function priceFeeds(address token) view returns (address)']
const EXCHANGES = ['function markets() view returns (address)', 'function feePools() view returns (address)', 'function stepPools() view returns (address)']
// Opening a market may first ask the pool of a token to keep more price records: open to anyone, moves no money.
const RECORDS = new ethers.Interface(['function increaseObservationCardinalityNext(uint16 next)'])
const POOL = ['function factory() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)', 'function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)']
const SWAP = new ethers.Interface(['function swapExactInput((address adapter, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address recipient, uint256 deadline, bytes32 appId, bytes32 operationId) params, bytes adapterData) payable returns (uint256)'])

// The shared CREATE2 factory: it places a contract at the address its code gives, and can reach nothing of the wallet.
const PLACER = '0x4e59b44847b379578588920ca78fbf26c0b4956c'

const key = (address) => String(address).toLowerCase()
const same = (left, right) => key(left) === key(right)
const refuse = (reason) => { throw new AgentError(`${reason}: nothing was signed.`) }

/** A swap pays what it buys to this wallet, nobody else. */
function swapCall(step, wallet) {
  let call
  try { call = SWAP.parseTransaction({ data: step.data }) } catch { call = null }
  if (call && !same(call.args.params.recipient, wallet)) refuse('The swap pays an address that is not this wallet')
}

/** Contracts of CantorFi: registry, router, factory and vaults of its manifest, and the client vault the request names,
 *  recognized by the factory itself. */
export async function cantorfiTrust({ contracts, provider }, input) {
  const trusted = new Map(), tokens = new Set()
  const add = (...addresses) => { for (const address of addresses) if (address && address !== ethers.ZeroAddress) trusted.set(key(address), null) }
  add(contracts.applicationRegistry, contracts.clientVaultFactory)
  trusted.set(key(contracts.swapRouter), swapCall)
  const wanted = key(input.vault ?? '')
  for (const vault of contracts.vaults || []) {
    add(vault.vault, vault.staking)
    if ([key(vault.vaultId), key(vault.vault), key(vault.token)].includes(wanted)) tokens.add(key(vault.tokenAddress)).add(key(vault.receiptToken))
  }
  if (ethers.isAddress(wanted) && !trusted.has(wanted)) {
    const factory = new ethers.Contract(contracts.clientVaultFactory, FACTORY, provider)
    if (!await factory.isClientVault(wanted)) refuse(`${input.vault} is neither a CantorFi vault nor a client vault made by its factory`)
    const [share, staking, token] = await Promise.all([factory.shareTokenOfVault(wanted), factory.stakingOfVault(wanted), new ethers.Contract(wanted, VAULT, provider).token()])
    add(wanted, staking)
    tokens.add(key(share)).add(key(token))
  }
  // New vaults: the average price CantorFi reads for a token launched there may be refreshed first, and the pool of another
  // token asked to keep more price records.
  let exchanges = null
  if (['create_market', 'create_vault'].includes(input.action)) {
    const prices = new ethers.Contract(contracts.applicationRegistry, PRICES, provider)
    for (const vault of input.vaults || [input]) if (ethers.isAddress(vault?.token ?? '')) add(await prices.priceFeeds(vault.token))
    const markets = new ethers.Contract(await new ethers.Contract(contracts.clientVaultFactory, EXCHANGES, provider).markets(), EXCHANGES, provider)
    exchanges = { fee: key(await markets.feePools()), step: key(await markets.stepPools()) }
  }
  return { trusted, exchanges, tokens: new Set([...tokens].filter((token) => !trusted.has(token))) }
}

/** True for the one call a pool may receive: keep more price records, on a genuine pool of an exchange CantorFi trades on. */
async function keepsRecords(step, exchanges, provider) {
  if (!exchanges || BigInt(step.value || 0) !== 0n) return false
  try { RECORDS.decodeFunctionData('increaseObservationCardinalityNext', step.data) } catch { return false }
  const pool = new ethers.Contract(step.to, POOL, provider)
  const [maker, token0, token1] = await Promise.all([pool.factory(), pool.token0(), pool.token1()])
  const kind = key(maker) === exchanges.fee ? ['uint24', await pool.fee()] : key(maker) === exchanges.step ? ['int24', await pool.tickSpacing()] : null
  if (!kind) return false
  const signature = `getPool(address,address,${kind[0]})`
  return same(await new ethers.Contract(maker, [`function ${signature} view returns (address)`], provider)[signature](token0, token1, kind[1]), step.to)
}

/** Wallets (addresses without code) a call names, other than this wallet: a contract the agent trusts could otherwise be
 *  asked to pay someone else. A 32-byte word is read as an address when its first 12 bytes are zero and its value is at
 *  least 2^128 (amounts, dates and identifiers stay below). */
export async function foreignWallets(data, wallet, trusted, provider, parties = new Set()) {
  const hex = String(data || '0x').slice(10)
  const found = new Set()
  for (let at = 0; at + 64 <= hex.length; at += 64) {
    const word = hex.slice(at, at + 64).toLowerCase()
    if (!/^0{24}/.test(word) || BigInt(`0x${word}`) < 2n ** 128n) continue
    const address = `0x${word.slice(24)}`
    if (address === key(wallet) || trusted.has(address) || parties.has(address)) continue
    found.add(address)
  }
  const wallets = []
  for (const address of found) if (await provider.getCode(address) === '0x') wallets.push(address)
  return wallets
}

/** Ceiling in USDC units: the one given, or the amount asked plus 20 % of fees, or 100 USDC. */
export function ceilingOf(input = {}, max) {
  if (max !== undefined && max !== null && max !== '') return ethers.parseUnits(String(max), 6)
  const asked = [input.amount, input.stake, input.stakeUsdc].find((value) => /^\d+(\.\d{1,6})?$/.test(String(value ?? '')))
  return asked !== undefined ? ethers.parseUnits(String(asked), 6) * 12n / 10n : ethers.parseUnits('100', 6)
}

/** Verifies a prepared action and returns the transactions to sign, or refuses it. `trust`: { trusted, tokens } of
 *  CantorFi or of the site; `owner`: its name in the refusals; `max`: ceiling in USDC. */
/** Addresses the person wrote in the request itself (an invited writer, a recipient): a call may name them, the person
 *  chose them. They never receive an allowance: the allowance check stays on the contracts of the site. */
function addressesIn(input) {
  const found = []
  const walk = (value) => {
    if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) found.push(value.toLowerCase())
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(input)
  return found
}

export async function check(prepared, { context, trust, owner = 'CantorFi', input = {}, max }) {
  const { contracts, provider, wallet } = context
  const steps = prepared?.transactions || []
  if (!steps.length) refuse('No transaction was prepared')
  if (BigInt(prepared.chainId) !== BigInt(contracts.chainId)) refuse(`Prepared for chain ${prepared.chainId}, the wallet is on chain ${contracts.chainId}`)
  const { trusted, tokens, accounts = new Set() } = trust
  // ETH leaves the wallet for a swap sold in ETH, or for a deposit or a repayment asked in ETH, which only a vault takes.
  const toVault = ['supply', 'repay'].includes(input.action) && (input.inEth === true || key(input.vault ?? '') === 'eth')
  const ethAsked = toVault || key(input.from ?? '') === 'eth' ? ethers.parseEther(String(input.amount)) : 0n
  const allowances = new Map()
  for (const step of steps) {
    const target = key(step.to), value = BigInt(step.value || 0)
    if (!same(step.from, wallet.address)) refuse('Prepared for another wallet')
    if (value !== 0n && (value > ethAsked || !(toVault ? trusted.has(target) : same(step.to, contracts.swapRouter)))) refuse(`"${step.description}" sends ETH that was not asked`)
    if (TOKEN_MOVES.has(String(step.data || '').slice(0, 10).toLowerCase())) {
      let to, amount
      try { [to, amount] = MOVE.decodeFunctionData('transfer', step.data) } catch { refuse(`"${step.description}" moves a token directly`) }
      if (!accounts.has(key(to)) || same(step.to, contracts.tokens.USDC)) refuse(`"${step.description}" moves a token directly`)
      // Held to the rules of an allowance below: a token the request names, up to the quantity it asks.
      allowances.set(target, (allowances.get(target) || 0n) + amount)
      continue
    }
    if (trusted.has(target)) {
      trusted.get(target)?.(step, wallet.address)
      const given = new Set([...(trust.parties || [])].map(key).concat(addressesIn(input)))
      const others = owner === 'CantorFi' ? [] : await foreignWallets(step.data, wallet.address, trusted, provider, given)
      if (others.length) refuse(`"${step.description}" names the wallet ${others[0]}, which is not this one`)
      continue
    }
    if (target === PLACER && value === 0n) continue
    if (await keepsRecords(step, trust.exchanges, provider)) continue
    let spender, amount
    try { [spender, amount] = ALLOWANCE.decodeFunctionData('approve', step.data) } catch { refuse(`${step.to} is not a contract of ${owner} and the call is not a token allowance`) }
    if (!trusted.has(key(spender))) refuse(`The allowance names ${spender}, which is not a contract of ${owner}`)
    allowances.set(target, (allowances.get(target) || 0n) + amount)
  }
  const usdc = key(contracts.tokens.USDC)
  const ceiling = ceilingOf(input, max)
  let usdcTaken = 0n
  for (const [address, total] of allowances) {
    if (address === usdc) {
      if (total > ceiling) refuse(`The action takes up to ${ethers.formatUnits(total, 6)} USDC, above the ceiling of ${ethers.formatUnits(ceiling, 6)} USDC (raise it with --max)`)
      // The wallet must hold what the allowance lets the contract take. Only a repayment keeps a margin for the interest
      // that runs until it is mined: 20 % at most, and the contract takes only what is owed.
      const held = await new ethers.Contract(address, TOKEN, provider).balanceOf(wallet.address)
      const margin = [input.action, prepared.action].includes('repay') ? held * 12n / 10n : held
      if (total > margin) refuse(`The action takes up to ${ethers.formatUnits(total, 6)} USDC, the wallet holds ${ethers.formatUnits(held, 6)}`)
      usdcTaken += total
      continue
    }
    const token = new ethers.Contract(address, TOKEN, provider)
    const [symbol, decimals, held] = await Promise.all([token.symbol(), token.decimals(), token.balanceOf(wallet.address)])
    const named = [input.stock, input.from, input.token].filter(Boolean).some((name) => key(name) === address || key(name) === key(symbol))
    if (!named && !tokens.has(address)) refuse(`The allowance is in ${symbol} (${address}), a token the request does not name`)
    // Quantity the request asks of this token: a stock locked, or the amount, or the tokens sold.
    const quantity = input.stock ? input.stockAmount : (input.amount ?? input.tokens)
    if (!/^\d+(\.\d+)?$/.test(String(quantity ?? ''))) refuse(`The allowance takes ${symbol}, but the request gives no quantity of it`)
    const asked = ethers.parseUnits(String(quantity), decimals)
    if (total > asked) refuse(`The allowance takes ${ethers.formatUnits(total, decimals)} ${symbol}, more than the quantity asked`)
    if (total > held) refuse(`The action takes ${ethers.formatUnits(total, decimals)} ${symbol}, the wallet holds ${ethers.formatUnits(held, decimals)}`)
  }
  return { usdcTaken, steps: steps.map((step) => ({ description: step.description, to: ethers.getAddress(step.to), data: step.data, value: BigInt(step.value || 0) })) }
}

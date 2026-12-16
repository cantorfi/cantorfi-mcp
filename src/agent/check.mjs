// What the agent verifies before it signs, the same for CantorFi and for every application built on it:
//   - each transaction goes to a contract it can trust: CantorFi's own, the one an application registered on CantorFi, and
//     those this application publishes on its own site and that name the registered one as theirs;
//   - each token allowance names one of these contracts, in a token of the request, for the quantity asked at most;
//   - the USDC taken stay within the owner's ceiling, ETH leaves the wallet only for a swap sold in ETH, and a swap pays
//     this wallet.
// One refusal and nothing is signed.
import { ethers } from 'ethers'
import { AgentError } from './state.mjs'
import { published } from './door.mjs'

const ALLOWANCE = new ethers.Interface(['function approve(address spender, uint256 amount) returns (bool)'])
const TOKEN = ['function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function balanceOf(address account) view returns (uint256)']
const FACTORY = ['function isClientVault(address vault) view returns (bool)', 'function shareTokenOfVault(address vault) view returns (address)', 'function stakingOfVault(address vault) view returns (address)']
const VAULT = ['function token() view returns (address)']
const ROUNDS = ['function campaignIdByCreator(address creator) view returns (bytes32)',
  'function roundsOf(bytes32 campaignId) view returns ((address vault, uint256 saleAllocation, uint256 fundingGoal, uint256 pricePerToken, uint64 deadline, bool listing, uint8 outcome, uint256 sold)[])']
const ROUND_VAULT = new ethers.Interface(['function requestRelease(string evidenceUri, bytes32 evidenceHash) returns (uint256)', 'function finalizeProposal(uint256 proposalId)',
  'function withdrawCreatorFunds(address recipient, uint256 amount)', 'function claimFundingRefund()'])
const SWAP = new ethers.Interface(['function swapExactInput((address adapter, address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address recipient, uint256 deadline, bytes32 appId, bytes32 operationId) params, bytes adapterData) payable returns (uint256)'])
// Attestation registry of Base (fixed address of the network): a verification firm records its verification there.
const ATTESTATIONS = '0x4200000000000000000000000000000000000021'

const key = (address) => String(address).toLowerCase()
const same = (left, right) => key(left) === key(right)
const refuse = (reason) => { throw new AgentError(`${reason}: nothing was signed.`) }

/** A call to the vault of a round: a release request, the record of a vote, a refund, or a withdrawal paid to the wallet. */
function roundVaultCall(step, wallet) {
  let call
  try { call = ROUND_VAULT.parseTransaction({ data: step.data }) } catch { call = null }
  if (!call) refuse('A call to a round vault that is neither a release request, a vote record, a refund nor a withdrawal')
  if (call.name === 'withdrawCreatorFunds' && !same(call.args.recipient, wallet)) refuse('The withdrawal pays an address that is not this wallet')
}

/** A swap pays what it buys to this wallet, nobody else. */
function swapCall(step, wallet) {
  let call
  try { call = SWAP.parseTransaction({ data: step.data }) } catch { call = null }
  if (call && !same(call.args.params.recipient, wallet)) refuse('The swap pays an address that is not this wallet')
}

/** Contracts of CantorFi: registry, router, factory and vaults of its manifest, and the client vault the request names,
 *  recognized by the factory itself. */
async function cantorfiContracts({ contracts, provider }, input) {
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
  return { trusted, tokens }
}

/** Contracts of an application: the one registered for it on CantorFi and those its own site publishes. The two sources
 *  must agree, and each further contract must name the registered one as its own. */
async function applicationContracts({ contracts, provider }, app, toolName, input, wallet) {
  if (!app.feeRecipient) refuse(`${app.name || app.appId} has no contract registered on CantorFi`)
  const main = key(app.feeRecipient)
  const site = await published(app.routes)
  const listed = Object.values(site.contracts || {}).filter((value) => ethers.isAddress(value)).map(key)
  if (!listed.includes(main)) refuse(`The site of ${app.name} does not publish the contract registered for it on CantorFi`)
  const trusted = new Map([[main, null]]), manifestTokens = new Set(Object.values(contracts.tokens || {}).map(key))
  for (const address of listed) {
    if (address === main || manifestTokens.has(address)) continue
    const owner = await new ethers.Contract(address, ['function marketplace() view returns (address)'], provider).marketplace().catch(() => null)
    if (owner && same(owner, main)) trusted.set(address, null)
  }
  const rounds = new ethers.Contract(main, ROUNDS, provider)
  const vaultsOf = async (campaignId) => { for (const round of await rounds.roundsOf(campaignId)) trusted.set(key(round.vault), roundVaultCall) }
  // Round vaults read on the contract itself: those of the wallet's own raise, or of the raise that refunds it.
  if (toolName === 'sjothr_founder_prepare') {
    const own = await rounds.campaignIdByCreator(wallet)
    if (own !== ethers.ZeroHash) await vaultsOf(own)
  } else if (toolName === 'sjothr_backer_prepare' && input.action === 'refund') await vaultsOf(input.campaignId)
  if (toolName === 'sjothr_risk_prepare' && input.action === 'verify_entity') trusted.set(ATTESTATIONS, null)
  return { trusted, tokens: new Set() }
}

/** Verifies a prepared action and returns the transactions to sign, or refuses it. `app`: the application the tool belongs
 *  to, null for CantorFi. `max`: ceiling in USDC; without it, the amount asked plus 20 % of fees, or 100 USDC. */
export async function check(prepared, { context, app, toolName, input, max }) {
  const { contracts, provider, wallet } = context
  const steps = prepared?.transactions || []
  if (!steps.length) refuse('No transaction was prepared')
  if (BigInt(prepared.chainId) !== BigInt(contracts.chainId)) refuse(`Prepared for chain ${prepared.chainId}, the wallet is on chain ${contracts.chainId}`)
  const { trusted, tokens } = app ? await applicationContracts(context, app, toolName, input, wallet.address) : await cantorfiContracts(context, input)
  const ethAsked = key(input.from ?? '') === 'eth' ? ethers.parseEther(String(input.amount)) : 0n
  const allowances = new Map()
  for (const step of steps) {
    const target = key(step.to), value = BigInt(step.value || 0)
    if (!same(step.from, wallet.address)) refuse('Prepared for another wallet')
    if (value !== 0n && (!same(step.to, contracts.swapRouter) || value > ethAsked)) refuse(`"${step.description}" sends ETH that was not asked`)
    if (trusted.has(target)) { trusted.get(target)?.(step, wallet.address); continue }
    let spender, amount
    try { [spender, amount] = ALLOWANCE.decodeFunctionData('approve', step.data) } catch { refuse(`${step.to} is not a contract of ${app?.name || 'CantorFi'} and the call is not a token allowance`) }
    if (!trusted.has(key(spender))) refuse(`The allowance names ${spender}, which is not a contract of ${app?.name || 'CantorFi'}`)
    allowances.set(target, (allowances.get(target) || 0n) + amount)
  }
  const usdc = key(contracts.tokens.USDC)
  for (const [address, total] of allowances) {
    if (address === usdc) {
      const asked = /^\d+(\.\d{1,6})?$/.test(String(input.amount ?? '')) ? ethers.parseUnits(String(input.amount), 6) * 12n / 10n : ethers.parseUnits('100', 6)
      const ceiling = max ? ethers.parseUnits(String(max), 6) : asked
      if (total > ceiling) refuse(`The action takes up to ${ethers.formatUnits(total, 6)} USDC, above the ceiling of ${ethers.formatUnits(ceiling, 6)} USDC (raise it with --max)`)
      // An allowance may exceed what is finally taken (a repayment keeps a margin for interest): 20 % at most.
      const held = await new ethers.Contract(address, TOKEN, provider).balanceOf(wallet.address)
      if (total > held * 12n / 10n) refuse(`The action takes up to ${ethers.formatUnits(total, 6)} USDC, the wallet holds ${ethers.formatUnits(held, 6)}`)
      continue
    }
    const token = new ethers.Contract(address, TOKEN, provider)
    const [symbol, decimals, held] = await Promise.all([token.symbol(), token.decimals(), token.balanceOf(wallet.address)])
    const named = [input.stock, input.from, input.token].filter(Boolean).some((name) => key(name) === address || key(name) === key(symbol))
    if (!named && !tokens.has(address)) refuse(`The allowance is in ${symbol} (${address}), a token the request does not name`)
    const asked = ethers.parseUnits(String(input.stock ? input.stockAmount : input.amount), decimals)
    if (total > asked) refuse(`The allowance takes ${ethers.formatUnits(total, decimals)} ${symbol}, more than the quantity asked`)
    if (total > held) refuse(`The action takes ${ethers.formatUnits(total, decimals)} ${symbol}, the wallet holds ${ethers.formatUnits(held, decimals)}`)
  }
  return steps.map((step) => ({ description: step.description, to: ethers.getAddress(step.to), data: step.data, value: BigInt(step.value || 0) }))
}

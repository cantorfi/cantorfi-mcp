// The chain side of the agent: network and contracts from the CantorFi door, its provider and its wallet, and the sending
// of transactions that check.mjs has accepted.
import { ethers } from 'ethers'
import { AgentError, DOOR, agentWallet } from './state.mjs'
import { tool } from './door.mjs'

let contextPromise = null
/** Network, contracts and wallet, read once from the door: { contracts, provider, wallet }. */
export function context() {
  return contextPromise ||= (async () => {
    const contracts = await tool(DOOR, 'cantorfi_contracts')
    const provider = new ethers.JsonRpcProvider(process.env.CANTORFI_RPC_URL || contracts.publicRpc, undefined, { batchMaxCount: 1, cacheTimeout: -1 })
    const { chainId } = await provider.getNetwork()
    if (Number(chainId) !== Number(contracts.chainId)) throw new AgentError(`The RPC is on chain ${chainId}, CantorFi runs on chain ${contracts.chainId}.`)
    return { contracts, provider, wallet: await agentWallet(provider) }
  })().catch((error) => { contextPromise = null; throw error })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function retry(action, attempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await action() } catch (error) {
      // A call the contract refuses is refused for good; a network fault is tried again.
      if (attempt === attempts || error?.code === 'CALL_EXCEPTION') throw error
      await sleep(1500 * attempt)
    }
  }
}

// Base includes a transaction for a tip far below one gwei: a node that suggests more would only lock the wallet's ETH.
const MAX_TIP = ethers.parseUnits('0.01', 'gwei')
async function fees(provider) {
  const [block, suggested] = await Promise.all([provider.getBlock('latest'), provider.send('eth_maxPriorityFeePerGas', []).then(BigInt, () => MAX_TIP)])
  const tip = suggested < MAX_TIP ? suggested : MAX_TIP
  return { maxPriorityFeePerGas: tip, maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip }
}

/** Plays the whole action on the latest block, each transaction seeing the ones before it: an action the contracts would
 *  refuse halfway is stopped here, before anything is signed. */
export async function rehearse(steps) {
  const { provider, wallet } = await context()
  const calls = steps.map((step) => ({ from: wallet.address, to: step.to, data: step.data, value: ethers.toQuantity(step.value) }))
  let played
  // A node without this method: each transaction is still estimated before it is sent.
  try { played = (await provider.send('eth_simulateV1', [{ blockStateCalls: [{ calls }] }, 'latest']))[0].calls } catch { return }
  const refused = played.findIndex((call) => call.status !== '0x1')
  if (refused < 0) return
  const reason = await revertReason(played[refused].returnData || played[refused].error?.data) || played[refused].error?.message
  throw new AgentError(`The contract refuses "${steps[refused].description}"${reason ? ` (${reason})` : ''}: nothing was signed.`)
}

const ERRORS = new ethers.Interface(['error Error(string)', 'error Panic(uint256)'])
/** Why the contract refuses, in words: its message, its panic code, or the name of its error read from the public
 *  signature database of verified contracts (only the 4-byte code is sent). Undefined when there is nothing to read. */
export async function revertReason(data) {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]{8}/.test(data)) return undefined
  try {
    const parsed = ERRORS.parseError(data)
    if (parsed?.name === 'Error') return String(parsed.args[0])
    if (parsed?.name === 'Panic') return `panic ${parsed.args[0]}`
  } catch {}
  const selector = data.slice(0, 10).toLowerCase()
  try {
    const answer = await fetch(`https://api.4byte.sourcify.dev/signature-database/v1/lookup?function=${selector}&filter=true`, { signal: AbortSignal.timeout(3000) }).then((response) => response.json())
    const name = answer?.result?.function?.[selector]?.[0]?.name
    if (name) return name
  } catch {}
  return `contract error ${selector}`
}

let nextNonce = 0
/** Signs and sends, in order, transactions check.mjs has accepted; returns the confirmed hashes. */
export async function send(steps, log = () => {}) {
  const { provider, wallet } = await context()
  await rehearse(steps)
  const hashes = []
  for (const step of steps) {
    const request = { to: step.to, data: step.data, value: step.value }
    const nonce = Math.max(nextNonce, await retry(() => provider.getTransactionCount(wallet.address, 'pending')))
    // Interest accrues and prices move between the estimate and the block: the gas limit keeps half more.
    const estimate = await retry(() => provider.estimateGas({ ...request, from: wallet.address }))
    const sent = await wallet.sendTransaction({ ...request, nonce, gasLimit: estimate * 3n / 2n, ...(await retry(() => fees(provider))) })
    nextNonce = nonce + 1
    const receipt = await retry(() => sent.wait())
    if (receipt.status !== 1) throw new AgentError(`"${step.description}" reverted: ${receipt.hash}`)
    log({ step: step.description, transaction: receipt.hash, block: receipt.blockNumber })
    hashes.push(receipt.hash)
  }
  return hashes
}

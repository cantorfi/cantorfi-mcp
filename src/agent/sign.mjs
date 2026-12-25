// What a site may ask the agent to sign, each kind checked on the chain before anything is signed:
//   - a message (EIP-191) in plain words that names this wallet, to open a session or state who it is: it moves nothing;
//   - typed data (EIP-712): a USDC authorization from this wallet to a contract the agent trusts on this site, within the
//     ceiling and for a few minutes at most; or a message whose verifying contract is trusted on this site and whose
//     addresses are this wallet or contracts it trusts;
//   - a signed action relayed for the wallet (signedAction): its contract and its target trusted on this site, for this
//     wallet, naming no other wallet, within the ceiling, valid for one hour at most, and its digest equal to the one the
//     contract computes.
import { ethers } from 'ethers'
import { AgentError } from './state.mjs'
import { context } from './chain.mjs'
import { ceilingOf, foreignWallets } from './check.mjs'
import { key } from './site.mjs'

const refuse = (reason) => { throw new AgentError(`${reason}: nothing was signed.`) }
const AUTHORIZATIONS = new Set(['TransferWithAuthorization', 'ReceiveWithAuthorization'])
const HOUR = 3_600
// An authorization of a cent at most may stay valid longer, up to a year: it can't take anything of value. A buy order
// that waits for its price is signed this way (a transfer of 0.000001 USDC puts the position in the buyer's name).
const DUST = 10_000n
const YEAR = 366 * 24 * HOUR

/** The later of the chain's clock and this machine's: the token judges an authorization on the first, the site on the second. */
async function chainNow(provider) {
  return Math.max(Number((await provider.getBlock('latest')).timestamp), Math.floor(Date.now() / 1000))
}

/** A message in plain words that names this wallet. */
export async function signText(message) {
  const { wallet } = await context()
  const text = String(message ?? '')
  if (!text || text.length > 4000 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) refuse('The message is not plain text')
  if (/^0x[0-9a-fA-F]*$/.test(text.trim())) refuse('The message is a hexadecimal value, not words')
  if (!text.toLowerCase().includes(wallet.address.toLowerCase())) refuse('The message does not name this wallet')
  return wallet.signMessage(text)
}

/** Addresses written in a typed message, at any depth. */
function addressesIn(value, found = []) {
  if (typeof value === 'string' && ethers.isAddress(value)) found.push(key(value))
  else if (Array.isArray(value)) value.forEach((item) => addressesIn(item, found))
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => addressesIn(item, found))
  return found
}

/** Typed data (EIP-712) of the site, checked as described above. Returns the signature and the USDC it may take. */
export async function signTyped(typedData, trust, { input = {}, max } = {}) {
  const { contracts, provider, wallet } = await context()
  const { domain, types, primaryType, message } = typedData || {}
  if (!domain || !types || !primaryType || !message || !types[primaryType]) refuse('The typed data is incomplete')
  if (Number(domain.chainId) !== Number(contracts.chainId)) refuse(`The typed data is for chain ${domain.chainId}`)
  if (!ethers.isAddress(domain.verifyingContract)) refuse('The typed data names no verifying contract')
  const { EIP712Domain: _domain, ...signed } = types
  const verifying = key(domain.verifyingContract)
  let usdc = 0n
  if (AUTHORIZATIONS.has(primaryType)) {
    if (verifying !== key(contracts.tokens.USDC)) refuse('The authorization is not in the USDC of CantorFi')
    const token = new ethers.Contract(domain.verifyingContract, ['function DOMAIN_SEPARATOR() view returns (bytes32)'], provider)
    if (await token.DOMAIN_SEPARATOR() !== ethers.TypedDataEncoder.hashDomain(domain)) refuse('The signing domain is not the token\'s')
    if (key(message.from) !== key(wallet.address)) refuse('The authorization is not from this wallet')
    if (!trust.trusted.has(key(message.to))) refuse(`The authorization pays ${message.to}, which is not a contract the agent trusts on this site`)
    usdc = BigInt(message.value)
    const ceiling = ceilingOf(input, max)
    if (usdc > ceiling) refuse(`The authorization takes ${ethers.formatUnits(usdc, 6)} USDC, above the ceiling of ${ethers.formatUnits(ceiling, 6)} USDC (raise it with --max)`)
    const [longest, words] = usdc <= DUST ? [YEAR, 'a year'] : [HOUR, 'an hour']
    if (Number(message.validBefore) > await chainNow(provider) + longest) refuse(`The authorization stays valid for more than ${words}`)
  } else {
    if (!trust.trusted.has(verifying)) refuse(`The typed data is verified by ${domain.verifyingContract}, which is not a contract the agent trusts on this site`)
    for (const address of addressesIn(message)) {
      if (address !== key(wallet.address) && !trust.trusted.has(address)) refuse(`The typed data names ${address}, neither this wallet nor a contract the agent trusts on this site`)
    }
  }
  return { signature: await wallet.signTypedData(domain, signed, message), usdc }
}

/**
 * A signed action relayed for the wallet: { contract, digestView, action, digest }. The action is an object with at
 * least account, target, value, relayFee and deadline; digestView is the view of `contract` that computes its digest,
 * for example "actionDigest((address account,address target,uint256 value,uint256 relayFee,uint256 nonce,uint64 deadline,bytes data))".
 * Returns the signature (personal_sign of the 32-byte digest) and the USDC it may take.
 */
export async function signAction(block, trust, { input = {}, max } = {}) {
  const { provider, wallet } = await context()
  const { contract, digestView, action, digest } = block || {}
  if (!ethers.isAddress(contract) || !action || typeof action !== 'object' || !/^0x[0-9a-fA-F]{64}$/.test(digest || '')) refuse('The signed action is incomplete')
  if (!trust.trusted.has(key(contract))) refuse(`The action is run by ${contract}, which is not a contract the agent trusts on this site`)
  if (key(action.account) !== key(wallet.address)) refuse('The action is not for this wallet')
  if (!ethers.isAddress(action.target) || !trust.trusted.has(key(action.target))) refuse(`The action calls ${action.target}, which is not a contract the agent trusts on this site`)
  const others = await foreignWallets(action.data, wallet.address, trust.trusted, provider, trust.parties)
  if (others.length) refuse(`The action names the wallet ${others[0]}, which is not this one`)
  const usdc = BigInt(action.value ?? 0) + BigInt(action.relayFee ?? 0)
  const ceiling = ceilingOf(input, max)
  if (usdc > ceiling) refuse(`The action takes ${ethers.formatUnits(usdc, 6)} USDC, above the ceiling of ${ethers.formatUnits(ceiling, 6)} USDC (raise it with --max)`)
  // The contract judges the deadline on the chain's clock.
  const now = Number((await provider.getBlock('latest')).timestamp)
  if (!(Number(action.deadline) > now - 60) || Number(action.deadline) > now + HOUR) refuse('The action has expired or stays valid for more than an hour')
  let fragment
  try { fragment = ethers.FunctionFragment.from(`function ${digestView} view returns (bytes32)`) } catch { refuse('The digest view of the action is not readable') }
  if (fragment.inputs.length !== 1) refuse('The digest view must take the action alone')
  const face = new ethers.Interface([fragment])
  const computed = face.decodeFunctionResult(fragment, await provider.call({ to: contract, data: face.encodeFunctionData(fragment, [action]) }))[0]
  if (computed !== digest) refuse('The digest is not the one the contract computes for this action')
  return { signature: await wallet.signMessage(ethers.getBytes(digest)), usdc }
}

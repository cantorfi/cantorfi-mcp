// What Sjothr needs beyond the common path (src/agent/actions.mjs): the law of its tribunal checked against its on-chain
// fingerprint, a juror's hidden findings with their salt, a founder's update with files fingerprinted here, and the
// verification of a company by its official website.
import { ethers } from 'ethers'
import { AgentError, DOOR, readState, saveState } from '../agent/state.mjs'
import { published, tool } from '../agent/door.mjs'
import { context } from '../agent/chain.mjs'
import { act, application, read } from '../agent/actions.mjs'

const same = (left, right) => String(left).toLowerCase() === String(right).toLowerCase()

/** The four findings of a juror under Sjothr's code, in the order of the code (Articles 10 to 13). */
export const FINDINGS = ['default', 'eligible', 'loss', 'goodFaith']
const CODE = new ethers.Interface(['function riskPoolCode(bytes32 poolId) view returns (uint16 number, (bytes32 hash, uint64 since, string uri) code, uint8 companyBreach)'])

/** The law of a portfolio: Sjothr's code from the door, its text checked here against the fingerprint read on the
 *  Sjothr contract itself (never trusted from the door alone). */
export async function code(poolId) {
  const law = await read('sjothr_code', poolId ? { poolId } : {})
  if (!poolId) return law
  const [{ provider }, app] = await Promise.all([context(), application('sjothr')])
  const [number, onChain] = await new ethers.Contract(app.feeRecipient, CODE, provider).riskPoolCode(poolId)
  const fingerprint = ethers.keccak256(ethers.toUtf8Bytes(law.text || ''))
  if (Number(number) !== law.codeVersion || !same(onChain.hash, fingerprint)) {
    throw new AgentError(`The code given by the door is not the one fixed on chain for ${poolId} (version ${number}, ${onChain.hash}): do not judge from it.`)
  }
  return { ...law, verifiedOnChain: `The text's keccak256 equals the fingerprint of version ${number} read on the Sjothr contract.` }
}

/** Established findings from a list of names (`none` for none). */
export function findingsFrom(list) {
  const named = String(list || '').split(',').map((item) => item.trim()).filter(Boolean)
  if (named.length === 1 && named[0] === 'none') return Object.fromEntries(FINDINGS.map((key) => [key, false]))
  const unknown = named.filter((item) => !FINDINGS.includes(item))
  if (!named.length || unknown.length) throw new AgentError(`Findings are the established ones among ${FINDINGS.join(', ')}, separated by commas, or none.`)
  return Object.fromEntries(FINDINGS.map((key) => [key, named.includes(key)]))
}

/** Juror of Sjothr's tribunal: hidden findings on a contested claim, after checking the portfolio's code on chain.
 *  The salt is drawn here and kept with the findings and the reasons in the agent's state before anything is sent: without
 *  it the findings can't be opened and the ticket is lost. */
export async function vote(poolId, findings, reasons, max, log = () => {}) {
  const law = await code(poolId)
  if (!law.readFingerprint) throw new AgentError(`No dispute is open to jurors on ${poolId}; see: cantorfi-agent sjothr tribunal`)
  const salt = ethers.hexlify(ethers.randomBytes(32))
  const state = await readState()
  await saveState({ ...state, sjothrVotes: { ...(state.sjothrVotes || {}), [poolId.toLowerCase()]: { findings, reasons, salt } } })
  const result = await act('sjothr_risk_prepare', { action: 'vote', poolId, findings, reasons, salt, readFingerprint: law.readFingerprint }, { max: max || '5', log })
  return { ...result, keep: `Salt, findings and reasons are kept in the agent state; open them with: cantorfi-agent sjothr reveal ${poolId}` }
}

/** Opens the hidden findings left by this agent on a contested claim, with its reasons. */
export async function reveal(poolId, log = () => {}) {
  const saved = (await readState()).sjothrVotes?.[poolId.toLowerCase()]
  if (!saved?.findings) throw new AgentError(`This agent left no hidden vote on ${poolId}.`)
  return act('sjothr_risk_prepare', { action: 'reveal', poolId, findings: saved.findings, reasons: saved.reasons, salt: saved.salt }, { log })
}

const ATTESTED = new ethers.Interface(['event Attested(address indexed recipient, address indexed attester, bytes32 uid, bytes32 indexed schema)'])

/** Verification of a company or of a verification firm by its official website, with its LEI or with its legal name, its
 *  country and its official number. Its file must be online first; the agent then signs the statement, which must name this
 *  wallet and this domain and nothing else than the company, and records the attestation signed by Sjothr. */
export async function verify(company, log = () => {}) {
  const { wallet, provider } = await context()
  const asked = await tool(DOOR, 'sjothr_risk_prepare', { action: 'verify_entity', ...company, wallet: wallet.address })
  const domain = new URL(asked.publish.url).hostname
  const lines = ['Sjothr entity verification', `Wallet: ${wallet.address.toLowerCase()}`, `LEI: ${company.lei ?? ''}`, `Domain: ${domain}`,
    ...(company.lei ? [] : [`Name: ${company.legalName}`, `Country: ${company.country}`, `Number: ${company.registrationNumber}`])]
  if (asked.statement !== lines.join('\n')) throw new AgentError('The statement to sign is not the verification of this company for this wallet: nothing was signed.')
  const online = await published(asked.publish.url).catch(() => null)
  if (!online?.wallets?.some((entry) => same(entry, wallet.address))) return { publish: asked.publish, checks: asked.checks, next: 'Put this content online at this address, then run the same command again.' }
  const result = await act('sjothr_risk_prepare', { action: 'verify_entity', ...company, signature: await wallet.signMessage(asked.statement) }, { log })
  const receipt = await provider.getTransactionReceipt(result.transactions.at(-1))
  const event = receipt.logs.map((entry) => { try { return ATTESTED.parseLog(entry) } catch { return null } }).find(Boolean)
  return { ...result, attestation: event?.args.uid, next: 'Give this attestation to publish (company) or to sign_engagement (verification firm).' }
}

const FILE_KINDS = [[/^image\//, 'photo'], [/^video\//, 'video'], [/^application\/pdf/, 'pdf']]
const EXTENSIONS = { jpg: 'photo', jpeg: 'photo', png: 'photo', gif: 'photo', webp: 'photo', avif: 'photo', mp4: 'video', webm: 'video', mov: 'video', m4v: 'video', pdf: 'pdf' }
const MAX_FILE_BYTES = 200 * 1024 * 1024

/** Fingerprint (keccak256 of the exact bytes) and kind of a public file, read here at publication. */
export async function fingerprintFile(file) {
  const url = String(file?.url || '')
  if (!/^https:\/\//.test(url)) throw new AgentError(`${url || 'A file'} must be a public https address to be fingerprinted.`)
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new AgentError(`${url} answered ${response.status}: the file can't be fingerprinted.`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) throw new AgentError(`${url} is empty or larger than 200 MB.`)
  const type = String(response.headers.get('content-type') || '').toLowerCase()
  const extension = url.split('?')[0].split('.').pop().toLowerCase()
  const kind = file.kind || FILE_KINDS.find(([pattern]) => pattern.test(type))?.[1] || EXTENSIONS[extension]
  if (!kind) throw new AgentError(`${url} is neither a photo, a video nor a PDF.`)
  return { name: String(file.name || decodeURIComponent(url.split('?')[0].split('/').pop())).slice(0, 120), kind, url, fingerprint: ethers.keccak256(bytes) }
}

/** Founder's update, written by the founder's wallet or by the writer it invited (its AI agent): what was really done,
 *  with public links and files, each file fingerprinted here from its bytes. A writer names the raise (campaignId). */
export async function progress(update, campaignId, log = () => {}) {
  const files = []
  for (const file of update.files || []) files.push(await fingerprintFile(file))
  const input = { action: 'publish_update', title: update.title, text: update.text, links: update.links || [], files, ...(campaignId ? { campaignId } : {}) }
  return { ...(await act('sjothr_founder_prepare', input, { log })), files }
}

/** The founder invites (or removes, with none) the wallet of its AI agent as the writer of its updates. */
export const setWriter = (writer, log = () => {}) => act('sjothr_founder_prepare', { action: 'set_writer', writer: writer === 'none' ? null : writer }, { log })

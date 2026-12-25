// One tool of a site, followed to its end, with nothing written here for one site in particular. The tool is called by
// the site's route; its answer says what the wallet must do, and the agent does it after its checks:
//   - transactions (with chainId): checked (check.mjs), signed and sent in order;
//   - signedAction: { contract, digestView, action, digest, relay | payment }: checked and signed (sign.mjs), then
//     posted to the relay, or sent with an x402 payment to a contract the agent trusts on this site;
//   - signature: { message | typedData, then }: checked and signed, then given to the next tool (then.tool with
//     then.arguments) or posted (then.post with then.body), under the name `signature`;
//   - links: [{ from, view, args, to }]: contracts made for this action (a raise's vault, a market), trusted only once
//     the chain confirms they are linked to the site's trusted contracts.
// Any other answer is returned as it is. The USDC taken over the whole action stay within one ceiling.
import { ethers } from 'ethers'
import { AgentError } from './state.mjs'
import { context, send } from './chain.mjs'
import { ceilingOf, check } from './check.mjs'
import { callTool, key, originOf, site, trustFor } from './site.mjs'
import { signAction, signText, signTyped } from './sign.mjs'
import { payX402 } from './x402.mjs'

const STEPS = 6

/** The agent's own address, given when the tool takes a wallet and none is named. */
function withWallet(tool, input, wallet) {
  const properties = tool.inputSchema?.properties
  return properties && typeof properties === 'object' && 'wallet' in properties && input.wallet === undefined ? { ...input, wallet } : input
}

/** A signature or a signed action posted where the site said: https, or http on this machine. */
async function post(url, body) {
  originOf(url)
  let response
  try {
    response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
  } catch { throw new AgentError(`${url} is unreachable, retry later.`) }
  const answer = await response.json().catch(() => null)
  if (!response.ok) throw new AgentError(`${url} refused (${answer?.error || `HTTP ${response.status}`}).`)
  return answer
}

const strip = ({ transactions: _t, sendCalls: _s, send: _h, links: _l, signedAction: _a, signature: _g, wallet: _w, network: _n, chainId: _c, ...answer }) => answer

/** Runs one tool of a site to its end. `max`: ceiling in USDC for the whole action. Returns the answer and what it took. */
export async function use(siteText, toolName, input = {}, { max, log } = {}) {
  const where = await site(siteText)
  const env = await context()
  const ceiling = ceilingOf(input, max)
  let name = toolName, args = input, spent = 0n
  const left = () => ethers.formatUnits(ceiling - spent, 6)
  for (let step = 0; step < STEPS; step += 1) {
    const tool = where.tools.find((entry) => entry.name === name)
    if (!tool) throw new AgentError(`${name} is not a tool of ${where.name}; see: cantorfi-agent site ${where.origin}`)
    const result = await callTool(where, name, withWallet(tool, args, env.wallet.address))
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result
    const trust = await trustFor(where, result.links)
    if (Array.isArray(result.transactions) && result.transactions.length) {
      const checked = await check(result, { context: env, trust, owner: where.name, input, max: left() })
      const transactions = await send(checked.steps, log)
      spent += checked.usdcTaken
      return { done: checked.steps.at(-1).description, transactions, spentUsdc: ethers.formatUnits(spent, 6), ...strip(result) }
    }
    if (result.signedAction && typeof result.signedAction === 'object') {
      const block = result.signedAction
      const { signature, usdc } = await signAction(block, trust, { input, max: left() })
      if (block.payment?.url) {
        const paid = await payX402({ url: block.payment.url, body: { ...(block.payment.body || {}), action: block.action, signature }, wallet: env.wallet, provider: env.provider,
          maxAtomic: ceiling - spent, expect: { payTo: (address) => trust.trusted.has(key(address)), asset: env.contracts.tokens.USDC } })
        if (!paid.paid) throw new AgentError(`${where.name} did not take the payment (HTTP ${paid.status}): ${paid.body?.error || paid.reason || 'refused'}.`)
        spent += BigInt(paid.paid.amountAtomic) > usdc ? BigInt(paid.paid.amountAtomic) : usdc
        return { done: name, paid: { ...paid.paid, amount: `${ethers.formatUnits(paid.paid.amountAtomic, 6)} USDC` }, spentUsdc: ethers.formatUnits(spent, 6), answer: paid.body, ...strip(result) }
      }
      if (!block.relay) throw new AgentError(`${where.name} gave no relay nor payment for the signed action: nothing was sent.`)
      const answer = await post(block.relay, { action: block.action, signature })
      spent += usdc
      return { done: name, relayed: answer, spentUsdc: ethers.formatUnits(spent, 6), ...strip(result) }
    }
    if (result.signature && typeof result.signature === 'object' && (result.signature.typedData || typeof result.signature.message === 'string')) {
      const request = result.signature
      const signed = request.typedData ? await signTyped(request.typedData, trust, { input, max: left() }) : { signature: await signText(request.message), usdc: 0n }
      spent += signed.usdc
      if (request.then?.tool) { name = String(request.then.tool); args = { ...(request.then.arguments || {}), signature: signed.signature }; continue }
      if (request.then?.post) return { done: name, answer: await post(request.then.post, { ...(request.then.body || {}), signature: signed.signature }), spentUsdc: ethers.formatUnits(spent, 6), ...strip(result) }
      return { ...strip(result), signature: signed.signature, spentUsdc: ethers.formatUnits(spent, 6) }
    }
    return spent ? { ...result, spentUsdc: ethers.formatUnits(spent, 6) } : result
  }
  throw new AgentError(`${where.name} asked for more than ${STEPS} steps in one action: stopped.`)
}

/** Signs one request a site gave (message or typed data), with the same checks, for a caller that chains the steps itself. */
export async function signFor(siteText, request, { input = {}, max } = {}) {
  const where = await site(siteText)
  const trust = await trustFor(where, request?.links)
  if (request?.typedData) {
    const { signature, usdc } = await signTyped(request.typedData, trust, { input, max })
    return { signature, spentUsdc: ethers.formatUnits(usdc, 6) }
  }
  if (typeof request?.message === 'string') return { signature: await signText(request.message), spentUsdc: '0.0' }
  throw new AgentError('Give {"message": "…"} or {"typedData": {…}} as the site gave it.')
}

// Services paid per call in USDC with x402: those of CantorFi and those each registered application publishes on its own
// site. The wallet signs a USDC authorization: no ETH, no allowance, no account.
import { ethers } from 'ethers'
import { AgentError, DOOR } from './state.mjs'
import { published, tool } from './door.mjs'
import { context } from './chain.mjs'
import { applications } from './actions.mjs'
import { payX402 } from './x402.mjs'

/** Every paid service, with the contract that must receive its price: CantorFi's own, or the one the application
 *  registered on CantorFi. */
export async function services() {
  const [{ contracts }, own, apps] = await Promise.all([context(), tool(DOOR, 'cantorfi_paid_services').catch((error) => ({ services: [], unavailable: error.message })), applications()])
  const list = (own.services || []).map((service) => ({ application: 'CantorFi', id: service.id, resource: service.resource, price: service.price, priceAtomic: service.priceAtomic, payTo: contracts.protocolRegistry,
    description: service.description, input: service.input }))
  for (const app of apps.filter((entry) => entry.registered && entry.feeRecipient && entry.routes)) {
    const site = await published(new URL('/api/x402/catalog', app.routes).href).catch(() => null)
    for (const service of site?.services || []) {
      const fixed = /^\d+$/.test(service.price?.amountAtomic || '') ? service.price.amountAtomic : null
      list.push({ application: app.name, id: service.id, resource: service.resource, price: fixed ? `${ethers.formatUnits(fixed, 6)} USDC` : service.price?.amountAtomic, priceAtomic: fixed, payTo: app.feeRecipient,
        description: service.description, input: service.input ?? service.inputSchema })
    }
  }
  return { network: contracts.network, token: contracts.tokens.USDC, services: list, ...(own.unavailable ? { cantorfi: own.unavailable } : {}) }
}

/** Pays one service. A price that depends on the action needs the owner's ceiling. */
export async function pay(id, input, max) {
  const { contracts, provider, wallet } = await context()
  const service = (await services()).services.find((entry) => entry.id === id)
  if (!service) throw new AgentError(`Unknown service "${id || ''}"; see: cantorfi-agent services`)
  if (!service.priceAtomic && !max) throw new AgentError(`The price of ${id} depends on the action (${service.price}): give your ceiling with --max <usdc>.`)
  const result = await payX402({ url: service.resource, body: input, wallet, provider, maxAtomic: max ? ethers.parseUnits(String(max), 6) : BigInt(service.priceAtomic),
    expect: { payTo: service.payTo, asset: contracts.tokens.USDC, amount: service.priceAtomic } })
  if (!result.paid) throw new AgentError(`${id} was not paid (HTTP ${result.status}): ${result.reason || JSON.stringify(result.body)}`)
  return { paid: { ...result.paid, amount: `${ethers.formatUnits(result.paid.amountAtomic, 6)} USDC` }, result: result.body }
}

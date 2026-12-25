// Services paid per call in USDC with x402: CantorFi's own (cantorfi_paid_services), and those a site publishes at
// <site>/api/x402/catalog. A site's service is paid only to a contract the agent trusts on that site (site.mjs). The
// wallet signs a USDC authorization: no ETH, no allowance, no account.
import { ethers } from 'ethers'
import { AgentError, DOOR } from './state.mjs'
import { published, tool } from './door.mjs'
import { context } from './chain.mjs'
import { key, site } from './site.mjs'
import { payX402 } from './x402.mjs'

/** Paid services of CantorFi, or of a site, with the contract that must receive their price. */
export async function services(siteText) {
  const { contracts } = await context()
  if (!siteText) {
    const own = await tool(DOOR, 'cantorfi_paid_services')
    return { network: contracts.network, token: contracts.tokens.USDC, services: (own.services || []).map((service) => ({ application: 'CantorFi', id: service.id, resource: service.resource,
      price: service.price, priceAtomic: service.priceAtomic, payTo: contracts.protocolRegistry, description: service.description, input: service.input })) }
  }
  const where = await site(siteText)
  const catalog = await published(`${where.origin}/api/x402/catalog`).catch(() => null)
  if (!catalog || !Array.isArray(catalog.services)) return { site: where.origin, network: contracts.network, token: contracts.tokens.USDC, services: [], note: `${where.origin} publishes no paid services (/api/x402/catalog).` }
  const list = catalog.services.map((service) => {
    const payTo = service.price?.payTo ?? service.payTo ?? catalog.settlement?.receiver ?? null
    const asset = service.price?.asset ?? catalog.settlement?.asset ?? null
    const fixed = /^\d+$/.test(String(service.price?.amountAtomic ?? '')) ? String(service.price.amountAtomic) : null
    const refused = !ethers.isAddress(payTo || '') ? 'no receiver published'
      : !where.trusted.has(key(payTo)) ? `paid to ${payTo}, which is not a contract the agent trusts on this site`
        : key(asset || '') !== key(contracts.tokens.USDC) ? 'not paid in the USDC of CantorFi' : null
    return { application: where.name, id: service.id, resource: service.resource, price: fixed ? `${ethers.formatUnits(fixed, 6)} USDC` : service.price?.amountAtomic ?? null,
      priceAtomic: fixed, payTo, description: service.description, input: service.input ?? service.inputSchema, ...(refused ? { refused } : {}) }
  })
  return { site: where.origin, network: contracts.network, token: contracts.tokens.USDC, services: list }
}

/** Pays one service of CantorFi, or of a site. A price that depends on the action needs the owner's ceiling. */
export async function pay(id, input, { max, site: siteText } = {}) {
  const { contracts, provider, wallet } = await context()
  const service = (await services(siteText)).services.find((entry) => entry.id === id)
  if (!service) throw new AgentError(`Unknown service "${id || ''}"; see: cantorfi-agent services${siteText ? ` ${siteText}` : ''}`)
  if (service.refused) throw new AgentError(`${id} is not paid: ${service.refused}.`)
  if (!service.priceAtomic && !max) throw new AgentError(`The price of ${id} depends on the action (${service.price}): give your ceiling with --max <usdc>.`)
  const result = await payX402({ url: service.resource, body: input, wallet, provider, maxAtomic: max ? ethers.parseUnits(String(max), 6) : BigInt(service.priceAtomic),
    expect: { payTo: service.payTo, asset: contracts.tokens.USDC, amount: service.priceAtomic } })
  if (!result.paid) throw new AgentError(`${id} was not paid (HTTP ${result.status}): ${result.reason || JSON.stringify(result.body)}`)
  return { paid: { ...result.paid, amount: `${ethers.formatUnits(result.paid.amountAtomic, 6)} USDC` }, result: result.body }
}

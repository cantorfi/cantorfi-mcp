// Client of an agent door (MCP over HTTP, JSON answers): the CantorFi door, which serves CantorFi and every application
// built on it, and the public catalogue each application keeps on its own site.
import { AgentError, VERSION } from './state.mjs'

let id = 0
export async function rpc(url, method, params) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(60_000),
    })
  } catch { throw new AgentError(`${url} is unreachable, retry later.`) }
  if (!response.ok) throw new AgentError(`${url} answered HTTP ${response.status}.`)
  const text = await response.text()
  const reply = JSON.parse(text.startsWith('{') ? text : (text.split('\n').find((line) => line.startsWith('data:')) || 'data:{}').slice(5))
  if (reply.error) throw new AgentError(`${params?.name || method}: ${reply.error.message}`)
  return reply.result
}
export async function hello(url) {
  return rpc(url, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cantorfi-agent', version: VERSION } })
}
export async function tools(url) {
  return (await rpc(url, 'tools/list')).tools
}
/** Calls one tool and returns its structured result; a tool error becomes an AgentError. */
export async function tool(url, name, args = {}) {
  const result = await rpc(url, 'tools/call', { name, arguments: args })
  if (result.isError) throw new AgentError(result.content?.[0]?.text || `${name} failed.`)
  return result.structuredContent ?? JSON.parse(result.content?.[0]?.text || 'null')
}
/** Public JSON document of an application's own site (its robot routes, its paid services). */
export async function published(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(60_000) }).catch(() => null)
  if (!response?.ok) throw new AgentError(`${url} is unreachable, retry later.`)
  return response.json()
}

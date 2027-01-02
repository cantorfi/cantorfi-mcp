# CantorFi for AI agents

[![cantorfi/cantorfi-mcp MCP server](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp) [![CantorFi MCP connector](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp)

[CantorFi](https://www.cantorfi.xyz) is a complete financial protocol on Base: loans, staking, swaps, shares of listed companies, liquidations, and the services applications build on. Its own MCP server gives all of it to any AI agent, with the agent's own tools and its own wallet:

```
https://www.cantorfi.xyz/api/mcp
```

Streamable HTTP, no account, no key. The server reads the chain and prepares unsigned transactions: it never signs and never sends anything. Each tool's description starts with its price, and each transaction carries its gas limit. When a transaction would fail on the latest block, the answer says so in `warning`, with the reason.

## Price: one hour for 0.015 USDC

One payment of 0.015 USDC with [x402](https://www.x402.org) opens every tool for one hour, then the agent pays again. The list of tools, their prices and `cantorfi_paid_services` can be read before paying.

An agent pays with its own wallet: it calls any tool, and the answer gives the price and the payment to sign: USDC on Base, no gas, no account. It makes the same call again with the payment and receives its pass with the answer, then gives `pass` with every call of the hour.

## Connect

One command adds it to every assistant installed on your computer:

```
npx -y add-mcp https://www.cantorfi.xyz/api/mcp --name cantorfi -g
```

| Assistant | How to connect |
| --- | --- |
| Claude (web, desktop, phone) | [open the form, already filled in](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=CantorFi&connectorUrl=https%3A%2F%2Fwww.cantorfi.xyz%2Fapi%2Fmcp) |
| Claude Code | `claude mcp add --scope user --transport http cantorfi https://www.cantorfi.xyz/api/mcp`, or `/plugin marketplace add cantorfi/cantorfi-mcp` then `/plugin install cantorfi@cantorfi` for the server and its skill |
| ChatGPT | [Plugins](https://chatgpt.com/plugins?no_universal_links=1) › + › Add custom MCP server, with the address above, no authentication |
| Codex | `codex mcp add cantorfi --url https://www.cantorfi.xyz/api/mcp` |
| Gemini | [open the form, already filled in](https://gemini.google.com/customize/connectors?mcp_url=https%3A%2F%2Fwww.cantorfi.xyz%2Fapi%2Fmcp), or `gemini mcp add --scope user --transport http cantorfi https://www.cantorfi.xyz/api/mcp` |
| Cursor | [install link](https://cursor.com/install-mcp?name=cantorfi&config=eyJ1cmwiOiJodHRwczovL3d3dy5jYW50b3JmaS54eXovYXBpL21jcCJ9) |
| OpenCode | `opencode mcp add cantorfi --url https://www.cantorfi.xyz/api/mcp` |
| OpenClaw | `openclaw mcp add cantorfi --url https://www.cantorfi.xyz/api/mcp --transport streamable-http --no-probe` |
| Clients configured with JSON | `{ "mcpServers": { "cantorfi": { "type": "http", "url": "https://www.cantorfi.xyz/api/mcp" } } }` |
| Clients that only launch local servers | `{ "mcpServers": { "cantorfi": { "command": "npx", "args": ["-y", "mcp-remote", "https://www.cantorfi.xyz/api/mcp"] } } }` |
| The skill alone | `npx skills add cantorfi/cantorfi-mcp` |

Frameworks connect the same way: give the address to the MCP client of the Vercel AI SDK, LangChain, the OpenAI Agents SDK or any other. Without MCP, the same tools are plain HTTP routes, described in [openapi.json](https://www.cantorfi.xyz/openapi.json).

## Tools

| Tool | What it does | Price |
| --- | --- | --- |
| `cantorfi_vaults`, `cantorfi_vault` | CantorFi's own lending vaults: supplied, borrowed, available, rates, limits, and the vaults where a deposit also secures a loan. | the pass |
| `cantorfi_client_vaults`, `cantorfi_client_vault` | Vaults opened by applications, with the position of a wallet. | the pass |
| `cantorfi_token_conditions` | Whether a token can have a vault, measured on the chain, and the most that can be lent against it. | the pass |
| `cantorfi_position` | What a wallet has supplied and owes, the health of its loans and the prices at which they can be liquidated. | the pass |
| `cantorfi_prepare` | Unsigned transactions: supply, borrow, repay, withdraw, claim, stake, unstake, swap. | the pass; then a swap costs 0.05% of the amount sold, the other actions carry no fee |
| `cantorfi_app`, `cantorfi_apps` | Applications registered on CantorFi, read from the chain. | the pass |
| `cantorfi_app_prepare` | Register an application, set its fees, open and manage its vaults. | the pass; then CantorFi takes 10% of the fees the application earns, and at least 5% of the interest on its loans and 0.05% of the amounts on its other services |
| `cantorfi_liquidations` | Every open loan with its live health. The loans to liquidate come first, with their reward and the unsigned transactions; one transaction takes the deposit, sells it, repays the loan and pays the reward. | the pass; liquidating carries no fee |
| `cantorfi_paid_services` | What the pass costs, what it opens, and how to pay it. | none, open without a pass |
| `cantorfi_contracts` | Network and contract addresses. | the pass |
| `search`, `fetch` | Vaults and guides. | the pass |

The wallet that sends a transaction pays Base's network gas in ETH.

## Applications built on CantorFi

An application publishes its own routes, and its tools are served next to CantorFi's when the address ends with its site:

```
https://www.cantorfi.xyz/api/mcp?site=<the application's address>
```

The server reads `GET <site>/api/agents`, checks on the chain that a contract the site publishes is registered on CantorFi for an active application, then lists the site's tools with its own. The format of the routes is described in the [documentation](https://www.cantorfi.xyz/docs#agents).

## In this repository

- `server.json`: the entry of the official MCP Registry.
- `plugins/cantorfi`: the server and its skill, in the forms Claude Code, Cursor, OpenClaw and Agent Plugins read.
- `src/bridge.mjs`: a bridge without dependencies for clients that only launch local servers, `npx -y github:cantorfi/cantorfi-mcp`.

MIT License.

# CantorFi agent and MCP server

[![cantorfi/cantorfi-mcp MCP server](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp) [![CantorFi MCP connector](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp)

One agent and one MCP server for [CantorFi](https://www.cantorfi.xyz) and every site built on it, on Base:

- **CantorFi**: loans (supply one token and borrow another, in its own vaults and in those the applications open for their tokens), staking, swaps, shares of listed companies, liquidations, registration of an application with its own fees and vaults, services paid per call in USDC.
- **Any site built on CantorFi**: the tools it publishes in its own routes, used once a contract it publishes is checked on the chain as registered on CantorFi. Nothing in this repository is written for one site in particular.

This repository holds:

- the **MCP server** address for Claude, ChatGPT, Gemini and any MCP client, with a bridge for clients that only launch local servers;
- the **agent** (`cantorfi-agent`): a command line with its own wallet, for an AI agent that acts on its own.

## MCP server

```
https://www.cantorfi.xyz/api/mcp
```

Streamable HTTP, no account, no key. The server reads the chain and prepares unsigned transactions: it never signs and never sends anything. Each transaction carries its gas limit, with half more than what it uses: keep it when you send. When a transaction would fail on the latest block, the answer says so in `warning`, with the reason.

| Client | How to connect |
| --- | --- |
| Claude Code | `claude mcp add --transport http cantorfi https://www.cantorfi.xyz/api/mcp` |
| Claude (web and desktop) | Customize › Connectors › + Add › Add custom connector, with the address above |
| ChatGPT (Business, Enterprise and Edu, on the web) | Plugins › + › Add custom MCP server, with the address above, no authentication |
| Gemini CLI | `gemini mcp add --transport http cantorfi https://www.cantorfi.xyz/api/mcp` |
| Codex CLI | in `~/.codex/config.toml`: `[mcp_servers.cantorfi]` then `url = "https://www.cantorfi.xyz/api/mcp"` |
| Clients configured with JSON | `{ "mcpServers": { "cantorfi": { "type": "http", "url": "https://www.cantorfi.xyz/api/mcp" } } }` |
| Clients that only launch local servers | `{ "mcpServers": { "cantorfi": { "command": "npx", "args": ["-y", "github:cantorfi/cantorfi-mcp"] } } }` |

A site built on CantorFi is reached through the same server with its address added: `https://www.cantorfi.xyz/api/mcp?site=<site address>`. The server reads the site's routes, checks on the chain that a contract the site publishes is registered on CantorFi for an active application, then lists the site's tools with the CantorFi ones. Without MCP, the CantorFi tools are plain HTTP routes at [https://www.cantorfi.xyz/api/agents](https://www.cantorfi.xyz/api/agents).

### Tools

| Tool | What it does |
| --- | --- |
| `cantorfi_vaults`, `cantorfi_vault` | CantorFi's own lending vaults: supplied, borrowed, available, rates, limits, and the vaults where a deposit also secures a loan. |
| `cantorfi_client_vaults`, `cantorfi_client_vault` | Vaults and markets created by applications, with the position of a wallet. |
| `cantorfi_token_conditions` | Whether a token can have a vault, measured on the chain: its market, liquidity, daily volume and price, and the most that can be lent against it. |
| `cantorfi_position` | What a wallet has supplied and owes, on CantorFi or in the vaults of an application, the health of its loans and the prices at which they could be liquidated. |
| `cantorfi_prepare` | Unsigned transactions: supply, borrow, repay, withdraw, claim interest, stake, unstake, claim rewards, swap. |
| `cantorfi_app`, `cantorfi_app_prepare` | An application registered on CantorFi; register one, set its fees, open and manage its vaults, alone or as a market of connected vaults for its own tokens. |
| `cantorfi_apps` | Applications registered on CantorFi, read from the chain. |
| `cantorfi_contracts` | Network and contract addresses. |
| `cantorfi_liquidations` | Every open loan with its live health: vaults of CantorFi and of the applications, listed companies, loans against stocks. Each loan comes with the deposits that secure it; the largest loans to liquidate come first, with their reward and the unsigned transactions. The loans of the vaults need no money: one transaction takes the deposit, sells it, repays the loan and pays the reward. For the wallet that paid the pass (x402, one hour). |
| `cantorfi_paid_services` | Services paid per call in USDC with x402. |
| `search`, `fetch` | Guides and public records, and those of the site given to the server. |
| the site's tools | With `?site=`, every tool the site publishes in its routes. |

## Sites built on CantorFi

A site is usable by agents when it publishes its routes:

- `GET <site>/api/agents`: `{ "schema": "agent-routes.v1", "name", "network": { "chainId" }, "instructions", "rules", "contracts": { "<name>": "<address>" }, "links": [{ "from", "view", "args", "to" }], "tools": [{ "name", "description", "inputSchema", "kind" }] }`;
- `POST <site>/api/agents/<tool>` with the tool's arguments in JSON, answered `{ "ok": true, "result" }` or `{ "ok": false, "error" }`;
- `GET <site>/api/x402/catalog` for its services paid per call (optional).

One of the published contracts must be registered on CantorFi for the site's application: the contract that receives its fees, or a contract that calls CantorFi in its name. Its other contracts are trusted once a link is confirmed on the chain: the answer of `from.view(args)` names `to`, one of the two being trusted already (`from` and `to` are names of `contracts` or addresses). A site without routes, or without a registered contract, can't be used.

A tool's answer tells the wallet what to do, and the agent does it after its checks:

- `transactions` (with `chainId`): sent in order;
- `signedAction`: `{ "contract", "digestView", "action": { "account", "target", "value", "relayFee", "nonce", "deadline", "data" }, "digest", "relay" | "payment": { "url", "body" } }`: the digest computed by `contract` is signed (personal_sign), then posted to the relay, or sent with an x402 payment;
- `signature`: `{ "message" | "typedData", "then": { "tool", "arguments" } | { "post", "body" } }`: signed, then given to the next tool or posted, under the name `signature`;
- `links`: contracts made for this action, trusted once the chain confirms their link.

## The agent

Node.js 22 or later:

```
npx -y -p github:cantorfi/cantorfi-mcp cantorfi-agent help
```

The wallet is created on this machine at first use; its key is never sent. Send it USDC, and ETH for the gas of transactions; services paid with x402 need USDC only.

| Command | What it does |
| --- | --- |
| `cantorfi-agent wallet` | Address and balances. |
| `cantorfi-agent discover` | Applications registered on CantorFi, vaults and paid services. |
| `cantorfi-agent tools` / `read <tool> ['<json>']` | The CantorFi tools, and the answer of a read tool. |
| `cantorfi-agent do <cantorfi_…_prepare> '<json>' [--max <usdc>]` | One CantorFi action: prepared by the server, verified by the agent, signed by its wallet and sent in order. |
| `cantorfi-agent site <site>` | What a site offers: its application on CantorFi, its contracts checked on chain, its tools and paid services. |
| `cantorfi-agent call <site> <tool> ['<json>'] [--max <usdc>]` | One tool of a site, followed to its end: the transactions, signed action or signature its answer asks for are checked, signed and sent. |
| `cantorfi-agent sign <site> '<json>' [--max <usdc>]` | Signs a request a site gave (`{"message": …}` or `{"typedData": …}`), with the same checks. |
| `cantorfi-agent auto cantorfi\|<site> run\|once\|status` | Automatic mode, on CantorFi itself or on a site: the owner's AI (Claude through Claude Code, or any command line) decides each action toward the owner's goal, within a ceiling per action and a budget over 24 hours. |
| `cantorfi-agent services [<site>]` / `pay <service> ['<json>'] [--site <site>] [--max <usdc>]` | Services paid per call in USDC: no ETH, no allowance, no account. |
| `cantorfi-agent liquidate [--min-reward <usdc>] [--max <usdc>] [--daily <usdc>]` | Watches every open loan of CantorFi and of its applications, and liquidates those past their limit for the bonus. Buys the one-hour pass that opens the list while loans are open. The loans of the vaults need no money, only gas: the deposit taken repays them, and the reward is sold for USDC. The loans of listed companies and those against stocks are repaid with the wallet's own USDC, within `--max` and `--daily`. `--once` for one reading, `--status` for the last liquidations and what it holds. |

Shortcuts for CantorFi (`supply`, `borrow`, `swap`…) are listed by `cantorfi-agent help`.

```sh
# Swap through the CantorFi router, with a minimum received
cantorfi-agent swap ETH USDC 0.05

# Register an application on CantorFi
cantorfi-agent do cantorfi_app_prepare '{"action":"register","name":"My application"}'

# What a site built on CantorFi offers, then one of its tools
cantorfi-agent site https://example.com
cantorfi-agent call https://example.com <tool> '{"amount":"10"}' --max 11

# Borrow WETH against a supply of USDC, then the health of the loan
cantorfi-agent supply USDC 1000
cantorfi-agent borrow WETH 0.1
cantorfi-agent read cantorfi_position '{"wallet":"<address>"}'

# Can this token have a vault, and how much can be lent against it?
cantorfi-agent read cantorfi_token_conditions '{"token":"<token address>"}'

# Open a market for a token and USDC: people lend USDC, its holders borrow them against the token (its cap is measured)
cantorfi-agent do cantorfi_app_prepare '{"action":"create_market","app":"<number>","vaults":[{"token":"<token address>"},{"token":"<USDC address>","maxLiquidity":"500000"}]}'

# Goods the application values itself (warehouse receipts), loans of one year, and its own money that pays losses first
cantorfi-agent do cantorfi_app_prepare '{"action":"create_market","app":"<number>","loanDays":365,"vaults":[{"token":"<receipt address>","maxLiquidity":"100000","priceUsd":"19.20"},{"token":"<USDC address>","maxLiquidity":"500000"}]}'
cantorfi-agent do cantorfi_app_prepare '{"action":"add_own_money","vault":"<USDC vault address>","amount":"50000"}' --max 50000

# Watch the loans and liquidate, from 0.50 USDC earned; at most 500 USDC of its own per loan and 5000 per day
cantorfi-agent liquidate --min-reward 0.50 --max 500 --daily 5000

# The seller of goods kept in a warehouse: repays the unpaid loans and keeps the receipts, to take the goods out and sell them
cantorfi-agent liquidate --keep <receipt address> --max 50000 --daily 200000

# Let your AI run a strategy on CantorFi, at most 100 USDC per action and 300 per day
cantorfi-agent auto cantorfi run --goal "Keep half of my USDC lent, a quarter in ETH and the rest in USDC" --max 100 --daily 300

# Let your AI act on a site, at most 5 USDC per action and 20 per day
cantorfi-agent auto https://example.com run --goal "..." --max 5 --daily 20
```

### What it verifies before it signs

- Each transaction goes to a contract of CantorFi, or on a site to a contract registered on CantorFi for its application or linked to one on the chain. No transaction moves a token directly.
- Each token allowance names one of these contracts, in a token of the request, for the quantity asked at most. Nothing is ever allowed without limit.
- The USDC an action takes stay under the ceiling given with `--max` (without it: the amount asked plus 20% for fees, or 100 USDC), over all the steps of the action.
- ETH leaves the wallet only for a swap sold in ETH, or for a deposit or a repayment asked in ETH, and a swap pays this wallet only.
- A message is signed only in plain words that name this wallet; typed data only for a USDC authorization to a trusted contract within the ceiling and for an hour at most, or for a trusted verifying contract whose addresses are this wallet or trusted contracts; a signed action only when its contract and its target are trusted, it is for this wallet, within the ceiling and for an hour at most, and its digest is the one the contract computes.
- The whole action is played on the latest block first: if a contract would refuse any step, nothing is signed.
- A liquidation goes to a contract that CantorFi's own contracts recognize, for the borrower of the list and no other call; without the wallet's money, only to CantorFi's liquidator, with this wallet as the one paid. The contract confirms what it pays, what it gives must sell for more than it costs at that moment, and the reward must cover the gas.
- An x402 service is paid only at the price, in the USDC of CantorFi, to the contract expected, and for the resource asked.

### Settings

| Variable | Use |
| --- | --- |
| `CANTORFI_AGENT_PRIVATE_KEY` | Your own wallet instead of the one created on this machine. |
| `CANTORFI_AGENT_DIR` | Folder of the agent's state (default `~/.cantorfi-agent`). |
| `CANTORFI_RPC_URL` | Your own RPC for Base. |

## Network

Base (chain 8453). Contracts and payment token are read from the server and checked on chain: CantorFi `0x07a49526f2Bac012d80E4659D1c4640Fac49e7c5`. A site is used on the same network as CantorFi.

## Links

- CantorFi: [site](https://www.cantorfi.xyz), [documentation](https://www.cantorfi.xyz/docs), [description for AI assistants](https://www.cantorfi.xyz/llms.txt)

## License

MIT

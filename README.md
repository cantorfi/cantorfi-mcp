# CantorFi agent and MCP server

[![cantorfi/cantorfi-mcp MCP server](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/servers/cantorfi/cantorfi-mcp) [![CantorFi MCP connector](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.cantorfi/cantorfi-mcp)

One agent and one MCP server for [CantorFi](https://www.cantorfi.xyz) and every application built on it, on Base:

- **CantorFi**: lending vaults, including those each registered application creates for itself, staking of the vault receipt token, swaps, registration of an application, liquidations, B20 token inspection.
- **[Sjothr](https://sjothr.xyz)**: company raises paid in USDC, with a tokenized stock or with a loan against one; votes, refunds and resale of startup tokens; the cover market and its tribunal.
- **[ICARE](https://www.icarehub.xyz)**: predictions on live esports matches, on Base Sepolia with test USDC.

This repository holds:

- the **MCP server** address for Claude, ChatGPT, Gemini and any MCP client, with a bridge for clients that only launch local servers;
- the **agent** (`cantorfi-agent`): a command line with its own wallet, for an AI agent that acts on its own.

## MCP server

```
https://www.cantorfi.xyz/api/mcp
```

Streamable HTTP, no account, no key. The server reads the chain and prepares unsigned transactions: it never signs and never sends anything.

| Client | How to connect |
| --- | --- |
| Claude Code | `claude mcp add --transport http cantorfi https://www.cantorfi.xyz/api/mcp` |
| Claude (web and desktop) | Customize › Connectors › + Add › Add custom connector, with the address above |
| ChatGPT (Business, Enterprise and Edu, on the web) | Plugins › + › Add custom MCP server, with the address above, no authentication |
| Gemini CLI | `gemini mcp add --transport http cantorfi https://www.cantorfi.xyz/api/mcp` |
| Codex CLI | in `~/.codex/config.toml`: `[mcp_servers.cantorfi]` then `url = "https://www.cantorfi.xyz/api/mcp"` |
| Clients configured with JSON | `{ "mcpServers": { "cantorfi": { "type": "http", "url": "https://www.cantorfi.xyz/api/mcp" } } }` |
| Clients that only launch local servers | `{ "mcpServers": { "cantorfi": { "command": "npx", "args": ["-y", "github:cantorfi/cantorfi-mcp"] } } }` |

Without MCP, the same tools are plain HTTP routes: [CantorFi](https://www.cantorfi.xyz/api/agents), [Sjothr](https://sjothr.xyz/api/agents).

### Tools

| Tool | What it does |
| --- | --- |
| `cantorfi_vaults`, `cantorfi_vault` | CantorFi's own lending vaults: supplied, borrowed, available, rates, limits. |
| `cantorfi_client_vaults`, `cantorfi_client_vault` | Vaults created by applications, with the position of a wallet. |
| `cantorfi_position` | What a wallet has supplied and owes. |
| `cantorfi_prepare` | Unsigned transactions: supply, borrow, repay, withdraw, claim interest, stake, unstake, claim rewards, swap. |
| `cantorfi_app`, `cantorfi_app_prepare` | An application registered on CantorFi; register one, set its fees, create and manage its vaults. |
| `cantorfi_apps` | Applications built on CantorFi and how an agent reaches them. |
| `cantorfi_contracts` | Network and contract addresses. |
| `cantorfi_liquidation_bot` | Commands of the open-source [liquidation bot](https://github.com/cantorfi/liquidation-bot). |
| `cantorfi_paid_services` | Services paid per call in USDC with x402. |
| `sjothr_campaigns`, `sjothr_campaign`, `sjothr_rules` | Raises, one raise, and the rules: fees, release of the capital, refunds, stocks accepted. |
| `sjothr_prepare` | Invest in USDC, by selling a tokenized stock, or with USDC borrowed against one. |
| `sjothr_stock_loans`, `sjothr_stock_loan_prepare` | Loans against a tokenized stock: repay, or close and take the stock back. |
| `sjothr_credit_loans`, `sjothr_credit_loan_prepare` | Raises paid with a credit line. |
| `sjothr_backer`, `sjothr_backer_prepare` | A raise seen by a backer: vote on a round or on a release, refund, redemption. |
| `sjothr_founder`, `sjothr_founder_prepare` | A founder's raise: create it, propose and open rounds, publish updates, request and withdraw the capital released. |
| `sjothr_market`, `sjothr_market_prepare` | Resale of startup tokens before their listing. |
| `sjothr_risk_portfolios`, `sjothr_risk_portfolio`, `sjothr_risk_positions` | Cover market: portfolios, one portfolio, a guarantor's positions. |
| `sjothr_risk_prepare` | Every role of the cover market: guarantor, cover buyer, verification firm, juror. |
| `sjothr_tribunal`, `sjothr_code` | Claims and disputes; the law that judges them, with its on-chain fingerprint. |
| `search`, `fetch` | Guides and public records. |

## The agent

Node.js 22 or later:

```
npx -y -p github:cantorfi/cantorfi-mcp cantorfi-agent help
```

The wallet is created on this machine at first use; its key is never sent. Send it USDC, and ETH for the gas of transactions; services paid with x402 need USDC only.

| Command | What it does |
| --- | --- |
| `cantorfi-agent wallet` | Address and balances. |
| `cantorfi-agent discover` | Applications, vaults and paid services. |
| `cantorfi-agent tools [application]` | Every tool above, with what to give. |
| `cantorfi-agent read <tool> ['<json>']` | Answer of a read tool. |
| `cantorfi-agent do <…_prepare> '<json>' [--max <usdc>]` | One action of any prepare tool: prepared by the server, verified by the agent, signed by its wallet and sent in order. |
| `cantorfi-agent services` / `pay <service> '<json>' [--max <usdc>]` | Services paid per call in USDC: no ETH, no allowance, no account. |

Shortcuts for the common actions (`supply`, `borrow`, `swap`, `sjothr invest`, `sjothr vote`, `icare bet`…) are listed by `cantorfi-agent help`.

```sh
# Swap through the CantorFi router, with a minimum received
cantorfi-agent swap ETH USDC 0.05

# Register an application on CantorFi, then create its own vault
cantorfi-agent do cantorfi_app_prepare '{"action":"register","name":"My application"}'

# Invest in a Sjothr raise: in USDC, by selling a tokenized stock, or by borrowing against one
cantorfi-agent sjothr invest <campaignId> 100
cantorfi-agent sjothr invest <campaignId> --stock <symbol> 0.5
cantorfi-agent sjothr invest <campaignId> 100 --lock <symbol> 2

# The same investment by a wallet that holds USDC only
cantorfi-agent pay sjothr.campaign.invest.x402.v1 '{"campaignId":"0x…","amount":"100"}' --max 110

# Judge a claim: read the law, vote in secret, then open the vote
cantorfi-agent sjothr code <poolId>
cantorfi-agent sjothr vote <poolId> default,eligible,loss,goodFaith --reasons @reasons.txt
cantorfi-agent sjothr reveal <poolId>
```

### What it verifies before it signs

- Each transaction goes to a contract of CantorFi, or to the contract an application registered on CantorFi; that application's own site must publish the same address, and its other contracts must name it as theirs.
- Each token allowance names one of these contracts, in a token of the request, for the quantity asked at most. Nothing is ever allowed without limit.
- The USDC an action takes stay under the ceiling given with `--max` (without it: the amount asked plus 20% for fees, or 100 USDC).
- ETH leaves the wallet only for a swap sold in ETH, and a swap pays this wallet only.
- The whole action is played on the latest block first: if a contract would refuse any step, nothing is signed.
- An x402 service is paid only at the price, in the token and to the contract expected, and for the resource asked.
- The law of a Sjothr dispute is compared with the fingerprint read on chain before a vote.

### Settings

| Variable | Use |
| --- | --- |
| `CANTORFI_AGENT_PRIVATE_KEY` | Your own wallet instead of the one created on this machine. |
| `CANTORFI_AGENT_DIR` | Folder of the agent's state (default `~/.cantorfi-agent`). |
| `CANTORFI_RPC_URL` | Your own RPC for Base. |

## Network

Base (chain 8453). Contracts and payment token are read from the server and checked on chain: CantorFi `0x07a49526f2Bac012d80E4659D1c4640Fac49e7c5`, Sjothr `0x385480900e7C1D7DD6F83E0831E43B4AB0E3f647`. The ICARE commands run on Base Sepolia.

## Links

- CantorFi: [site](https://www.cantorfi.xyz), [documentation](https://www.cantorfi.xyz/docs), [description for AI assistants](https://www.cantorfi.xyz/llms.txt)
- Sjothr: [site](https://sjothr.xyz), [developers](https://sjothr.xyz/developers), [description for AI assistants](https://sjothr.xyz/llms.txt)

## License

MIT

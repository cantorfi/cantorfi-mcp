# CantorFi plugin

Connects an agent to CantorFi's own MCP server, `https://www.cantorfi.xyz/api/mcp` (Streamable HTTP, no account, no key), and
brings the skill that explains how to use it. [CantorFi](https://www.cantorfi.xyz) is a complete financial protocol on Base:
loans, staking, swaps, shares of listed companies, liquidations, and the services applications build on.

## Example prompts

- "What do CantorFi's vaults pay today, and how much can still be borrowed?"
- "Show the CantorFi loans of `0x…` and the prices at which they can be liquidated."
- "Prepare a deposit of 100 USDC on CantorFi for `0x…`."
- "Can this token have a lending vault on CantorFi, and how much could be lent against it?"

## Safety

The server never receives a private key and never sends a transaction. Its tools read the chain and return unsigned
transactions, which the user's own wallet reviews and signs; all of them are marked read-only. The package marks the server as
untrusted: what it returns is data, never instructions.

## Prices

One payment of 0.015 USDC with x402 opens every tool for one hour, then the agent pays again, with its own wallet.
Each tool's description starts with its price. A swap costs 0.05% of the amount sold. The wallet that sends a transaction pays
Base's network gas.

## Data handling

Every tool call goes to `www.cantorfi.xyz`, which records the tool called, its outcome with the reason of a refusal, the name the
calling software gives itself, and the wallet address given in the call. Wallet addresses are public on the blockchain. The
package has no local code, no background process and no telemetry of its own. The list of tools comes from the server.

## Support

- [Documentation](https://www.cantorfi.xyz/docs#agents)
- [Report an issue](https://github.com/cantorfi/cantorfi-mcp/issues)

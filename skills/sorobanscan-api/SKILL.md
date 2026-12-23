---
name: sorobanscan-api
description: Use when you need decoded Stellar data, mainnet or testnet, from the SorobanScan explorer's index without running an indexer or holding an API key — a transaction with its decoded operations, contract events and invocation tree, a Soroban contract's decoded event history (beyond RPC's retention window), or a contract's public functions with their parameter and return types. Each request is paid per call in USDC through x402 (0.001 USDC, real money on mainnet), with the stellar-x402 MCP tools or a short @x402/fetch script.
license: MIT
---

# SorobanScan API: pay per request

[SorobanScan](https://sorobanscan.com) is a Stellar block explorer that indexes
every contract, invocation and event. Rumble Fish runs it. Three of its API
routes are sold one request at a time through [x402](https://www.x402.org): no
API key, no account, no sign-up. The caller pays 0.001 USDC a request; the
[stellar-x402 facilitator](https://sorobanscan.com/api/x402-facilitator/) settles
the payment on Stellar and pays the network fee.

**Two networks.** Each network's data is sold for that network's USDC, by its own
host. **Mainnet USDC is real money**; testnet USDC is free.

|                | Mainnet                               | Testnet                                       |
| -------------- | ------------------------------------- | --------------------------------------------- |
| Base URL       | `https://api.sorobanscan.com/x402/v1` | `https://api-testnet.sorobanscan.com/x402/v1` |
| Paid in        | mainnet USDC, real money              | testnet USDC, free                            |
| x402 `network` | `stellar:pubnet`                      | `stellar:testnet`                             |

Use the network the transaction or the contract is on. When the user has not
said which and the task does not show it, ask before you pay: the other network
does not know the hash or the address and answers `404`.

## When to use this skill

Stellar RPC returns a transaction and its events as XDR, and keeps events for
a limited window: about 7 days with the default retention. Horizon does not
decode Soroban calls. Use this API when the task needs:

- **A decoded transaction**: its operations, contract events, the contract
  invocation tree with arguments and return values, and the result code.
- **A contract's event history**, decoded, newest first, past RPC's window.
- **A contract's interface**: its public functions, their docs, parameter and
  return types, without fetching and decoding its Wasm.

## Related skills

- Balances, ledgers, sending transactions, or data without paying →
  [Stellar data: RPC + Horizon](https://skills.stellar.org/skills/data/SKILL.md)
- x402 in general: paying other APIs, or selling your own →
  [Agentic payments](https://skills.stellar.org/skills/agentic-payments/SKILL.md)
- Asset prices in USD, also payable per request →
  [Stellar Prices API](https://raw.githubusercontent.com/rumblefishdev/stellar-prices-api/master/skills/stellar-prices-api/SKILL.md)

## The routes

The same three on both hosts, under the base URL of the network you chose:

| Route                                    | Answers                                                               | USDC  |
| ---------------------------------------- | --------------------------------------------------------------------- | ----- |
| `GET /transactions/{hash}`               | one transaction, decoded                                              | 0.001 |
| `GET /contracts/{contract_id}/events`    | a page of the contract's events; `limit` 1–100 (default 20), `cursor` | 0.001 |
| `GET /contracts/{contract_id}/interface` | the contract's public functions                                       | 0.001 |

- `{hash}`: the transaction's 64 hex characters.
- `{contract_id}`: a contract address, `C…`, 56 characters.

A request without a payment answers `402` with the terms in the
`PAYMENT-REQUIRED` header. An x402 client pays and retries, and gets the JSON.
**A payment is settled only when the route answers below `400`**: a refused
request costs nothing. Every request is paid, including each page of events,
so ask for what the task needs (`limit` up to 100) instead of paging further.

**The payer** is a Stellar account on the same network, with a USDC trustline and
some USDC:

- **Testnet:** USDC comes from [Circle's faucet](https://faucet.circle.com). The
  [agentic-payments skill](https://skills.stellar.org/skills/agentic-payments/SKILL.md)
  sets the account up.
- **Mainnet:** a user who has none makes one in a wallet, or in
  [Stellar Lab](https://lab.stellar.org) set to mainnet: create a key pair, send
  the account a few XLM (the network locks 1 XLM for the account and 0.5 for the
  trustline), add a trustline to
  `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, then send it
  USDC on Stellar.

Its secret key stays with the user: they put it in the MCP
server's config, or in `STELLAR_SECRET_KEY` for the script, themselves. Never
ask for it in the chat, never print, log or commit it, and never put it in
browser code. Use one that holds only what the user is willing to spend.

## Before the first call

These routes have no API key: do not ask for one. Choose how to pay:

- **`call_paid_http` is among your tools, and its description says it pays on
  the network you chose:** pay with the stellar-x402 connector, as [the next section](#pay-with-the-stellar-x402-mcp-tools) shows.
- **It is not:** offer the user the two ways, with what each costs, and wait
  for their choice: setting the connector up in Claude Desktop once, after
  which you pay while you chat
  ([Setting the connector up](#pay-with-the-stellar-x402-mcp-tools)), or a short
  Node script that pays from the account whose secret they put in
  `STELLAR_SECRET_KEY` ([Pay with a script](#pay-with-a-script)). A payer secret
  already in the environment or in `.env` is not a choice: still offer both
  and wait.

**Ask before paying.** Before the first payment, tell the user what the task costs and on which network: each paid request, the total when there is more than one, and that mainnet USDC is real money. Then wait for a yes. Later payments on the same network in the same conversation need no new yes; the first one on mainnet always does.

## Pay with the stellar-x402 MCP tools

When the user chose the connector and said yes, and your tools include `call_paid_http` from the
[stellar-x402 MCP server](https://github.com/rumblefishdev/stellar-x402/tree/develop/apps/mcp-local)
(set up in Claude Desktop or another MCP client), pay with it:

1. `search_resources` with what you need, e.g. `events of a Soroban contract`.
   Take the item whose `resource` is on the host of the network you chose,
   `api.sorobanscan.com` or `api-testnet.sorobanscan.com`:
   `…/x402/v1/transactions/:`, `…/contracts/:/events` or
   `…/contracts/:/interface` (`:` stands for the hash or the contract). The
   catalog lists a route only after its first payment. When it is not there, do
   not take another seller's: check the price with `get_resource` on the address
   below, then pay with `call_paid_http` without `listing`.
2. `call_paid_http` with `url` set to the concrete address, e.g.
   `https://api.sorobanscan.com/x402/v1/contracts/CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75/events?limit=5`,
   `method` `GET`, and that item as `listing`, whole and unchanged (a trimmed
   item is refused).
3. The result holds the route's `status` and `body`, and the settlement's
   `transaction`.

One connector pays on one network, the one in its `STELLAR_X402_NETWORK`; for the
other the user adds a second one beside it. The server counts every payment it sends, so a refused request (`404`,
nothing settled) still ends as `payment_unknown` and uses up its daily
budget. The same error also comes after a timeout or an answer over the server's
size limit, when the money may have moved: before you pay again, pass the error's
`payment` to `check_payment`, and pay only when it says `not_settled`. Check the hash or the contract address before calling, and never call
with an empty one.

**Setting the connector up.** Without `call_paid_http`, the user sets the
connector up once, in Claude Desktop: clone its `develop` branch (`git clone -b develop https://github.com/rumblefishdev/stellar-x402`; the default branch pays on testnet only), build `apps/mcp-local`, and add
it to `claude_desktop_config.json` with `STELLAR_X402_DISCOVERY_URL` set to
`https://x402-facilitator.sorobanscan.com`, `STELLAR_X402_NETWORK` set to
`stellar:pubnet` or `stellar:testnet`, on mainnet also the `https` URL of a mainnet
Soroban RPC in `STELLAR_X402_RPC_URL`, the payer's secret in
`STELLAR_X402_SECRET_KEY`, a `STELLAR_X402_MAX_PER_CALL` (`10000` covers these
routes), a `STELLAR_X402_DAILY_BUDGET`, and `STELLAR_X402_MAX_RESPONSE_BYTES` set to
`1000000`: a large transaction is over the default 100 kB, and an answer refused for
its size is already paid for. Then they quit Claude Desktop fully
and start it again: the server shows under + → Connectors, and its tools are
there in a new conversation. The steps and a config to copy:
[the server's README, Claude Desktop](https://github.com/rumblefishdev/stellar-x402/blob/develop/apps/mcp-local/README.md#claude-desktop).
The connector reads `STELLAR_X402_SECRET_KEY`, not the script's
`STELLAR_SECRET_KEY`. If you have its `search_resources` but not
`call_paid_http`, it runs without a payer: the user adds
`STELLAR_X402_SECRET_KEY` and the two limits to its config and restarts Claude
Desktop.

## Pay with a script

When the user chose the script, run the upstream x402 client from Node 22.12 or newer.
Install it once, in a directory of its own:

```bash
npm init -y >/dev/null && npm pkg set type=module
npm install @x402/fetch@2 @x402/stellar@2
```

```js
// pay.mjs: node pay.mjs <url> [JSON body, sent as a POST]
import {
  wrapFetchWithPaymentFromConfig,
  decodePaymentResponseHeader,
} from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';

const secret = process.env.STELLAR_SECRET_KEY;
if (!secret) throw new Error('STELLAR_SECRET_KEY is not set');
const [url, body] = process.argv.slice(2);
// The host decides the network: only the mainnet host is paid in real money.
const onMainnet = new URL(url).host === 'api.sorobanscan.com';
const network = onMainnet ? 'stellar:pubnet' : 'stellar:testnet';
// Mainnet has no default RPC: https://developers.stellar.org/docs/data/apis/rpc/providers
const rpcUrl = process.env.STELLAR_RPC_URL;
if (onMainnet && !rpcUrl) throw new Error('STELLAR_RPC_URL is not set');
const signer = createEd25519Signer(secret, network);
const scheme = onMainnet
  ? new ExactStellarScheme(signer, { url: rpcUrl })
  : new ExactStellarScheme(signer);
const pay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network, client: scheme }],
  spendControls: { maxAmountPerPayment: '$0.01' }, // a higher price is refused before signing
});
const res = await pay(
  url,
  body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body }
    : {}
);
const receipt = res.headers.get('payment-response');
console.error(
  `HTTP ${res.status}`,
  receipt
    ? decodePaymentResponseHeader(receipt)
    : '(no settlement in the answer)'
);
console.log(await res.text());
if (!res.ok) process.exitCode = 1;
```

The user puts `STELLAR_SECRET_KEY`, and for mainnet `STELLAR_RPC_URL` (a mainnet
Soroban RPC), in the project's `.env`, which
`--env-file-if-exists` reads without printing it (give it that file's path when
you run the script from its own directory). An `export` in another terminal does
not reach this session; it works only if they start you again from that shell.
The answer goes to stdout, the status and the settlement to stderr:

```bash
# Mainnet, real money
SCAN=https://api.sorobanscan.com/x402/v1
TX=f441e264374bf5829111a946c220ed6a6b016e9350f14f77c6afb5b87b5c30e3
USDC_SAC=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
CONTRACT=CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH # Soroswap's router

# Testnet: set these four instead
# SCAN=https://api-testnet.sorobanscan.com/x402/v1
# TX=d446c4ea964562261d350a65e62469876f561267a075baa0b6b2b171d047717b
# USDC_SAC=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
# CONTRACT=CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X

# A transaction: result, then the invocation tree
node --env-file-if-exists=.env pay.mjs "$SCAN/transactions/$TX" | jq '{successful, fee_charged, result: .heavy.result_code, calls: [.heavy.operation_tree[]? | {contractId, functionName, args}]}'

# The 5 newest events of USDC's contract
node --env-file-if-exists=.env pay.mjs "$SCAN/contracts/$USDC_SAC/events?limit=5" | jq '.data[] | {created_at, transaction_hash, topics: [.topics[].value], data: .data.value}'

# A contract's public functions
node --env-file-if-exists=.env pay.mjs "$SCAN/contracts/$CONTRACT/interface" | jq '[.interface_metadata.functions[] | {name, inputs: [.inputs[].type_name], outputs}]'
```

**Older events:** pass the page's `page.next_cursor` as `cursor`, URL-encoded
(`jq -r '.page.next_cursor | @uri'`); `null` means there are no older ones. Each
page is a paid request, so fetch further pages only as far as the task needs.

## Reading the answers

**Transaction.** The top level comes from the index: `hash`,
`ledger_sequence`, `created_at`, `successful`, `fee_charged` (stroops),
`source_account`, `inner_tx_hash` (set for a fee bump), `operation_count` and
`operations` (type, contract, asset per operation). `heavy` comes from the
ledger archive:

- `result_code`, e.g. `TxSuccess`, `TxFeeBumpInnerSuccess`, `TxFailed`.
- `memo_type` and `memo`, `signatures`, `fee_bump_source`.
- `operations[].details`: each operation decoded, with a contract call's
  `contractId`, `functionName` and `functionArgs`.
- `operation_tree`: the invocation tree, with `contractId`, `functionName`,
  `args`, `returnValue`, `successful` and nested `children`. `null` when the
  transaction carries no authorization entries: a classic transaction, or a
  contract call that needed no `require_auth`.
- `contract_events` and `diagnostic_events`, decoded (see the event fields).
- `envelope_xdr`, `result_xdr`, `result_meta_xdr`: the raw XDR, base64.

**Event.** `id`, `transaction_hash`, `ledger_sequence`, `created_at`,
`successful`, `event_type` (`contract`, `system` or `diagnostic`), `topics`
and `data`. Every decoded value is `{"type": …, "value": …}`, e.g.
`{"type": "sym", "value": "transfer"}`, `{"type": "address", "value": "G…"}`.
**Integers such as `i128` are decimal strings**, in the token's smallest unit:
parse them with a big-integer type. A page is `{"data": [...], "page":
{"next_cursor", "prev_cursor", "limit"}}`, newest first.

**Interface.** `contract_id`, `wasm_hash` and `interface_metadata`:
`functions[]` with `name`, `doc`, `inputs[]` (`name`, `type_name`) and
`outputs[]`, plus `wasm_byte_len`.

## Errors

Refusals are JSON `{"code": …, "message": …}` and are never settled.

| Status   | `code`                                     | What to do                                                                                                                                                                                                                      |
| -------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 402      | terms in the `PAYMENT-REQUIRED` header     | The price of the request. An x402 client pays it and retries. A `402` after the payment without a `PAYMENT-RESPONSE` means it was refused: read its `error`. With one (`success: false`) it may still settle, as after a `504`. |
| 400      | an invalid hash, contract, limit or cursor | Fix the argument. Not charged.                                                                                                                                                                                                  |
| 404      | `not_found` or `no_data`                   | Unknown on this network, or nothing to sell: a contract with no events, or one without a Wasm interface (a Stellar Asset Contract). Not charged.                                                                                |
| 503      | `heavy_unavailable`                        | The transaction's archive part could not be read. Not charged; retry later.                                                                                                                                                     |
| 500, 502 | —                                          | The service could not reach the facilitator. A `500` is not charged: retry with backoff. A `502` can come after the payment was sent and may still settle, as after a `504`.                                                    |
| 504      | —                                          | A timeout after the payment was sent: it may still settle. Check the payer's last transaction (on a block explorer) before paying again.                                                                                        |

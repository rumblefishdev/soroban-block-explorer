# A `token_uri` that names Pinata's gateway over `https://` skips the gateway pool (2026-12-01)

Found while draining the enrichment DLQs (task 0671). It is the gateway half of A2 for one more
URI shape.

Contract `-5731955624881490446` (metadata name "Stellar Course Certificate") returns a literal
`https://gateway.pinata.cloud/ipfs/bafkreigqfstgn3ketoys4nvsskft52vq5h6rb26e5g4vhf3u7xsvsfvoi4`
from `token_uri`, not `ipfs://<cid>`. `ipfs_candidate_urls` (`nft_token_uri/client.rs`) fans only
`ipfs://` out over `DEFAULT_IPFS_GATEWAYS` (Filebase, then Pinata). An `https://` URI goes to its
one host, so Filebase is never tried for it.

Measured from a laptop on 2026-12-01, the same CID:

| Gateway                | Status | Time  |
| ---------------------- | ------ | ----- |
| `gateway.pinata.cloud` | 200    | 6.9 s |
| `ipfs.filebase.io`     | 200    | 1.2 s |

`REQUEST_TIMEOUT` is 5 s, so every try from the worker or the backfill runner times out
(`metadata fetch (gateway.pinata.cloud): error sending request`). A timeout is transient, so after
three tries the message lands in the DLQ:

- production DLQ: tokens `11` (11-16), `25` (11-17), `39`, `46`, `50`, `52` (11-25), recorded in
  0671's `notes/R-dlq-contents-2026-11-19.md`;
- `nft-metadata` default drain on mainnet, 2026-12-01 12:01 UTC: tokens `8`, `25`, `50` ended
  transient on the same URL; no row written.

The DLQ was purged on 2026-12-01 and its alarm re-armed, so the next mint of this contract pages
again.

**Fix shape (not built):** treat `https://<a gateway in the pool>/ipfs/<rest>` like
`ipfs://<rest>` in `ipfs_candidate_urls`, so it is tried through the pool in order. Other hosts
stay direct. Two keys in the same drain (`533002642608733235-0`, `3583872915959831494-0`) failed
the same way on `https://gateway.pinata.cloud/ipfs/QmU1sBbHxx6wTHbeTvcwVHFDgNHrR5b3TzcGSoHto6mN1k/0`,
which also timed out at 20 s from the laptop, so a pool may not rescue every such URI.

# Purge and NFT drain, 2026-12-01

After the third read of production's DLQ (2026-11-30, in
[R-dlq-contents-2026-11-19](R-dlq-contents-2026-11-19.md)).

## Purge

- Both DLQs purged by the operator: production 21 messages at 11:33:59 UTC,
  testnet 44 at 11:34:02 UTC (CloudTrail `PurgeQueue`). Both read 0 right
  after.
- `testnet-enrichment-dlq-depth` back to OK at 11:36:17 UTC,
  `production-enrichment-dlq-depth` at 11:36:57 UTC, after 26 days in ALARM.
- Purge, not redrive, against `dlq.md`'s default for this queue: the causes
  are outside our code (issuer domains that time out, Pinata's gateway), so a
  redrive would cycle the messages back, as testnet's did on 11-19. Every
  message is recorded in the note above.

## `nft-metadata` drain on mainnet (12:01 UTC, operator)

`status` before it: 145 untried NFT keys; 103,438 untried asset keys of
486,671 candidates.

| Processed | Real | Sentinel | Transient | DB failed | Duration |
| --------: | ---: | -------: | --------: | --------: | -------: |
|       145 |   29 |       70 |        46 |         0 |   19.6 s |

The 46 transient:

- 41 from `smart-wallet-demo-be-pubnet-875d1fa06614.herokuapp.com`, 503;
- 3 from contract `-5731955624881490446`, tokens `8`, `25`, `50`, on
  `https://gateway.pinata.cloud/ipfs/bafkreigqfstgn3ketoys4nvsskft52vq5h6rb26e5g4vhf3u7xsvsfvoi4`;
- 2 (`533002642608733235-0`, `3583872915959831494-0`) on
  `https://gateway.pinata.cloud/ipfs/QmU1sBbHxx6wTHbeTvcwVHFDgNHrR5b3TzcGSoHto6mN1k/0`.

Tokens `11`, `39`, `46`, `52` of the DLQ's contract don't appear among the
warnings: either they got a real value (not logged) or they weren't untried.

## Why that contract keeps reaching the DLQ

Its `token_uri` is a literal `https://gateway.pinata.cloud/ipfs/<cid>` URL.
`ipfs_candidate_urls` (`nft_token_uri/client.rs`) fans only `ipfs://` out over
the gateway pool, so Filebase is never tried. Pinata answered the CID in 6.9 s
from a laptop, past `REQUEST_TIMEOUT` (5 s); Filebase in 1.2 s. Every try
times out, is transient, and after three tries lands in the DLQ: the NFT class
of 11-16, 11-17 and 11-25. Recorded for the fix in 0520's
`notes/R-https-gateway-uri-2026-12-01.md`.

## Not run

`sep1-assets`: the default drain would walk all 103,438 untried asset keys,
not this task's 11. Draining that historical gap is a decision of its own.

## Every class, attributed (AC 2, 2026-12-03)

All 83 messages the DLQs held between 11-05 and the purge, by class. Counts and keys are in
[R-dlq-contents-2026-11-19](R-dlq-contents-2026-11-19.md).

| Class                                                                                                                                  | Queue, sent                                                    | Messages | Cause                                                                                                                                                | Ends in                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------: | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `sep1_assets`, `stellar.toml` 5xx from `dev.radox.net` (3 issuers)                                                                     | testnet, 11-05                                                 |       39 | the issuers' host answers 5xx; outside our code                                                                                                      | evidenced one-off: came back from the 11-19 redrive; purged                                      |
| `nft_token_uri`, `ipfs.io` 429                                                                                                         | testnet, 11-05                                                 |        4 | the testnet worker predates 0520's gateway pool                                                                                                      | 0520, step 3 waits for testnet's deploy from `develop`                                           |
| `nft_token_uri`, `gateway.pinata.cloud` error sending request                                                                          | testnet 11-17 (3); production 11-16 to 11-25 (6, one contract) |        9 | Pinata past the 5 s timeout. Production: a literal `https://` Pinata URI skips the pool. Testnet: the old pool or the same URI shape, not told apart | 0520, `notes/R-https-gateway-uri-2026-12-01.md`                                                  |
| `sep1_assets`, `stellar.toml` timeout on scam-looking issuer domains (`wtg-qfs.com`, `wwg1wga-qfs.com`, `xrpflip.org`, `nyseflip.com`) | production, 11-19 to 11-29                                     |       15 | the host is down (DNS `SERVFAIL`) or was out; a timeout is transient, so no sentinel                                                                 | evidenced one-offs, purged; no row was written, so the runner's default drain fetches them again |
| not read                                                                                                                               | production, 11-05                                              |       16 | aged out before the 11-19 read. They came back from the redrive of 0520's 30 IPFS fetches on code before the gateway fix, so IPFS by inference       | 0520; production has run the fix since 11-12                                                     |

Since the purge neither DLQ has received a message and neither alarm has left OK (read
2026-12-03). The scam-domain timeouts arrived four times in ten days: if they page about weekly
from now on, `dlq.md` step 5 asks for a fix to that class, not a wider alarm.

The 2026-11-13 review said testnet "grew from 22 to 43 without a new notification". That was
not a latch: both numbers came from one redrive (14:31, 14:32), which paged once at 14:33. The
latch's real cost is the 10-15 episode in the task and the 19 silent arrivals in production.

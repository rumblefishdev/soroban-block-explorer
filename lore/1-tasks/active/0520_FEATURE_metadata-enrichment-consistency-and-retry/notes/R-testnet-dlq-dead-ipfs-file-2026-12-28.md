# One dead IPFS file refills testnet's DLQ (2026-12-24 to 2026-12-28)

- The queue was emptied on 2026-12-23. It filled again to 49 messages, and its
  alarm has been on since 2026-12-24 08:35 UTC.
- 138 of the 147 errors are one IPFS file that no gateway serves any more
  (its CID starts with `bafkreigi6zxi`).
- Emptying the queue does not help for long: new NFTs name the same file.
- While the alarm is on, it cannot report a new kind of error.

A2's recorded outcome ends it: the file gets a `failed` status in place of a
message in the queue.

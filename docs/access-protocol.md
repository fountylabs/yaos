# YAOS Access HTTP exchange v1

After local IndexedDB recovery, fetch `GET /api/capabilities`. Require `authMode: "access-plus-yaos"`, the local document schema, and `httpSync.protocolVersion: 1`. Use the smaller of the client and advertised upload and wait bounds. The authenticated `GET /api/auth/session` endpoint returns the verified Access subject, owner status and supported local sign-out action. It requires both credentials and returns no tokens.

Send `POST /vault/:vaultId/sync/exchange` with `Content-Type` and `Accept` set to `application/vnd.yaos.access-sync.v1`. Sync requests carry the opaque Access bearer in `Authorization` and the application credential in `X-YAOS-Token`. Treat server responses as private and non-cacheable.

## Frame

The first 20 bytes are five unsigned 32-bit big-endian integers. Each section follows in order. The sum of declared lengths must equal the body length.

| Byte offset | Value | Limit |
| --- | --- | --- |
| 0 | Magic `0x59414f31` (`YAO1`) | fixed |
| 4 | UTF-8 JSON metadata length | 16,384 bytes |
| 8 | Yjs v1 state-vector length | 2,097,152 bytes |
| 12 | Yjs v1 update length | 33,554,432 bytes |
| 16 | Yjs awareness length | 16,384 bytes |

The maximum frame occupies 35,684,372 bytes. Binary sections are omitted by encoding a zero length. IDs are 1–180 ASCII characters from `A–Z a–z 0–9 _ . : -`. Numbers are nonnegative safe integers. The SHA-256 is 64 lowercase hex digits over the update section.

Request JSON contains `protocolVersion`, `documentSchemaVersion`, `requestId`, `clientInstanceId`, `expectedRoomIdentity`, `cursor`, `waitMs` and optional `upload`. The upload object contains `batchId`, `payloadSha256` and `localRevisionThrough`. A request always includes a state vector. Include the update section exactly when uploading. Uploads require an established room identity and `waitMs: 0`. Reads may wait for up to 20,000 ms. Bootstrap uses a null cursor and zero wait. A device with no prior room identity sends null until it receives and records the identity from a delta.

Response JSON contains `protocolVersion`, `documentSchemaVersion`, `requestId`, `roomIdentity`, `serverEpoch`, `cursor`, `committedRevision`, `outcome` and optional `uploadAck`. A `delta` includes both vector and update bytes, even for an empty room. A `no_change` includes neither and is valid only for the established read revision. It may advance the cursor when presence changes. Either response may include awareness bytes. A successful upload delta includes `uploadAck` with the same upload fields, plus the response's `serverEpoch`, `committedRevision`, and `durable: true`.

### Empty-room bootstrap vector

Encode the following compact JSON with the vector byte `00` and zero-length update and awareness sections.

```json
{"protocolVersion":1,"documentSchemaVersion":3,"requestId":"r1","clientInstanceId":"c1","expectedRoomIdentity":null,"cursor":null,"waitMs":0}
```

The first 20 bytes are `59 41 4f 31 00 00 00 8d 00 00 00 01 00 00 00 00 00 00 00 00`. Appending a byte after the vector fails frame validation. A successful empty-room delta uses vector `00` and update `00 00`.

## Convergence and receipts

Bootstrap applies the server delta using the provider as the transaction origin. Then it submits a Yjs state-as-update encoding against the server vector, including delete information. A matching durable upload receipt completes bootstrap. Capture upload ID, bytes, digest and local revision once and reuse them when retrying after an ambiguous failure. Another device's commit does not confirm this batch. Edits newer than the receipt's watermark stay pending.

The server captures the response update, vector and target revision from the same applied state, and waits for persistence through that revision before returning them. A poll waits outside the mutation and persistence sections. A successful commit can wake reads. Presence uses ephemeral awareness updates and lease expiry. Presence alone does not advance the committed document revision.

Adopt cursors monotonically within an epoch. Fence stale requests and bootstrap on an unexpected epoch. Stop when the persistent room identity changes or local identity storage is unavailable. Keep the local document and pending changes intact in both cases.

Errors have JSON bodies with an `error` field. Access challenges, YAOS token rejection, version mismatch, resync, changed room identity, unresolved dependencies, persistence errors and invalid or oversized frames must never be interpreted as an empty document or a durable receipt. The frame implementation is the shared [codec](../server/src/shared/accessExchange.ts).

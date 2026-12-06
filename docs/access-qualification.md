# YAOS Access qualification

## Release status

The packaged Obsidian client passed local qualification on Windows and Android. Both devices used a local OAuth fixture and the production Worker under Wrangler. An in-place upgrade from a populated 0.3.0 Worker also passed under local Wrangler. Hosted Cloudflare Managed OAuth, edge policy and CORS, production cutover and the deployed latency and billing soak are pending. Record those live outcomes in the matrix before publication.

## Local evidence

The reviewed base was `154e87dd3252de759525957863cbbdbcb5352e02`. The integrated test run passed 102 regression suites and the loopback Worker integration suite, including blob and snapshot round trips in legacy test mode. The mock OAuth suite covered callback binding, expiry, rotation, denial, redirects and generation fencing. The focused Worker suites covered Access assertion and separate credential checks, persistence failures, deletion-only replay, restart, presence expiry and long-poll races. A separate local Workers-runtime smoke test exercised the private Durable Object binding and SQLite receipt/reload with a fixture JWKS.

The plugin and Worker typechecks, production build and guards, both Wrangler dry runs, and server package update/revert smoke passed. The Worker dry runs used Wrangler 4.69.0. Hosted Access responses, effective token and grant lifetimes, and the production storage migration still require live evidence.

Run `npm run test:integration:access` from the repository root after installing the root and server dependencies. The suite runs the Access-mode Worker under Wrangler 4.69.0 with two production HTTP provider instances, isolated local SQLite and R2, and a fixture Access issuer. It checks the separate credentials and Worker CORS, commits an edit and a deletion with an unchanged Yjs state vector, and verifies that the room identity and state survive a new Worker epoch. It also checks simulated mobile suspend and resume, an authenticated attachment round trip, and snapshot creation and download. The fixture supplies the public key used by the Worker's normal assertion verification.

### Packaged client on Windows and Android

The installable YAOS Access 2.2.0 package at `b51c86ee6370568f2a0926a2f534183626e7404f` was tested in official Obsidian 1.15.1. A local HTTPS fixture emulated the Access edge and OAuth issuer, verified PKCE, issued signed fixture assertions, and forwarded authenticated requests to the real Access-mode Worker. Both clients used the same isolated vault, and the test matched edit receipts to persisted Yjs state in Wrangler's Durable Object SQLite.

| Client | Local device evidence |
| --- | --- |
| Android 14 (API 34, x86_64 emulator), Obsidian 1.15.1 build 404, System WebView 113 | The saved profile exposed sign-in on cold launch. Chrome returned through the exact Obsidian callback, and a later cold reopen refreshed the saved grant. The final build showed Connected, then Offline with networking cut, then Connected on resume. An edit after resume received a durable receipt at revision 40. |
| Windows 11 Enterprise Evaluation 26H2 (build 26300.9457, x64 KVM guest), Obsidian 1.15.1 | Edge returned through the exact Obsidian callback and the client showed Connected. Windows read the Android edit and committed its own edit at revision 47, which appeared in the Android editor and vault file. After a cold reopen, the Windows client showed the edit and refreshed the saved grant without another browser approval. |

The Android OAuth and cold-reopen checks were first verified at `045435a0`. The final build changed the settings status display and reran Android suspend, resume and durable sync. Device-specific Cloudflare policy behavior, token renewal with the hosted provider, Wi-Fi/cellular switching, and snapshot restoration remain in the live procedure.

### Security remediation follow-up

The follow-up used the same populated synthetic Wrangler vault and saved local grants in Obsidian 1.15.1 on Windows and Android. An earlier pass checked that incoming excluded notes stayed off Android's disk and that alternate setup links left both configured profiles intact.

On the repackaged client, a controlled Windows edit matched the editor that remained open on Android and the persisted Worker state at revision 85. Android then downloaded a Windows-created snapshot. It restored and backed up the allowed note, and skipped the excluded selection. Windows and the Worker retained the excluded note's newer text at revision 90.

After the local Worker restarted with the same store, a post-resume Android edit appeared in the Windows editor and persisted at revision 106. A newly created snapshot listed five notes. The Worker regression suite separately covers reconnect when the previous long poll is still running.

The tested package SHA-256 was `159cd7036e615fd36f96a8d7aa960e17b1a7eb67e65e4937b077379584d56758`. This follow-up used saved grants and covered one writer in a note open on both devices. Attachment restore, fresh sign-in, and simultaneous editing remain in the live procedure.

The Windows and Android retest at `a0a64ffd` verified that editing a preserved conflict copy in a reused tab stayed local. It also verified byte-identical transfer and deletion of a PNG and an uppercase `.MD` attachment. The disposable HTTPS fixture needed `PUT` in its preflight response for those transfers.

### Existing deployment rehearsal

A local checkout of the 0.3.0 deployment was seeded through its original claim, WebSocket and R2 routes. The verified 0.4.0 archive was applied to the checkout. The Wrangler dry run retained the original Worker name, Durable Object class bindings, migration tag and R2 bucket name. When the upgraded Worker opened the same local persistence directory, both Access HTTP clients used the original YAOS token. A legacy note kept its file ID, and the existing attachment and snapshot matched their pre-upgrade checksums. An edit made offline before the upgrade received a durable receipt and reached the other client. The edit and room identity survived a Worker restart.

The rehearsal used synthetic vault data, two HTTP provider instances and a fixture Access issuer. The Windows and Android plugin runs covered the Access transport separately. Repeat settings import, the hostname change and rollback in Obsidian against hosted staging before the production cutover.

## Live procedure

1. Use the isolated deployment in the [operations guide](access-operations.md). Record the source SHA, Worker version, app AUD hash, Windows and Android versions, Obsidian versions and plugin build. Use a dedicated test vault, an allowed owner account, an allowed non-owner account and a denied test identity. Keep vault contents and authentication values out of the report.
2. From outside the Access policy, verify requests to the canonical hostname are denied and that the Worker records no application invocations for them. Check each previously supported hostname and current preview/version URL. Confirm the R2 bucket has no public path. On the canonical hostname, verify the read-only challenge and pinned discovery documents, exact callback and effective duration. Repeat from Obsidian on both devices to confirm CORS, headers, browser return and SecretStorage across restart.
3. On each device, try cancellation and closing the browser midway, then sign in again. Leave the device enrolled past one token lifetime. Confirm that operations at expiry share a refresh and at most one replay each. Repeat with an interrupted network connection and a revoked grant. Capture the actual provider behavior when rotation succeeds, a refresh response is lost, and an Access policy changes. Confirm logout removes this device's credentials and stops sync. Record the time a pre-existing grant remains valid and whether admin revocation changed it.
4. Connect Windows and Android to the same test vault. Edit and delete notes on Windows and wait for a correlated durable receipt. Take Windows offline, use an approved staging restart or eviction procedure, and confirm a new instance epoch. On Android, verify the persisted edit and deletion, then write and confirm a new batch. Bring Windows online and compare the final vault contents. Repeat the workflow with the roles reversed.
5. On each device, edit offline, fully close Obsidian, relaunch offline, unblock the network and verify convergence. Repeat during sleep/resume, Wi-Fi/mobile switching, foreground/background cycling and while an upload is in flight. Verify at most one actual pull and one actual push per device/vault and no growth across repeated cycles. Let a phone disappear during an active collaboration session and time presence expiry on the peer.
6. On both devices, upload, download and compare an attachment by hash. Create, list, download and restore a snapshot. Run separately with valid Access and an incorrect YAOS token to distinguish the two admissions. In a controlled staging browser, verify owner pages accept legitimate same-origin actions and reject cross-site form mutations.
7. Import a copy of an existing vault with unconfirmed local work. Run the largest upstream fixtures and a representative vault. Record the largest vector and update and verify end-to-end file counts, checksums, deletion behavior and conflicts. Exercise the documented rollback using the staging copy and verify Access remains active throughout.

## Latency and cost

Run one idle and one active measurement with a single vault, then repeat with three independent active vaults. Use at least a 60-minute interval per run. Use two devices for active editing and record the network and device versions. Perform at least 100 small foreground edits and deletions across each device pair. Record p50 and p95 edit-to-peer visibility and edit-to-durable-receipt latency. The initial healthy-network target for edit-to-peer visibility is p95 ≤ 2 s. Verify the unchanged foreground hold stays within 20 s and a hidden desktop sends immediate reads on at most a 60 s cadence. Record how quickly a resumed device starts reconciliation.

For each run capture Worker requests, DO requests, active duration, billed GB-s, memory, transferred bytes, storage reads/writes, peak concurrent requests and idle waiters after stop. Check cleanup after unload, sign-out, reconnect and mobile backgrounding. Export aggregate Cloudflare metrics without sensitive traces and calculate cost using the account's current plan and allowances. Actual usage and latency are pending.

| Derived baseline | Value |
| --- | ---: |
| One device at one unchanged read per 20 s | 180 reads/hour |
| Same device active 8 h/day for 30 days | 43,200 reads |
| Same device active 24 h/day for 30 days | 129,600 reads |
| One 0.128 GB DO active 8 h/day for 30 days | 110,592 GB-s |
| One 0.128 GB DO active continuously for 30 days | 331,776 GB-s |
| Three such DOs active continuously for 30 days | 995,328 GB-s |

Devices on the same vault share that object's active duration. These estimates exclude edits, other routes and retries. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Acceptance evidence

| ID | Required verification |
| --- | --- |
| A01 | Live edge denial and absence of Worker application invocations. |
| A02 | Live canonical/alternate hostname, version/preview URL and R2 exposure checks. |
| A03 | Local Worker admission fixtures and zero downstream accesses when assertion validation fails. |
| A04 | Local Worker separate-token admission and staging incorrect-YAOS check. |
| A05 | Live Windows and Android browser login and exact callback. |
| A06 | Local callback tests and live cancelled/login replay behavior. |
| A07 | Local concurrent refresh tests and live expiry. |
| A08 | Local refresh failure tests and live rotation and lost response observations. |
| A09 | Local generation fencing and live sign-out/revocation. |
| A10 | Local scoped HTTP redirect test. |
| A11 | Local Worker request through the real classifier, including invalid shapes. |
| A12 | Local deletion-only replay and local persistence/restart evidence, then live device/DO restart. |
| A13 | Local persistence failure injection with no successful receipt. |
| A14 | Local unrelated commit and pending-candidate tests. |
| A15 | Local Access provider test with an edit during the previous batch. |
| A16 | Local captured persistence response and overlapping revision checks. |
| A17 | Local immutable retry after dropping the committed response. |
| A18 | Local duplicate replay and unresolved dependency checks. |
| A19 | Local independent push/read slots and server wake on commit, then staging latency. |
| A20 | Local waiter-registration race and next exchange convergence. |
| A21 | Live offline edit and app restart on both devices. |
| A22 | Local epoch/restart and delayed response checks, then live restart. |
| A23 | Local room identity and unreadable storage checks. |
| A24 | Local lifecycle fencing and live device sleep/network tests. |
| A25 | Local lease expiry and live disappearing mobile device. |
| A26 | Local Worker route regression and live upload/download/snapshot restoration. |
| A27 | Largest upstream fixtures and live representative vault measurements. |
| A28 | Local schema and transport version gates. |
| A29 | Local import and live one-writer migration with pending data. |
| A30 | Local fork update manifest contract and fork release check when published. |
| A31 | Live latency and billing soak. |
| A32 | Live staged rollback with Access enabled and unchanged storage identities. |
| A33 | Local mutation filter tests and live owner/browser controls. |

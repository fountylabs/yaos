# ADR: Use Cloudflare Access Managed OAuth and HTTP for YAOS sync

The first release requires qualification on Windows and Android. Cloudflare Access applies to the entire designated sync hostname. The plugin uses system-browser login as a public OAuth client, with PKCE S256, a pinned HTTPS resource, and the exact callback `obsidian://yaos-access-callback`. The edge receives the opaque access token. The Worker verifies the signed Access assertion and retains the deployment's YAOS token check. Separate Access policies and deployments provide separate access boundaries.

Both platforms use authenticated HTTP. This avoids a dependence on platform-specific WebSocket headers, cookie sharing between the system browser and Obsidian, WARP, and a separate helper. The exchange reuses the existing Y.Doc, IndexedDB, file mirror, and Durable Object persistence. A batch receipt identifies the immutable request and the committed revision. Server epochs are instance-local and the stored room identity persists across restarts. The [protocol](access-protocol.md) defines the exchange and recovery semantics.

Pushes and bounded pull waits use independent request slots. The cost of a foreground long poll includes active Durable Object duration. Portability and the persistence guarantees take priority for the first release. The [qualification runbook](access-qualification.md) sets out what to measure before rollout.

The fork is installed as `yaos-access` and uses a separate release channel. It reuses the existing deployment's storage identities during a deliberate cutover. Rollback keeps the Access boundary in place.

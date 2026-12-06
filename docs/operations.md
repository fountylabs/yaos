# Operations

## Deploy

Follow the [Access operations guide](access-operations.md) to configure the protected hostname, approved vault IDs, and owner-only claim. Unclaimed deployments can also use a preconfigured `SYNC_TOKEN` instead of claiming in the browser.

### Optional R2

To enable attachments and snapshots, create an R2 bucket and bind it as `YAOS_BUCKET`. If the dashboard cannot add the binding, add this to the generated deployment repository's `wrangler.toml` and push:

```toml
[[r2_buckets]]
binding = "YAOS_BUCKET"
bucket_name = "your-bucket-name"
```

Capabilities refresh dynamically after deployment.

## Update an existing deployment

The Deploy button creates a detached repository. Upstream pushes do not update it automatically.

Git is the update boundary because the generated deployment is detached from upstream and already owns the Worker configuration. Re-running initial deployment can create a new project path; server self-mutation would require Cloudflare credentials. Applying a release artifact as an ordinary repository commit keeps deployment and rollback visible without either risk.

1. Download the server ZIP for the reviewed release. Verify its attestation with `gh attestation verify ./yaos-server.zip --repo fountylabs/yaos --signer-workflow fountylabs/yaos/.github/workflows/release.yml`, then record its SHA-256. For an unreleased build, obtain the checksum from a trusted builder independently of the archive transfer.
2. From a clean branch in the deployment checkout, use Node.js and Python 3 to run the updater script from the reviewed source revision. Set `YAOS_RELEASE_FILE` to the archive's absolute path and `YAOS_RELEASE_SHA256` to the verified digest. Use the script from the reviewed YAOS Access source even if the deployment checkout still contains an older updater.
3. Review the generated diff and apply the configuration in the [migration guide](access-operations.md#migrate-an-existing-vault). Run a Wrangler dry run and submit the deployment change for review. Merging to a branch monitored by Workers Builds can trigger a live deploy.
4. Follow the [Access rollback procedure](access-operations.md#roll-back) if the rollout needs to be reversed.

## Local development

```sh
npm install
cd server && npm install && cd ..
npm run build
npm run test:ci
```

Run the Worker directly when needed:

```sh
npm run test:integration:worker
npm run test:integration:access
```

The harnesses configure loopback Wrangler with isolated storage, fixture credentials, and known room IDs.

## Manual deployment

```sh
cd server
npm install
npm run deploy
```

## Authentication migration

Access mode uses authenticated HTTP. In explicit legacy mode, provision a shared credential and set `YAOS_TICKET_SIGNING_KEY` as a separate Worker secret with 64 hexadecimal characters generated from 32 random bytes. WebSocket clients use short-lived tickets or an Authorization header. Set `YAOS_DISABLE_LEGACY_WS_TOKEN` to require tickets. A bearer sent through `?token=` is rejected in either mode. Anonymous claim is disabled in legacy mode.

## Schema updates

Client and server support one exact schema version. A schema bump requires coordinated updates to:

Exact admission is deliberate: a writer using an incompatible CRDT shape can corrupt shared state. A compatibility range is valid only when an upgrade defines backward-compatible read/write semantics and migration ownership; it is not the default.

- `src/sync/schema.ts`;
- `server/src/version.ts`;
- `scripts/guard-schema-version.mjs`.

Run:

```sh
npm run guard:schema-version
npm run test:regressions
```

Do not deploy a mixed writer fleet. Admission rejects absent or mismatched schema declarations with `update_required`.

## Release gates

```sh
npm run build
npm run typecheck:tests
npm run typecheck:qa
npm run test:ci
npm run lint
npm run guard:production-bundles
npm run guard:no-tracked-generated-artifacts
npm run guard:no-any
```

`test:ci` runs regression suites and the local Wrangler integration driver. The driver covers schema admission, provider connection, two sync passes, snapshots, server hardening, ticket reconnect, and socket admission protocol.

Real-device and external-deployment evidence is separate; see [QA](qa.md) and [BACKLOG](BACKLOG.md).

## Troubleshooting

- **Unauthorized/Auth rejected:** verify server URL and token; reconnect. Persistent idle rejection is tracked as `ISSUE-68`.
- **R2 not configured:** add `YAOS_BUCKET`; Markdown remains available without it.
- **Cloudflare build/dashboard instability:** retry once, then commit the binding/configuration through the generated repository. Record the failed deployment commit SHA in any issue.
- **Files not syncing:** check exclusions, file-size limits, status, and diagnostics.
- **Server receipt waiting:** reconnect and allow local cache loading to finish. A receipt is latest-state confirmation, not other-device delivery.

## Current limits

- One vault-wide Yjs document per room.
- Empty folders are not synchronized.
- Attachment upload cap: 10 MB by default.
- Text persistence is bounded by SQLite row/statement limits and the checkpoint/journal policy.
- Server memory is bounded by the 128 MB isolate and CRDT struct growth.
- Native Windows, Docker, headless CLI, multi-vault control plane, sharding, and `.obsidian` sync are not `main` behavior.

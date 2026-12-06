# YAOS Access

This fork of [YAOS](https://github.com/kavinsood/yaos) syncs Obsidian vaults through a Cloudflare Access-protected Worker. Each device signs in with its system browser. See the [deployment and migration guide](./docs/access-operations.md) and [current qualification status](./docs/access-qualification.md).

**A zero-terminal, real-time sync engine for Obsidian, powered by your own Cloudflare Worker.**

Your notes sync live across devices, with CRDT merge semantics instead of conflicted-copy workflows, delayed file sync, or database-heavy hosted services.

<img src="https://github.com/user-attachments/assets/ee937050-8a05-4d56-9c5f-3ae5003496fc" alt="YAOS syncing a note across desktop and mobile in real time" width="720" />

No terminal, no `.env` files, no database setup required.

[![License: 0-BSD](https://img.shields.io/badge/license-0--BSD-green)](LICENSE)

## How it compares

YAOS chooses live Markdown CRDT sync on infrastructure you deploy in your Cloudflare account. That gives fast cross-device editing, with explicit limits around durability receipts, attachments, empty folders, and non-Markdown plugin files.

| | Conflicts | Real-time | Deployment | No terminal | Free |
|---|:---:|:---:|:---:|:---:|:---:|
| **iCloud / Dropbox** | Conflicted copies | No | No | Yes | Yes |
| **Obsidian Sync** | Rare | Delayed | No | Yes | $96/yr |
| **Git / LiveSync** | Manual | Varies | Self-hosted / self-deployed | No | Yes |
| **Relay / Screengarden** | No | Yes | No | Yes | Freemium |
| **YAOS** | **CRDT merge** | **Yes** | **Self-deployed Cloudflare** | **Yes** | **$0** |

YAOS uses [Yjs CRDTs](https://yjs.dev) to keep one live vault state moving across devices instead of asking them to take polite turns uploading files and hoping nothing collides.

If you want the official, fully managed experience, pay for Obsidian Sync and support the team. If you want a fast, self-deployed, local-first alternative on your own Cloudflare account, welcome to YAOS!

## Get started

1. Configure the canonical HTTPS hostname in Cloudflare Access, then deploy the Worker as described in the [deployment guide](./docs/access-operations.md).
2. Install the fork's plugin into `.obsidian/plugins/yaos-access/` and enable **YAOS Access** in Community plugins.
3. For an existing vault, disable original YAOS and run **Import original YAOS settings**. For a new vault, use the owner setup page or enter the approved sync hostname, vault ID and YAOS token in Settings.
4. Sign in to Cloudflare Access in each device's Obsidian settings. Check the sync status and wait for a durable receipt before switching devices.

### Sync a separate vault on the same server

In an already connected vault, open **YAOS settings → Sync status → Set up a separate vault**. This generates a fresh vault ID and displays a QR code and setup links without changing the current vault.

Create or open the new local vault in Obsidian, install YAOS there, and use the generated setup link with that vault active. Save the link to connect additional devices to that same vault; opening **Set up a separate vault** again generates another independent vault ID. Use **Pair another device** instead when you want to sync the current vault on another device.

Treat setup links and QR codes like passwords. Vaults have separate sync data and share the server token. Use a separate deployment and Access policy when you need a separate authorization boundary.

## Attachments and snapshots

Text sync works out of the box. To sync images, PDFs, and other attachments, add a Cloudflare R2 bucket — it takes about a minute.

<a href="https://youtu.be/Z7xCMEYfdFM">
  <img src="https://img.youtube.com/vi/Z7xCMEYfdFM/maxresdefault.jpg" width="480" alt="Watch the R2 setup video" />
</a>

R2 also enables daily automatic snapshots and on-demand point-in-time backups. You can browse snapshots, diff against current state, and selectively restore individual files. If you skip R2, text sync still works — you just won't have attachment sync or snapshots.

## Works with AI agents

Because Obsidian vaults are just local Markdown files, YAOS plays unusually well with scripts, CLI tools, and AI agents that edit files directly on disk. The CRDT state stays aligned with the filesystem, so changes from any source — git, shell scripts, agents writing to disk — propagate cleanly across devices instead of falling back to conflicted-copy workflows.

If you're building agentic workflows on top of Obsidian vaults, YAOS gives you the sync infrastructure so you don't have to wire up your own.

## Troubleshooting

**Sign-in required** means Obsidian needs an Access grant. **YAOS token rejected** means the Worker rejected the application credential. Check the settings for the current vault.

**"R2 not configured"**: The server doesn't have a `YAOS_BUCKET` binding yet. See the [R2 setup video](https://youtu.be/Z7xCMEYfdFM).

**Cloudflare deploy/dashboard issues**: If build queue or dashboard behavior is flaky, see [operations](./docs/operations.md#troubleshooting), including the `wrangler.toml` R2-binding fallback.

**Sync stops on mobile**: Use "Reconnect to sync server" command. Check you have network connectivity.

**Files not syncing**: Check exclude patterns. Files over max size are skipped. Use debug logging to see what's happening, and then raise an issue on GitHub.

**Diagnostics**: Use **Show sync debug info** for local inspection. Safe diagnostics exports redact server URL, vault ID, device name, and vault paths.

## License

[0-BSD](LICENSE)

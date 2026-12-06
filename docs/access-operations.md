# Deploy and operate YAOS Access

## Set up an isolated staging deployment

1. Pick a proxied HTTPS hostname on a Cloudflare zone you control. In Zero Trust, create a **self-hosted** Access application for the whole hostname. Leave the path blank. Allow only the intended identity-provider users or groups and require MFA if that is part of your access policy. Keep Bypass and Service Auth policies off this application. The YAOS shared token is an additional application check for members of this deployment.
2. Enable **Managed OAuth** and dynamic client registration. Allow public clients with authorization code, PKCE S256 and refresh. Register exactly `obsidian://yaos-access-callback`. Disable permissive localhost/loopback callbacks. Request a 15-minute access token and a `720h` OAuth grant. Review the saved application configuration, including the grant duration, after applying [the Access settings template](../server/access-app.example.json). The IdP and Access policy may shorten effective access.
3. Use a separate Worker name, R2 bucket and vault for staging. Copy [the Wrangler staging example](../server/wrangler.staging.example.toml) to `server/wrangler.staging.toml`. Set the actual hostname in both `routes` and `YAOS_PUBLIC_ORIGIN`, the HTTPS Access team origin, the application AUD, the bucket name and the comma-separated owner email list. The owner list covers claim and server settings, including setup links. Keep both `workers_dev` and `preview_urls` disabled and remove old routes and custom domains. Keep the bucket private with public development URLs and bucket domains disabled. Check that existing production routes and storage are unaffected by staging.
4. From the repository's `server/` directory, or the extracted server release directory, run `npm ci` and `npm run typecheck`. Run `npx --no-install wrangler deploy --config wrangler.staging.toml --dry-run` to check the build and bindings. After the Access application and private bucket are in place, deploy using the same Wrangler command without `--dry-run` on the approved staging account.
5. Check the Access challenge and resource metadata before starting Obsidian. The advertised resource must match the canonical HTTPS origin. Confirm the team issuer and discovered authorization, token and registration endpoints against the team domain. Record the provider's effective token lifetime from `expires_in` and its configured grant duration without saving credential values. See [the qualification runbook](access-qualification.md) for the device and durability checks.
6. In an owner browser session, open the canonical hostname and claim the staging server. Existing production deployments can keep their original claim and token. Test a non-owner member separately. Use the generated setup link in the intended staging vault, then sign in from Obsidian.

Run **Check Cloudflare Access and sync health** from the Obsidian command palette to verify admission, protocol compatibility, the room's current persistence health and transport state. Confirm a durable receipt separately after an edit.

Set `YAOS_VAULT_IDS` to a comma-separated list of up to 16 approved room IDs. A fresh server's owner setup page uses the first ID. For a migration, enter the exact existing vault ID before deploying so the Worker can open the same room. Setup links are accepted by unconfigured plugin profiles. Use YAOS Access settings to edit an existing connection.

### CORS

Capture the actual `Origin` values sent by the supported Windows and Android Obsidian builds. Allow those exact origins in the Access application's CORS configuration and mirror them in `YAOS_CORS_ORIGINS`. Configure Access to answer its own preflight at the edge. Allow the routes' methods and the request headers needed by Obsidian, including `Authorization`, `X-YAOS-Token`, `Content-Type` and `Accept`. Confirm the edge and Worker expose `WWW-Authenticate` where the request is cross-origin. Verify the same rules at the discovered OAuth endpoints. Leave credentialed CORS and preflight bypass disabled. Owner browser forms use the canonical origin and the Worker-provided form token.

## Migrate an existing vault

1. Schedule a write pause. Record the current Worker version, name, DO namespace IDs, room keys, R2 bucket and prefixes, routes, and Access policy. Back up the vault files and Obsidian plugin data while Obsidian is closed. Make a server-side document and attachment backup with a tested restore path. Keep the original YAOS token and deployed claim.
2. Stage using a copy of the vault and isolated cloud storage. Qualify the copy before changing the existing deployment. On the actual deployment, put the canonical hostname behind Access before serving via the new Worker. Preserve the Worker and DO names, migrations, room keys, R2 bucket and prefixes. Require the server to advertise Access HTTP sync before enabling clients.
3. Disable original YAOS in the vault. Extract the plugin archive's `main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/yaos-access/`. Enable **YAOS Access**. In a vault using a custom Obsidian config directory, use that directory in place of `.obsidian`.
4. Run **Import original YAOS settings** with the original plugin disabled. Reload the plugin, then review the HTTPS hostname, vault ID and token in Settings. The import upgrades an HTTP origin to HTTPS. If the deployment moved to a different hostname, enter the canonical HTTPS origin and re-enter the original YAOS token. Set the trusted Access issuer and sign in separately on each device. Keep the original plugin data and local Yjs database during the rollout. A setup QR code may contain the original YAOS token and must be handled as a credential.
5. Test a small local edit and a deletion. Confirm the exact batch received a durable receipt and another device sees both changes. Then resume normal editing and add devices one at a time.

Check room size and R2 usage during the rehearsal. Sync caps encoded room state at 24 MiB and counts at most 20,000 note and attachment index entries. Per vault, uploads allow up to 4,000 blob objects and 2 GiB, and snapshot creation allows up to 512 snapshot objects and 2 GiB. Snapshot creation also has a one-minute cooldown. These write limits count existing data. Existing attachments and snapshots remain readable at quota.

## Roll back

1. Pause sync across devices. Save current vault files, plugin settings, local recovery data and affected server backups before changing versions.
2. Keep the entire hostname behind Access. Keep alternate routes disabled and R2 private. Restore a previously qualified Access-compatible Worker and client pair using the recorded storage identities. If there is no such pair, suspend sync and continue local editing until a safe pair is available.
3. A Worker version rollback leaves Durable Object and R2 data in place. Restore a data backup only after verifying the impact on edits made since that backup. Preserve the current data for reconciliation.
4. Verify the protected hostname and application admission. Resume one device first and verify re-entry, durable receipts and attachments before enabling the rest.

## References

- [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/managed-oauth/)
- [Cloudflare Access CORS](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/cors/)
- [Access application API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/)
- [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)

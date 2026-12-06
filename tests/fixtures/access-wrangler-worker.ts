import worker from "../../server/src/index";
import type { Env } from "../../server/src/routes/types";

export { ServerConfig, VaultSyncServer } from "../../server/src/index";

const runtimeFetch = globalThis.fetch.bind(globalThis);
const fixtureIssuer = "https://yaos-local-fixture.cloudflareaccess.com";

// This entrypoint is run only by the loopback Wrangler test. Simulate TLS
// termination and the public key lookup while retaining the actual Worker,
// assertion verification, Durable Objects, SQLite and R2 bindings.
export default {
	fetch(request: Request, env: Env & { YAOS_TEST_JWKS: string }): Promise<Response> {
		globalThis.fetch = (input, init) => {
			if (String(input) === fixtureIssuer + "/cdn-cgi/access/certs") {
				return Promise.resolve(new Response(env.YAOS_TEST_JWKS, {
					headers: { "Content-Type": "application/json" },
				}));
			}
			return runtimeFetch(input, init);
		};
		const url = new URL(request.url);
		url.protocol = "https:";
		return worker.fetch(new Request(url, request), env);
	},
};

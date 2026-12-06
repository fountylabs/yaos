import assert from "node:assert/strict";
import { SetupLinkController } from "../../src/runtime/setupLinkController";
import { DEFAULT_SETTINGS } from "../../src/settings";

const link = { host: "https://sync.example.test", token: "fixture-token", vaultId: "fixture-vault" };
const settings = { ...DEFAULT_SETTINGS };
let writes = 0;
let approved = false;
let prompts = 0;
const controller = new SetupLinkController({
	getSettings: () => settings,
	confirmSetup: async (details) => {
		prompts++;
		assert.equal(writes, 0);
		assert.equal(details.host, link.host);
		assert.equal(details.vaultId, link.vaultId);
		assert.match(details.tokenFingerprint, /^[0-9a-f]{16}$/);
		return approved;
	},
	updateSettings: async (mutate) => { mutate(settings); writes++; },
});

await controller.handleSetupLink({ ...link, vaultId: "" });
await controller.handleSetupLink({ ...link, vaultId: "parent/child" });
await controller.handleSetupLink({ ...link, token: "t".repeat(1025) });
assert.equal(prompts, 0);
await controller.handleSetupLink(link);
assert.equal(writes, 0);
assert.equal(settings.host, DEFAULT_SETTINGS.host);
approved = true;
await controller.handleSetupLink(link);
assert.equal(writes, 1);
assert.equal(prompts, 2);
assert.deepEqual({ host: settings.host, token: settings.token, vaultId: settings.vaultId }, link);

await controller.handleSetupLink({ ...link, host: "https://other.example.test" });
assert.equal(writes, 1);
assert.equal(settings.host, link.host);

const concurrent = { ...DEFAULT_SETTINGS };
const racingController = new SetupLinkController({
	getSettings: () => concurrent,
	confirmSetup: async () => true,
	updateSettings: async (mutate) => {
		concurrent.tokenSecretId = "existing-secret-id";
		mutate(concurrent);
	},
});
await racingController.handleSetupLink(link);
assert.equal(concurrent.tokenSecretId, "existing-secret-id");
assert.equal(concurrent.host, DEFAULT_SETTINGS.host);
console.log("PASS setup links require a complete link and an unconfigured profile at save time");

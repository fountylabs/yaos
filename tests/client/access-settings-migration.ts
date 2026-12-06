import { importLegacyYaosSettings } from "../../src/migrations/accessSettings";
import { suite } from "../harness";

const s = suite("Access settings migration");

s.test("import preserves the original room and known local recovery state", () => {
	const diskIndex = { "offline.md": { hash: "fixture" } };
	const source = {
		host: "https://sync.example.com", token: "fixture-yaos-token", vaultId: "original_vault",
		_diskIndex: diskIndex, _blobQueue: { uploads: ["attachment.pdf"] },
		externalEditPolicy: "closed-only",
		updateRepoUrl: "https://example.com/upstream", qaDebugMode: true,
		accessToken: "do-not-import", refreshToken: "do-not-import",
	};
	const imported = importLegacyYaosSettings(source);
	s.check(imported.vaultId === source.vaultId && imported.token === source.token, "room and YAOS credential survive");
	s.check(imported._diskIndex === diskIndex && imported._blobQueue === source._blobQueue, "recovery fields survive");
	s.check(imported.externalEditPolicy === "closed-only", "vault preferences survive");
	s.check(!("accessToken" in imported) && !("refreshToken" in imported), "grants are excluded from import");
	s.check(!imported.updateRepoUrl && !imported.qaDebugMode, "upstream update settings and QA debug are disabled");
});

s.test("import rejects incompatible source profiles", () => {
	for (const host of ["", "http://sync.example.com", "https://sync.example.com/path", "https://user@sync.example.com"]) {
		let rejected = false;
		try { importLegacyYaosSettings({ host, token: "fixture-yaos-token", vaultId: "original_vault" }); }
		catch { rejected = true; }
		s.check(rejected, "invalid HTTPS scope is rejected");
	}
});

await s.done();

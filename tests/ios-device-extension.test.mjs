import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

test("Pi loads the extension and registers physical-device tools only on macOS", async () => {
	const path = fileURLToPath(new URL("../extensions/ios-device.ts", import.meta.url));
	const isolated = await mkdtemp(join(tmpdir(), "pi-device-loader-test-"));
	let loaded;
	try { loaded = await discoverAndLoadExtensions([path], isolated, isolated); }
	finally { await rm(isolated, { recursive: true, force: true }); }
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions.length, 1);
	const extension = loaded.extensions[0];
	assert.equal(extension.tools.has("ios_device"), process.platform === "darwin");
	if (process.platform === "darwin") {
		const handlers = extension.handlers.get("before_agent_start");
		assert.equal(handlers.length, 1);
		const result = await handlers[0]({ systemPrompt: "Keep the existing prompt." }, {});
		assert.ok(result.systemPrompt.startsWith("Keep the existing prompt."));
		assert.ok(result.systemPrompt.includes("explicit UDID"));
		assert.ok(result.systemPrompt.includes("ios_simulator"));
	}
});

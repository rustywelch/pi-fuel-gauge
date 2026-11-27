import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, access } from "node:fs/promises";
import { parseDevices, resolvePhysicalDevice, viewingURL, createDeviceClient } from "../lib/apple-devices.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
function rawDevice(overrides = {}) {
	return {
		identifier: ID,
		properties: {
			hardware: { udid: "TEST-IPAD", reality: "physical", deviceType: "iPad", platform: "iOS", marketingName: "Test iPad", serialNumber: "DO-NOT-RETURN" },
			state: { name: "My iPad" },
			software: { osVersionNumber: { stringValue: "27.2.1" } },
			connection: { state: "connected", pairingState: "paired", transportType: "wired" },
		},
		capabilities: [{ featureIdentifier: "com.apple.coredevice.feature.capturescreenshot" }],
		...overrides,
	};
}
const payload = (...devices) => ({ result: { devices } });
const parsed = () => parseDevices(payload(rawDevice()));

test("reads current CoreDevice properties and does not return serial numbers", () => {
	const [d] = parsed();
	assert.equal(d.udid, "TEST-IPAD");
	assert.equal(d.name, "My iPad");
	assert.equal(d.reality, "physical");
	assert.equal(d.state, "connected");
	assert.equal(d.osVersion, "27.2.1");
	assert.equal(d.canScreenshot, true);
	assert.ok(!JSON.stringify(d).includes("DO-NOT-RETURN"));
});

test("also reads the older CoreDevice schema", () => {
	const [d] = parseDevices(payload({ identifier: ID,
		hardwareProperties: { udid: "OLD", reality: "physical", deviceType: "iPhone", platform: "iOS" },
		deviceProperties: { name: "Old phone", osVersionNumber: "26.1" },
		connectionProperties: { tunnelState: "connected", pairingState: "paired" },
	}));
	assert.equal(d.name, "Old phone");
	assert.equal(d.state, "connected");
	assert.equal(d.osVersion, "26.1");
});

test("does not silently turn unknown devices into physical devices", () => {
	const raw = rawDevice(); delete raw.properties.hardware.reality;
	const devices = parseDevices(payload(raw));
	assert.equal(devices[0].reality, "unknown");
	assert.throws(() => resolvePhysicalDevice(devices, "TEST-IPAD"), /physical/i);
});

test("requires a target even when only one device is connected", () => {
	assert.throws(() => resolvePhysicalDevice(parsed()), /explicit|specify/i);
});

test("accepts a UDID, CoreDevice identifier, or an exact unique name", () => {
	for (const target of ["TEST-IPAD", ID, "my ipad"]) assert.equal(resolvePhysicalDevice(parsed(), target).identifier, ID);
	assert.throws(() => resolvePhysicalDevice(parsed(), "iPad"), /not found/i);
});

test("refuses ambiguous names instead of picking the first phone", () => {
	const b = rawDevice({ identifier: "22222222-2222-4222-8222-222222222222" }); b.properties.hardware.udid = "SECOND";
	assert.throws(() => resolvePhysicalDevice(parseDevices(payload(rawDevice(), b)), "My iPad"), /ambiguous/i);
});

test("refuses a simulator UDID and directs the model to the simulator tool", () => {
	const sim = rawDevice(); sim.properties.hardware.reality = "simulated";
	assert.throws(() => resolvePhysicalDevice(parseDevices(payload(sim)), "TEST-IPAD"), /ios_simulator/);
});

test("malformed command JSON fails rather than pretending no devices exist", () => {
	assert.throws(() => parseDevices({ error: "failed" }), /device list/i);
});

test("uses only the selected canonical identifier in the Device Hub URL", () => {
	assert.equal(viewingURL(parsed()[0]), `devices://device/open?id=${ID}`);
	assert.throws(() => viewingURL({ ...parsed()[0], identifier: "bad&id=other" }), /identifier/i);
});

function fakeClient({ device = rawDevice(), actionResult = {}, capture } = {}) {
	const calls = [];
	const client = createDeviceClient({ run: async (command, args) => {
		calls.push({ command, args });
		if (args.includes("list")) return JSON.stringify(payload(device));
		if (args.includes("screenshot")) { await capture(args[args.indexOf("--destination") + 1]); return ""; }
		return JSON.stringify({ result: actionResult });
	} });
	return { client, calls };
}

test("unpaired devices produce an actionable Trust message without starting pairing", async () => {
	const d = rawDevice(); d.properties.connection.pairingState = "unpaired";
	const { client, calls } = fakeClient({ device: d });
	await assert.rejects(client.perform({ action: "screenshot", device: "TEST-IPAD" }), /pair|trust/i);
	assert.equal(calls.length, 1);
});

test("URL arguments are passed literally and are absent from the result", async () => {
	const { client, calls } = fakeClient();
	const url = "https://example.test/?value=$(touch%20oops)&token=private-test-value";
	const result = await client.perform({ action: "open_url", device: "TEST-IPAD", url });
	assert.ok(calls.at(-1).args.includes(url));
	assert.ok(!JSON.stringify(result).includes("private-test-value"));
});

test("rejects executable URLs, control characters, missing bundle IDs and unsupported input actions", async () => {
	const { client } = fakeClient();
	for (const url of ["javascript:alert(1)", "file:///etc/passwd", "https://example.test/\nsecret"]) {
		await assert.rejects(client.perform({ action: "open_url", device: "TEST-IPAD", url }), /url|scheme/i);
	}
	await assert.rejects(client.perform({ action: "launch", device: "TEST-IPAD", bundle_id: "--console" }), /bundle/i);
	await assert.rejects(client.perform({ action: "tap", device: "TEST-IPAD" }), /supported|unknown/i);
});

test("redacts a URL echoed by a failing external command", async () => {
	const url = "https://example.test/?token=private-test-value";
	const client = createDeviceClient({ run: async (_cmd, args) => {
		if (args.includes("list")) return JSON.stringify(payload(rawDevice()));
		throw new Error(`Cannot open ${url}`);
	} });
	await assert.rejects(client.perform({ action: "open_url", device: "TEST-IPAD", url }), (error) => !error.message.includes("private-test-value"));
});

test("screenshots return PNG bytes and remove the private temporary file", async () => {
	const image = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000003", "hex");
	let file;
	const { client } = fakeClient({ capture: async (path) => { file = path; await writeFile(path, image); } });
	const result = await client.perform({ action: "screenshot", device: "TEST-IPAD" });
	assert.equal(result.image.toString("hex"), image.toString("hex"));
	assert.equal(result.width, 2); assert.equal(result.height, 3);
	await assert.rejects(access(file));
});

test("screenshot cleanup also runs when capture fails", async () => {
	let file;
	const { client } = fakeClient({ capture: async (path) => { file = path; await writeFile(path, "partial"); throw new Error("device locked"); } });
	await assert.rejects(client.perform({ action: "screenshot", device: "TEST-IPAD" }), /locked/);
	await assert.rejects(access(file));
});

test("clipboard writes use stdin, omit text from results, and never read the old clipboard", async () => {
	const text = "ordinary text, passed literally $(not-a-command)";
	let written;
	const client = createDeviceClient({ run: async (_cmd, args, options) => {
		if (args.includes("list")) return JSON.stringify(payload(rawDevice()));
		assert.ok(args.includes("copy")); assert.ok(!args.includes("paste"));
		assert.ok(!args.some((arg) => arg.includes(text)));
		written = options.input;
		return JSON.stringify({ result: {} });
	} });
	const result = await client.perform({ action: "clipboard_write", device: "TEST-IPAD", text });
	assert.equal(written, text);
	assert.ok(!JSON.stringify(result).includes(text));
});

test("clipboard writes reject missing and oversized text", async () => {
	const { client } = fakeClient();
	for (const text of [undefined, "x".repeat(64_001)]) {
		await assert.rejects(client.perform({ action: "clipboard_write", device: "TEST-IPAD", text }), /text/);
	}
});

test("show opens only the selected device and does not initiate trust", async () => {
	const d = rawDevice(); d.properties.connection.pairingState = "unpaired";
	const { client, calls } = fakeClient({ device: d });
	await client.perform({ action: "show", device: "TEST-IPAD" });
	assert.equal(calls.at(-1).command, "open");
	assert.deepEqual(calls.at(-1).args, ["-b", "com.apple.dt.Devices", `devices://device/open?id=${ID}`]);
});

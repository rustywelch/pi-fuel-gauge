import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ACTIONS = ["list", "status", "screenshot", "show", "apps", "launch", "open_url", "clipboard_write"];

/** Normalize both CoreDevice JSON schemas. Never infer physical from a device's name. */
export function parseDevices(payload) {
	if (!Array.isArray(payload?.result?.devices)) throw new Error("Invalid CoreDevice device list; run xcrun devicectl list devices.");
	return payload.result.devices.map((raw) => {
		const p = raw.properties ?? {};
		const h = p.hardware ?? raw.hardwareProperties ?? {};
		const s = p.state ?? raw.deviceProperties ?? {};
		const c = p.connection ?? raw.connectionProperties ?? {};
		const version = p.software?.osVersionNumber ?? raw.deviceProperties?.osVersionNumber;
		return {
			identifier: raw.identifier,
			udid: h.udid ?? raw.identifier,
			name: s.name ?? raw.deviceProperties?.name ?? "Unnamed device",
			reality: h.reality ?? "unknown",
			deviceType: h.deviceType ?? "unknown",
			model: h.marketingName ?? h.productType ?? "unknown",
			platform: h.platform ?? "unknown",
			osVersion: typeof version === "string" ? version : version?.stringValue ?? "unknown",
			state: c.state ?? c.tunnelState ?? "unknown",
			pairingState: c.pairingState ?? "unknown",
			transport: c.transportType ?? "unknown",
			canScreenshot: (raw.capabilities ?? []).some((x) => x.featureIdentifier === "com.apple.coredevice.feature.capturescreenshot"),
		};
	});
}

export function resolvePhysicalDevice(devices, target) {
	if (typeof target !== "string" || !target.trim()) throw new Error("Specify an explicit device UDID or exact name from ios_device list. No default device is selected.");
	const key = target.trim().toLowerCase();
	let matches = devices.filter((d) => [d.identifier, d.udid].some((v) => typeof v === "string" && v.toLowerCase() === key));
	if (!matches.length) matches = devices.filter((d) => d.name.toLowerCase() === key);
	if (!matches.length) throw new Error("Device not found. Run ios_device with action=list and use its exact UDID.");
	if (matches.length !== 1) throw new Error("Ambiguous device name. Use an explicit UDID from ios_device list.");
	const device = matches[0];
	if (device.reality === "simulated") throw new Error("This is a simulator. Use ios_simulator; ios_device only targets physical iPhones and iPads.");
	if (device.reality !== "physical" || !["iPhone", "iPad"].includes(device.deviceType)) throw new Error("The selected device is not a confirmed physical iPhone or iPad.");
	return device;
}

export function viewingURL(device) {
	if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device.identifier)) throw new Error("Invalid CoreDevice identifier for screen viewing.");
	return `devices://device/open?id=${device.identifier}`;
}

function runCommand(command, args, { signal, input } = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(command, args, { signal, timeout: 45_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) reject(new Error((stderr || "Device command failed. Check that Xcode is selected and the device is trusted and unlocked.").trim().slice(0, 2000)));
			else resolve(stdout);
		});
		// Clipboard text never enters argv, a temporary file, or the result.
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}

export function createDeviceClient({ run = runCommand } = {}) {
	const json = async (args, options) => JSON.parse(await run("xcrun", ["devicectl", ...args, "--json-output", "-", "--quiet"], options));
	return {
		async perform(params, signal) {
			if (!ACTIONS.includes(params.action)) throw new Error(`Unsupported action. Supported: ${ACTIONS.join(", ")}. For touch and keyboard, show the device, then use computer with app="Device Hub".`);
			try {
				const devices = parseDevices(await json(["list", "devices"], { signal }));
				if (params.action === "list") return { devices };
				const device = resolvePhysicalDevice(devices, params.device);
				if (params.action === "show") {
					await run("open", ["-b", "com.apple.dt.Devices", viewingURL(device)], { signal });
					return { device, message: "Opened this device in Device Hub. If asked to Pair or Trust, let the user approve on the device. For input use computer with app=Device Hub: inspect a fresh screenshot, click the field, enable Capture Keyboard if needed, act, then verify. Physical screens may have no app accessibility tree. Fast typing can drop characters; use clipboard_write followed by cmd+v. A window screenshot uses Mac window coordinates, not native device screenshot pixels." };
				}
				if (device.pairingState !== "paired") throw new Error("This device needs Pair/Trust with this Mac. Open Device Hub and let the user approve Trust on the unlocked device; do not attempt to bypass it.");
				if (device.state === "unavailable") throw new Error("Device unavailable. Reconnect USB or enable the existing Xcode network connection and unlock the device.");
				if (params.action === "screenshot") {
					const dir = await mkdtemp(join(tmpdir(), "pi-ios-device-"));
					try {
						const file = join(dir, "screen.png");
						await run("xcrun", ["devicectl", "device", "capture", "screenshot", "--device", device.identifier, "--destination", file, "--quiet"], { signal });
						const image = await readFile(file);
						if (image.length < 24 || image.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Device did not return a PNG screenshot.");
						return { device, image, width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
					} finally { await rm(dir, { recursive: true, force: true }); }
				}
				const args = ["device"];
				switch (params.action) {
					case "status": args.push("info", "lockState"); break;
					case "apps":
						args.push("info", "apps");
						if (params.search) args.push("--search", params.search);
						break;
					case "launch":
						if (!/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(params.bundle_id ?? "")) throw new Error("launch requires a valid installed app bundle_id (not a file path).");
						args.push("process", "launch", params.bundle_id);
						break;
					case "open_url": {
						if (typeof params.url !== "string" || /[\x00-\x20\x7f]/.test(params.url)) throw new Error("Invalid URL.");
						const url = new URL(params.url);
						if (!["http:", "https:", "rwllm:", "myllm:"].includes(url.protocol) || url.username || url.password) throw new Error("URL scheme not supported; use http, https, rwllm, or myllm without embedded credentials.");
						args.push("process", "openURL", params.url);
						break;
					}
					case "clipboard_write":
						if (typeof params.text !== "string" || params.text.length > 64_000) throw new Error("clipboard_write requires text of at most 64000 characters.");
						args.push("pasteboard", "copy");
						break;
				}
				args.push("--device", device.identifier);
				const result = await json(args, { signal, input: params.action === "clipboard_write" ? params.text : undefined });
				if (params.action === "apps") {
					const apps = result.result?.apps ?? [];
					return { device, apps: apps.map((a) => ({ name: a.name, bundleIdentifier: a.bundleIdentifier, version: a.version })) };
				}
				if (params.action === "status") return { device, lockState: result.result };
				return { device, message: `${params.action} completed on ${device.name}. Verify a new screenshot before claiming the app changed.` };
			} catch (error) {
				let message = error instanceof Error ? error.message : String(error);
				for (const value of [params.url, params.text]) if (typeof value === "string" && value) message = message.replaceAll(value, "[input redacted]");
				throw new Error(message);
			}
		},
	};
}

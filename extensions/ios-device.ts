import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ACTIONS, createDeviceClient } from "../lib/apple-devices.mjs";

export default function (pi: ExtensionAPI) {
	if (process.platform !== "darwin") return;
	const client = createDeviceClient();
	pi.registerTool({
		name: "ios_device",
		label: "iPhone / iPad",
		description: "Inspect and access physical iPhones/iPads connected to this Mac using Xcode CoreDevice. List first; every other action needs an explicit UDID or exact unique name. Never use ios_simulator for a physical device. screenshot returns a native screen image; show selects the physical device in Device Hub for the existing computer tool. Before desktop input check computer action=permissions; missing Accessibility requires the user to authorize the app hosting Pi in macOS settings. For input inspect computer screenshots with app=Device Hub; focus the field, enable Capture Keyboard, and use clipboard_write then cmd+v for reliable text. Native screenshot pixels do not equal desktop-window click coordinates. Pair/Trust and device unlock require the user. Do not read or enter passwords, tokens, or other secrets through these tools; use user-controlled credential entry. Clipboard_write replaces the DEVICE clipboard and does not read or restore it. Confirm destructive actions, messages, and purchases before interacting with their controls. Verify changes with a fresh screenshot.",
		parameters: Type.Object({
			action: Type.String({ description: `One of: ${ACTIONS.join(", ")}. status reports lock state; apps lists developer-installed apps; show opens the selected device screen.` }),
			device: Type.Optional(Type.String({ description: "Explicit physical UDID, CoreDevice identifier, or exact unique name from list. Required except for list." })),
			bundle_id: Type.Optional(Type.String({ description: "launch: installed app bundle identifier." })),
			url: Type.Optional(Type.String({ description: "open_url: http, https, rwllm, or myllm URL. Never put secrets in a tool call." })),
			search: Type.Optional(Type.String({ description: "apps: optional plain-text app-name filter." })),
			text: Type.Optional(Type.String({ description: "clipboard_write: ordinary non-secret text to copy to this DEVICE's clipboard. Then use cmd+v in the focused Device Hub field. Does not submit the text." })),
		}),
		async execute(_id, params, signal) {
			const result = await client.perform(params, signal);
			const { image, ...details } = result;
			if (image) return {
				content: [
					{ type: "image" as const, mimeType: "image/png", data: image.toString("base64") },
					{ type: "text" as const, text: `Physical ${result.device?.name} (${result.device?.udid}), ${result.width}×${result.height} native pixels. Use a computer screenshot of Device Hub for desktop input coordinates.` },
				], details,
			};
			const text = JSON.stringify(details, null, 2);
			return { content: [{ type: "text" as const, text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n[truncated; use apps search to narrow results]` : text }], details };
		},
	});
	pi.on("before_agent_start", async (event) => ({
		systemPrompt: event.systemPrompt + "\n\nFor a physical iPhone or iPad use ios_device, not ios_simulator. Start with ios_device list, pick an explicit UDID, then screenshot or show. Never infer a device from a duplicate name or from a booted simulator. Before desktop input check computer action=permissions; if Accessibility is missing, ask the user to authorize the app hosting Pi rather than retrying blind. To interact, show it and use computer app=Device Hub with fresh desktop screenshots, Capture Keyboard, and ios_device clipboard_write for ordinary text before cmd+v. Physical-device screenshots use different coordinates from the Mac window. Let the user handle Pair/Trust, unlock, and credential fields. A disconnected screen view must be re-opened; do not unpair the device to release its camera.\n",
	}));
}

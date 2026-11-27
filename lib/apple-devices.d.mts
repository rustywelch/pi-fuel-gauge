export const ACTIONS: readonly string[];
export interface AppleDevice {
	identifier: string; udid: string; name: string; reality: string;
	deviceType: string; model: string; platform: string; osVersion: string;
	state: string; pairingState: string; transport: string; canScreenshot: boolean;
}
export interface DeviceParams { action: string; device?: string; bundle_id?: string; url?: string; search?: string; text?: string; }
export interface DeviceResult {
	devices?: AppleDevice[]; device?: AppleDevice; image?: Buffer; width?: number; height?: number;
	message?: string; apps?: unknown[]; lockState?: unknown;
}
export function parseDevices(payload: unknown): AppleDevice[];
export function resolvePhysicalDevice(devices: AppleDevice[], target?: string): AppleDevice;
export function viewingURL(device: AppleDevice): string;
export function createDeviceClient(): { perform(params: DeviceParams, signal?: AbortSignal): Promise<DeviceResult> };

// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mountAsync } from "./fixtures/harness";

vi.stubGlobal("__APP_VERSION__", "0.0.0-test");

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(), Command: {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@/plugins", () => ({}));
vi.mock("@/components/map-list/MapList", () => ({ MapList: () => null, BulkActions: () => null }));
vi.mock("@/components/editor/MapEditor", () => ({ MapEditor: () => null }));
vi.mock("@/components/manual/Manual", () => ({ Manual: () => null }));
vi.mock("@/components/manual/ManualSearch", () => ({ ManualSearch: () => null }));
vi.mock("@/lib/remote/host", () => ({ initRemoteHost: vi.fn() }));
vi.mock("@/lib/discord/presence", () => ({ useDiscordPresence: vi.fn() }));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/lib/util/updateCheck", () => ({
	useUpdateState: () => ({ phase: "idle" }),
	describeUpdate: () => ({ status: "", pending: false, action: null }),
	dismissUpdate: vi.fn(),
	checkForUpdate: vi.fn(),
}));
vi.mock("@/lib/commands", () => ({
	cmd: new Proxy({}, { get: () => vi.fn().mockResolvedValue(null) }),
}));

const { default: App } = await import("@/App");
const { getSettings, setSetting } = await import("@/store/settings");
const { getAllBindings } = await import("@/lib/util/hotkeys");
const appZoomActions = (): string[] =>
	getAllBindings()
		.map((d) => d.action)
		.filter((a) => a === "zoomAppIn" || a === "zoomAppOut" || a === "resetAppZoom");

const host = window as { __TAURI_INTERNALS__?: object };
const press = (key: string, code: string) => {
	const e = new KeyboardEvent("keydown", {
		key,
		code,
		ctrlKey: true,
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		document.body.dispatchEvent(e);
	});
	return e.defaultPrevented;
};

afterEach(() => {
	delete host.__TAURI_INTERNALS__;
});

describe("app zoom", () => {
	it("in a browser leaves Ctrl +, Ctrl - and Ctrl 0 to the browser", async () => {
		host.__TAURI_INTERNALS__ = { __webserve: true };
		setSetting("appZoom", 1);
		await mountAsync(<App />);

		expect(press("=", "Equal")).toBe(false);
		expect(press("-", "Minus")).toBe(false);
		expect(press("0", "Digit0")).toBe(false);
		expect(getSettings().appZoom).toBe(1);
	});

	it("in the desktop app zooms the app on Ctrl +, Ctrl - and Ctrl 0", async () => {
		setSetting("appZoom", 1);
		await mountAsync(<App />);

		expect(press("=", "Equal")).toBe(true);
		expect(getSettings().appZoom).toBe(1.1);
		expect(press("0", "Digit0")).toBe(true);
		expect(getSettings().appZoom).toBe(1);
		expect(press("-", "Minus")).toBe(true);
		expect(getSettings().appZoom).toBe(0.9);
	});

	it("lists its shortcuts only in the desktop app", () => {
		expect(appZoomActions()).toEqual(["zoomAppIn", "zoomAppOut", "resetAppZoom"]);
		host.__TAURI_INTERNALS__ = { __webserve: true };
		expect(appZoomActions()).toEqual([]);
	});
});

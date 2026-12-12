// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

const fullscreen = vi.hoisted(() => ({
	isFullscreen: vi.fn(async () => false),
	setFullscreen: vi.fn(),
}));
vi.mock("@/lib/window", async (original) => ({
	...(await original<typeof import("@/lib/window")>()),
	appWindow: { type: "list", ...fullscreen },
}));

(window as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = { __webserve: true };
const { ownWebviewInput } = await import("@/lib/hooks/useHotkey");
ownWebviewInput();

describe("ownWebviewInput in a browser", () => {
	it("leaves every key to the browser, F11 included", () => {
		for (const init of [{ key: "F11" }, { key: "F7" }, { key: "p", ctrlKey: true }]) {
			const e = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
			document.body.dispatchEvent(e);
			expect(e.defaultPrevented, JSON.stringify(init)).toBe(false);
		}
		expect(fullscreen.setFullscreen).not.toHaveBeenCalled();
	});

	it("leaves the context menu and the mouse back and forward buttons to the browser", () => {
		const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
		document.body.dispatchEvent(menu);
		const back = new MouseEvent("mouseup", { button: 3, bubbles: true, cancelable: true });
		window.dispatchEvent(back);
		expect(menu.defaultPrevented).toBe(false);
		expect(back.defaultPrevented).toBe(false);
	});
});

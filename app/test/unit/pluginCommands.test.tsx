// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { mount } from "./fixtures/harness";

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/lib/commands", async () => (await import("./fixtures/mocks")).cmdProxy({}));

const { registerCommand, getCommands } = await import("@/store/commands");
const { registerPlugin, activatePlugin, deactivatePlugin } = await import("@/plugins/registry");
const { setBinding } = await import("@/lib/util/hotkeys");
const { setSetting } = await import("@/store/settings");
const { useCommandHotkeys } = await import("@/lib/hooks/useHotkey");
const { PinnedToolbar } = await import("@/components/editor/map/PinnedToolbar");

function Editor() {
	useCommandHotkeys();
	return <PinnedToolbar panels={{}} />;
}

describe("a plugin's command", () => {
	it("runs from its pin and its key while the plugin is active, and both come back with it", () => {
		const execute = vi.fn();
		registerPlugin({
			id: "resetter",
			name: "Resetter",
			icon: "M0 0",
			activate() {
				registerCommand({
					id: "resetter:reset-view",
					label: "Reset view to road default",
					icon: "M0 0",
					group: "Bulk Operations",
					defaultBinding: "Mod+Shift+u",
					execute,
				});
			},
		});
		setSetting("pinnedCommands", ["resetter:reset-view"]);
		setBinding("resetter:reset-view" as never, "Mod+Shift+y");
		const { container } = mount(<Editor />);
		const pin = () => container.querySelector<HTMLElement>('[data-qa="resetter:reset-view"]');
		const ids = () => getCommands().map((c) => c.id);
		const press = () =>
			act(() => {
				document.body.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Y",
						code: "KeyY",
						ctrlKey: true,
						shiftKey: true,
						bubbles: true,
						cancelable: true,
					}),
				);
			});

		expect(pin()).toBeNull();
		act(() => activatePlugin("resetter"));
		expect(ids()).toContain("resetter:reset-view");
		act(() => pin()!.click());
		press();
		expect(execute).toHaveBeenCalledTimes(2);

		act(() => deactivatePlugin("resetter"));
		expect(ids()).not.toContain("resetter:reset-view");
		expect(pin()).toBeNull();
		press();
		expect(execute).toHaveBeenCalledTimes(2);

		act(() => activatePlugin("resetter"));
		press();
		act(() => pin()!.click());
		expect(execute).toHaveBeenCalledTimes(4);
	});

	it("refuses an id another command already has", () => {
		const command = { id: "taken", label: "Taken", group: "Map" as const, execute: () => {} };
		registerCommand(command);
		expect(() => registerCommand(command)).toThrow();
	});
});

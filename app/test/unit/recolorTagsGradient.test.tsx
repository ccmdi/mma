// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "@/store/store";
import { openDialog } from "@/store/dialogBus";
import { setSetting } from "@/store/settings";
import { TagManager } from "@/components/editor/tags/TagManager";
import { mount } from "./fixtures/harness";

vi.mock("@tauri-apps/api/core", () => ({
	Channel: class {
		onmessage: (e: unknown) => void = () => {};
	},
}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
const storeEdit = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
const storeUpdateMapMeta = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
vi.mock("@/lib/commands", async () => {
	const { cmdProxy } = await import("./fixtures/mocks");
	return cmdProxy({ storeEdit, storeUpdateMapMeta });
});

function click(el: Element | null | undefined) {
	act(() => {
		(el as HTMLElement).click();
	});
}

const tags = (names: Record<number, string>) =>
	Object.fromEntries(
		Object.entries(names).map(([id, name]) => [
			id,
			{ count: 1, record: { name, color: "#000000" } },
		]),
	);

function recolorAlongBlueRed(tagIds: number[], root: string | null) {
	mount(createElement(TagManager));
	act(() => openDialog("recolor-tags", { tagIds, root }));
	click([...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent === "Gradient"));
	click(document.querySelector('[aria-label="Blue-Red"]'));
	act(() => document.querySelector("form")!.requestSubmit());
}

beforeEach(() => {
	storeEdit.mockClear();
	storeUpdateMapMeta.mockClear();
});

describe("recoloring tags along a gradient", () => {
	it("spreads the tags evenly along the gradient in the order the list shows them, in one edit", () => {
		setSetting("tagViewMode", "flat");
		Store.patch({
			mapId: "m",
			map: { id: "m", settings: {} },
			fieldValues: { tags: tags({ 1: "c", 2: "a", 3: "b" }) },
		} as never);
		recolorAlongBlueRed([1, 2, 3], null);

		expect(storeEdit).toHaveBeenCalledExactlyOnceWith({
			values: {
				field: "tags",
				edits: [
					{ put: { id: 2, color: "#4285f4" } },
					{ put: { id: 3, color: "#966495" } },
					{ put: { id: 1, color: "#ea4335" } },
				],
			},
		});
	});

	it("gives each folder under the recolored one the color of its first tag", () => {
		setSetting("tagViewMode", "tree");
		Store.patch({
			mapId: "m",
			map: { id: "m", settings: {} },
			fieldValues: { tags: tags({ 1: "F/G/c", 2: "F/b", 3: "F/a" }) },
		} as never);
		recolorAlongBlueRed([1, 2, 3], "F");

		expect(storeEdit).toHaveBeenCalledExactlyOnceWith({
			values: {
				field: "tags",
				edits: [
					{ put: { id: 3, color: "#4285f4" } },
					{ put: { id: 2, color: "#966495" } },
					{ put: { id: 1, color: "#ea4335" } },
				],
			},
		});
		expect(storeUpdateMapMeta).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				settings: expect.objectContaining({
					virtualTags: { F: { color: "#4285f4" }, "F/G": { color: "#ea4335" } },
				}),
			}),
		);
	});
});

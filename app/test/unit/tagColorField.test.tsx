// @vitest-environment jsdom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { Store } from "@/store/store";
import { openDialog } from "@/store/dialogBus";
import { TagManager } from "@/components/editor/tags/TagManager";
import { mount } from "./fixtures/harness";

vi.mock("@tauri-apps/api/core", () => ({
	Channel: class {
		onmessage: (e: unknown) => void = () => {};
	},
}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
const storeEdit = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
vi.mock("@/lib/commands", async () => {
	const { cmdProxy } = await import("./fixtures/mocks");
	return cmdProxy({ storeEdit });
});

const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

function type(input: HTMLInputElement, text: string) {
	for (let i = 1; i <= text.length; i++) {
		act(() => {
			setValue.call(input, text.slice(0, i));
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
}

describe("the tag color hex field", () => {
	it("holds partial text, applies a full hex exactly, and shows the color again on blur", () => {
		Store.patch({
			mapId: "m",
			map: { id: "m", settings: {} },
			fieldValues: { tags: { 1: { count: 1, record: { name: "a", color: "#3c8dbc" } } } },
		} as never);
		mount(createElement(TagManager));
		act(() => openDialog("recolor-tags", { tagIds: [1], root: null }));
		const field = document.querySelector<HTMLInputElement>("input.hex-color")!;
		act(() => field.focus());

		type(field, "#12345");
		expect(field.value).toBe("#12345");
		type(field, "#123456");
		expect(field.value).toBe("#123456");

		type(field, "#9");
		act(() => field.blur());
		expect(field.value).toBe("#123456");

		act(() => field.form!.requestSubmit());
		expect(storeEdit).toHaveBeenCalledWith({
			values: { field: "tags", edits: [{ put: { id: 1, color: "#123456" } }] },
		});
	});
});

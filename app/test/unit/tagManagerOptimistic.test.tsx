// @vitest-environment jsdom
import { act, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { Store } from "@/store/store";
import { setSetting } from "@/store/settings";
import { setLocal } from "@/lib/hooks/useLocalStorage";
import { TagManager } from "@/components/editor/tags/TagManager";
import { mount } from "./fixtures/harness";

vi.mock("@tauri-apps/api/core", () => ({
	Channel: class {
		onmessage: (e: unknown) => void = () => {};
	},
}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
const metaWrites = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/commands", async () => {
	const { cmdProxy } = await import("./fixtures/mocks");
	const unanswered = () => new Promise(() => {});
	return cmdProxy({
		storeEdit: unanswered,
		storeUpdateMapMeta: (patch: unknown) => {
			metaWrites.push(patch);
			return unanswered();
		},
	});
});

const folderOrder = () =>
	[...document.querySelectorAll<HTMLElement>(".tag-tree__row")].map((el) => el.dataset.treePath);

describe("TagManager", () => {
	it("shows a folder move before the store has saved it", () => {
		setSetting("tagViewMode", "tree");
		Store.patch({
			mapId: "m",
			map: { id: "m", settings: { virtualTags: { E: { order: 1 }, G: { order: 2 } } } },
			fieldValues: { tags: { 1: { count: 1, record: { name: "a", order: 0 } } } },
		} as never);
		mount(createElement(TagManager));
		expect(folderOrder()).toEqual(["E", "G"]);

		const folder = document.querySelector<HTMLElement>('[data-tree-path="E"]')!;
		act(() => {
			folder.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }),
			);
		});
		expect(folderOrder()).toEqual(["G", "E"]);
	});

	it("moves an alias by keyboard and saves its place beside its tag id", () => {
		setSetting("tagViewMode", "tree");
		setLocal("tagTreeExpanded", ["Al"]);
		metaWrites.length = 0;
		Store.patch({
			mapId: "m",
			map: {
				id: "m",
				settings: { virtualTags: { Al: {} }, aliases: { "Al/a": { tag: 1 }, "Al/b": { tag: 2 } } },
			},
			fieldValues: {
				tags: {
					1: { count: 1, record: { name: "a", order: 0 } },
					2: { count: 1, record: { name: "b", order: 1 } },
				},
			},
		} as never);
		mount(createElement(TagManager));
		const aliasOrder = () =>
			[...document.querySelectorAll<HTMLElement>('[data-tree-path^="Al/"]')].map(
				(el) => el.dataset.treePath,
			);
		expect(aliasOrder()).toEqual(["Al/a", "Al/b"]);

		const alias = document.querySelector<HTMLElement>('[data-tree-path="Al/b"]')!;
		act(() => {
			alias.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }),
			);
		});
		expect(aliasOrder()).toEqual(["Al/b", "Al/a"]);
		expect(metaWrites).toEqual([
			{
				id: "m",
				settings: {
					virtualTags: { Al: {} },
					aliases: {
						"Al/b": { tag: 2, order: 1 + 1 / 3 },
						"Al/a": { tag: 1, order: 1 + 2 / 3 },
					},
				},
			},
		]);
	});
});

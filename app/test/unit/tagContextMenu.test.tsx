import { selectionFixture } from "./fixtures/selection";
// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ContextMenu } from "@base-ui-components/react/context-menu";

const h = vi.hoisted(() => ({
	deleteTags: vi.fn(async (_ids: number[], _scope?: unknown) => {}),
	countIn: vi.fn(async (_s: unknown) => 0),
	openDialog: vi.fn(),
	selectedTagIds: new Set<number>(),
	tagCounts: {} as Record<number, number>,
	active: [] as import("@/bindings.gen").Selection[],
}));

vi.mock("@/store/store", async (importOriginal) => ({
	Store: {
		...(await importOriginal<typeof import("@/store/store")>()).Store,
		use: (sel: () => unknown) => sel(),
	},
}));
vi.mock("@/store/tag", async (importOriginal) => ({
	Tag: {
		...(await importOriginal<typeof import("@/store/tag")>()).Tag,
		remove: h.deleteTags,
		counts: () => h.tagCounts,
	},
}));
vi.mock("@/store/query", async (importOriginal) => ({
	Query: {
		...(await importOriginal<typeof import("@/store/query")>()).Query,
		read: (await import("./fixtures/mocks")).queryEach(h.countIn),
	},
}));

vi.mock("@/store/dialogBus", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/store/dialogBus")>()),
	openDialog: h.openDialog,
}));

vi.mock("@/store/selectionList", async (importOriginal) => ({
	SelectionList: {
		...(await importOriginal<typeof import("@/store/selectionList")>()).SelectionList,
		active: () => h.active,
		tagIds: () => h.selectedTagIds,
	},
}));

import { TagContextMenu } from "@/components/editor/tags/TagContextMenu";
import { buildTagTree, type TagTreeNode } from "@/components/editor/tags/tagTreeModel";

import { all, any, tagSelector } from "@/store/selections";
import { mountAsync } from "./fixtures/harness";
import { findNode, mkTag } from "./fixtures/tagFixtures";

beforeEach(() => {
	h.deleteTags.mockClear();
	h.openDialog.mockClear();
	h.countIn.mockReset();
	h.countIn.mockResolvedValue(0);
	h.selectedTagIds = new Set();
	h.tagCounts = {};
	h.active = [];
});

const tree = buildTagTree(
	[
		mkTag(1, "F"),
		mkTag(2, "F/a"),
		mkTag(3, "F/b"),
		mkTag(4, "c"),
		mkTag(5, "d"),
		mkTag(6, "e"),
		mkTag(7, "V/x"),
		mkTag(8, "V/y"),
	],
	"default",
	{ tags: { 4: 3 }, folders: new Map([["F", 7]]) },
);
const node = (path: string) => findNode(tree, path)!;

async function openMenu(n: TagTreeNode) {
	await mountAsync(
		<ContextMenu.Root open>
			<ContextMenu.Trigger>Area</ContextMenu.Trigger>
			<TagContextMenu node={n} onAddAlias={n.tag ? () => {} : undefined} />
		</ContextMenu.Root>,
	);
	await act(async () => {});
	return [...document.querySelectorAll<HTMLElement>(".context-menu__item")];
}

const countFor = (tagIds: number[], n: number) =>
	h.countIn.mockImplementation(async (s) =>
		JSON.stringify(s) === JSON.stringify(any(...tagIds.map(tagSelector))) ? n : 0,
	);

describe("tag context menu", () => {
	it("removes a folder tag from all together with every tag under it", async () => {
		const [removeAll] = await openMenu(node("F"));
		expect(removeAll.textContent).toBe("Remove from all (7 locations)");

		act(() => removeAll.click());
		expect(h.deleteTags).toHaveBeenCalledWith([1, 2, 3]);
	});

	it("offers removing a folder tag on its own, leaving the tags under it", async () => {
		h.tagCounts = { 1: 2 };
		const items = await openMenu(node("F"));
		const only = items.find((i) => i.textContent === "Remove this tag only (2 locations)")!;

		act(() => only.click());
		expect(h.deleteTags).toHaveBeenCalledWith([1]);
	});

	it("reads a lone node's totals from the tree, querying only the selection", async () => {
		const [removeAll] = await openMenu(node("c"));
		expect(removeAll.textContent).toBe("Remove from all (3 locations)");
		const carriers = JSON.stringify(any(tagSelector(4)));
		expect(h.countIn.mock.calls.some(([s]) => JSON.stringify(s) === carriers)).toBe(false);
	});

	it("does not offer removing a leaf on its own", async () => {
		const items = await openMenu(node("c"));
		expect(items.some((i) => i.textContent?.startsWith("Remove this tag only"))).toBe(false);
	});

	it("acts on every selected tag when the clicked tag is one of them", async () => {
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [
			...[4, 5, 6].map((id) => selectionFixture(tagSelector(id))),
			selectionFixture({ type: "Manual", locations: [1, 2] }),
		];
		countFor([4, 5, 6], 9);
		const items = await openMenu(node("c"));
		expect(items.map((i) => i.textContent)).toEqual([
			"Remove 3 tags from all (9 locations)",
			"Remove 3 tags from other selections (0 locations)",
			"Remove only this tag from other selections (0 locations)",
			"Rename 3 tags in all (9 locations)",
			"Rename 3 tags in other selections (0 locations)",
			"Recolor 3 tags...",
		]);

		act(() => items[0].click());
		expect(h.deleteTags).toHaveBeenCalledWith([4, 5, 6]);
	});

	it("recolors every selected tag together", async () => {
		h.selectedTagIds = new Set([4, 5, 6]);
		const items = await openMenu(node("c"));
		act(() => items.find((i) => i.textContent === "Recolor 3 tags...")!.click());
		expect(h.openDialog).toHaveBeenCalledWith("recolor-tags", { tagIds: [4, 5, 6], root: null });
	});

	it("recolors and renames a folder as a whole", async () => {
		const items = await openMenu(node("F"));
		act(() => items.find((i) => i.textContent === "Recolor 3 tags...")!.click());
		expect(h.openDialog).toHaveBeenCalledWith("recolor-tags", { tagIds: [1, 2, 3], root: "F" });
		act(() => items.find((i) => i.textContent === "Rename folder...")!.click());
		expect(h.openDialog).toHaveBeenCalledWith("rename-folder", "F");
	});

	it("gives a folder with no tag of its own the subtree actions only", async () => {
		const labels = (await openMenu(node("V"))).map((i) => i.textContent);
		expect(labels).toEqual([
			"Remove from all (0 locations)",
			"Recolor 2 tags...",
			"Rename folder...",
		]);
	});

	it("offers the other-selections items only while something else is selected", async () => {
		h.active = [selectionFixture({ type: "Manual", locations: [1, 2] })];
		const labels = (await openMenu(node("c"))).map((i) => i.textContent);
		expect(labels).toContain("Remove from other selections (0 locations)");
		expect(labels).toContain("Rename in other selections (0 locations)");
	});

	it("renames every selected tag within the rest of the selection, merging them", async () => {
		const manual = selectionFixture({ type: "Manual", locations: [1, 2] });
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [...[4, 5, 6].map((id) => selectionFixture(tagSelector(id))), manual];
		h.countIn.mockResolvedValue(2);
		const items = await openMenu(node("c"));
		act(() =>
			items.find((i) => i.textContent?.startsWith("Rename 3 tags in other selections"))!.click(),
		);
		expect(h.openDialog).toHaveBeenCalledWith("rename-tags", {
			tagIds: [4, 5, 6],
			name: "c",
			scope: { type: "Union", selections: [manual] },
		});
	});

	it("renames every selected tag on all their locations when nothing else is selected", async () => {
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [4, 5, 6].map((id) => selectionFixture(tagSelector(id)));
		countFor([4, 5, 6], 9);
		const items = await openMenu(node("c"));
		const renameAll = items.find((i) => i.textContent === "Rename 3 tags in all (9 locations)")!;
		expect(renameAll.getAttribute("aria-disabled")).not.toBe("true");
		act(() => renameAll.click());
		expect(h.openDialog).toHaveBeenCalledWith("rename-tags", {
			tagIds: [4, 5, 6],
			name: "c",
			scope: null,
		});
	});

	it("ignores the tag selection when the clicked tag is outside it", async () => {
		h.selectedTagIds = new Set([5, 6]);
		const items = await openMenu(node("c"));
		expect(items.map((i) => i.textContent)).toContain("Add alias...");

		act(() => items[0].click());
		expect(h.deleteTags).toHaveBeenCalledWith([4]);
	});

	it("never counts the targets' own selections as other selections", async () => {
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [4, 5, 6].map((id) => selectionFixture(tagSelector(id)));
		const labels = (await openMenu(node("c"))).map((i) => i.textContent);
		expect(labels.some((label) => label?.startsWith("Remove 3 tags from other"))).toBe(false);
		expect(labels.some((label) => label?.startsWith("Rename 3 tags in other"))).toBe(false);
	});

	it("removes only the clicked tag from the rest of the selection", async () => {
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [4, 5, 6].map((id) => selectionFixture(tagSelector(id)));
		const scope = {
			type: "Union",
			selections: [5, 6].map((id) => selectionFixture(tagSelector(id))),
		};
		h.countIn.mockImplementation(async (s) =>
			JSON.stringify(s) === JSON.stringify(all(any(tagSelector(4)), scope as never)) ? 3 : 0,
		);
		const items = await openMenu(node("c"));
		const onlyThis = items.find(
			(i) => i.textContent === "Remove only this tag from other selections (3 locations)",
		)!;
		act(() => onlyThis.click());
		expect(h.deleteTags).toHaveBeenCalledWith([4], scope);
	});

	it("removes the targets from the rest of the selection only", async () => {
		const polygon = selectionFixture({ type: "Manual", locations: [1, 2] });
		h.selectedTagIds = new Set([4, 5, 6]);
		h.active = [...[4, 5, 6].map((id) => selectionFixture(tagSelector(id))), polygon];
		const carriers = any(...[4, 5, 6].map(tagSelector));
		const scope = { type: "Union", selections: [polygon] };
		h.countIn.mockImplementation(async (s) =>
			JSON.stringify(s) === JSON.stringify(all(carriers, scope as never)) ? 2 : 0,
		);
		const items = await openMenu(node("c"));
		const fromSelection = items.find(
			(i) => i.textContent === "Remove 3 tags from other selections (2 locations)",
		)!;
		act(() => fromSelection.click());
		expect(h.deleteTags).toHaveBeenCalledWith([4, 5, 6], scope);
	});
});

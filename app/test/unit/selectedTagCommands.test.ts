// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Selection } from "@/bindings.gen";
import { selectionFixture } from "./fixtures/selection";

const h = vi.hoisted(() => ({
	remove: vi.fn(async (_ids: number[], _scope?: unknown) => {}),
	openDialog: vi.fn(),
	active: [] as Selection[],
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/tag", async (importOriginal) => ({
	Tag: {
		...(await importOriginal<typeof import("@/store/tag")>()).Tag,
		remove: h.remove,
		get: (id: number) => ({ id, name: `tag ${id}` }),
	},
}));
vi.mock("@/store/dialogBus", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/store/dialogBus")>()),
	openDialog: h.openDialog,
}));
vi.mock("@/store/selectionList", async (importOriginal) => {
	const { tagIdOf } = await import("@/store/selections");
	return {
		SelectionList: {
			...(await importOriginal<typeof import("@/store/selectionList")>()).SelectionList,
			active: () => h.active,
			tagIds: () => new Set(h.active.flatMap((s) => tagIdOf(s.selector) ?? [])),
		},
	};
});

import "@/store/commandDefs";
import { getCommand } from "@/store/commands";
import { tagSelector } from "@/store/selections";

const command = (id: string) => getCommand(id)!;
const polygon = selectionFixture({ type: "Manual", locations: [1, 2] });
const tags = [4, 5].map((id) => selectionFixture(tagSelector(id)));

beforeEach(() => {
	h.remove.mockClear();
	h.openDialog.mockClear();
	h.active = [];
});

describe("selected tag commands", () => {
	it("are disabled until a tag is selected", () => {
		h.active = [polygon];
		for (const id of [
			"delete-selected-tags",
			"remove-selected-tags-from-other-selections",
			"rename-selected-tags",
			"rename-selected-tags-in-other-selections",
			"recolor-selected-tags",
		])
			expect(command(id).enabled!()).toBe(false);
	});

	it("keep the other-selections commands disabled while only tags are selected", () => {
		h.active = tags;
		expect(command("delete-selected-tags").enabled!()).toBe(true);
		expect(command("remove-selected-tags-from-other-selections").enabled!()).toBe(false);
		expect(command("rename-selected-tags-in-other-selections").enabled!()).toBe(false);
	});

	it("remove the selected tags everywhere, or only within the other selections", () => {
		h.active = [...tags, polygon];

		void command("delete-selected-tags").execute();
		expect(h.remove).toHaveBeenLastCalledWith([4, 5]);

		void command("remove-selected-tags-from-other-selections").execute();
		expect(h.remove).toHaveBeenLastCalledWith([4, 5], { type: "Union", selections: [polygon] });
	});

	it("open the rename and recolor dialogs on the selected tags", () => {
		h.active = [...tags, polygon];

		void command("rename-selected-tags").execute();
		expect(h.openDialog).toHaveBeenLastCalledWith("rename-tags", {
			tagIds: [4, 5],
			name: "tag 4",
			scope: null,
		});

		void command("rename-selected-tags-in-other-selections").execute();
		expect(h.openDialog).toHaveBeenLastCalledWith("rename-tags", {
			tagIds: [4, 5],
			name: "tag 4",
			scope: { type: "Union", selections: [polygon] },
		});

		void command("recolor-selected-tags").execute();
		expect(h.openDialog).toHaveBeenLastCalledWith("recolor-tags", { tagIds: [4, 5], root: null });
	});
});

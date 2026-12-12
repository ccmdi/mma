// @vitest-environment jsdom
import { act } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeEvent, Location, MapMeta, Scored } from "@/bindings.gen";

const h = vi.hoisted(() => ({
	spot: [] as Location[],
	ranked: [] as Scored[],
	spotReads: 0,
	works: [] as { selector: unknown; work: unknown }[],
	removed: [] as unknown[],
	groups: [] as number[][],
	workError: null as Error | null,
	stall: null as Promise<void> | null,
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/lib/util/toast", () => ({ toast: vi.fn() }));
vi.mock("@/lib/sv/streetView", () => ({
	StreetView: { resolve: async () => null, thumbnailUrl: () => "" },
}));
vi.mock("@/lib/sv/providers", async (actual) => ({
	...(await actual<typeof import("@/lib/sv/providers")>()),
	enrich: () => new Promise(() => {}),
}));
vi.mock("@/lib/commands", async () => ({
	cmd: {
		storeRead: (await import("./fixtures/mocks")).readEach(
			async (
				_target: unknown,
				selector: { type: string; locations?: number[] },
				ask: { kind: string },
			) => {
				await h.stall;
				if (ask.kind === "duplicateRanking") return { kind: "duplicateRanking", ranked: h.ranked };
				if (ask.kind === "duplicateGroups") return { kind: "duplicateGroups", groups: h.groups };
				if (selector.type === "Nearby") h.spotReads++;
				const locations =
					selector.type === "Nearby"
						? h.spot
						: h.spot.filter((l) => selector.locations?.includes(l.id));
				return { kind: "locations", locations: { kind: "inline", locations } };
			},
		),
		storeWork: async (_target: unknown, selector: unknown, work: unknown) => {
			h.works.push({ selector, work });
			if (h.workError) throw h.workError;
			return { mutation: { version: 0, keys: [] }, changed: 0, failed: [] };
		},
		storeEdit: async (edit: { locations?: { target: { kind: string }; edits: unknown[] } }) => {
			if (edit.locations?.target.kind === "map") h.removed.push(...edit.locations.edits);
			return { mutation: { version: 0, keys: [] }, changed: 0, failed: [], invalidated: [] };
		},
		storeCloseLayer: async () => {},
	},
}));

import { Store } from "@/store/store";
import { Editor } from "@/store/editor";
import { emit } from "@/lib/events";
import { initLocale } from "@/lib/i18n";
import { buildSceneLayers, LOCATION_LAYER_ID } from "@/lib/render/buildSceneLayers";
import { CellManager } from "@/lib/render/CellManager";
import SameLocation from "@/components/editor/SameLocation";
import { MergeDuplicatesModal } from "@/components/dialogs/MergeDuplicatesModal";
import { toast } from "@/lib/util/toast";
import { mountAsync } from "./fixtures/harness";

const SCENE: Parameters<typeof buildSceneLayers>[1] = {
	trail: [],
	heading: 0,
	markerStyle: "pin",
	markerOpacity: 1,
	selectedOpacity: 1,
	markerSize: 1,
	showPerfectScoreCircle: false,
	scoreMaxError: 0,
	svPanoramas: false,
	svTrail: false,
	svTrailColor: [0, 0, 0],
	svTrailPosition: false,
	panoDotColor: [0, 0, 0],
	panoDotScaled: false,
	openLocationColor: [0, 0, 0],
	importPreviewColor: [0, 0, 0],
	freehandPath: null,
	polygonVertices: null,
};

const location = (id: number, extra: Partial<Location> = {}): Location => ({
	id,
	lat: 0,
	lng: 0,
	heading: 0,
	pitch: 0,
	zoom: 0,
	panoId: null,
	flags: 0,
	tags: [],
	extra: null,
	createdAt: 1_700_000_000,
	modifiedAt: null,
	...extra,
});

const change = (keys: Partial<Pick<ChangeEvent, "added" | "updated" | "removed">>) =>
	emit("store:change", { version: 1, patch: [], added: [], updated: [], removed: [], ...keys });

const listed = () => Editor.get().duplicateLocations.map((l) => l.id);

beforeAll(async () => {
	await initLocale("en");
});

beforeEach(() => {
	Editor.setArea("overview");
	h.spot = [location(1), location(2)];
	h.ranked = [];
	h.spotReads = 0;
	h.works = [];
	h.removed = [];
	h.groups = [];
	h.workError = null;
	h.stall = null;
	vi.mocked(toast).mockClear();
	Store.patch({ mapId: "test-map", map: { id: "test-map", settings: {} } as unknown as MapMeta });
});

describe("the duplicates pane", () => {
	it("opening a spot that holds several locations lists them all", async () => {
		await Editor.open(1);
		expect(Editor.get().workArea).toBe("duplicates");
		expect(listed()).toEqual([1, 2]);
	});

	it("follows the store: an edit, a removal elsewhere and an undo each show", async () => {
		h.spot = [location(1), location(2), location(3)];
		await Editor.open(1);

		h.spot = [location(1), location(2, { tags: [5] }), location(3)];
		change({ updated: [2] });
		await vi.waitUntil(() => Editor.get().duplicateLocations[1]?.tags.length === 1);

		h.spot = [location(1), location(2, { tags: [5] })];
		change({ removed: [3] });
		await vi.waitUntil(() => listed().length === 2);

		h.spot = [location(1), location(2, { tags: [5] }), location(3)];
		change({ added: [3] });
		await vi.waitUntil(() => listed().length === 3);
		expect(Editor.get().workArea).toBe("duplicates");
	});

	it("opens the one location left at the spot, and leaves the pane when none is", async () => {
		await Editor.open(1);
		h.spot = [location(2)];
		change({ removed: [1] });
		await vi.waitUntil(() => Editor.get().open != null);
		expect(Editor.get().open?.id).toBe(2);
		expect(listed()).toEqual([]);

		Editor.setArea("overview");
		h.spot = [location(1), location(2)];
		await Editor.open(1);
		h.spot = [];
		change({ removed: [1, 2] });
		await vi.waitUntil(() => Editor.get().workArea === "overview");
		expect(listed()).toEqual([]);
	});

	it("a change that moves no location does not reread the spot", async () => {
		await Editor.open(1);
		const reads = h.spotReads;
		change({});
		await act(async () => {});
		expect(h.spotReads).toBe(reads);
	});

	it("closing a location opened from the pane returns to the pane as it now stands", async () => {
		await Editor.open(1);
		await Editor.openDuplicate(h.spot[0]);
		expect(Editor.get().workArea).toBe("location");

		h.spot = [location(1), location(2), location(3)];
		Editor.close();
		expect(Editor.get().workArea).toBe("duplicates");
		await vi.waitUntil(() => listed().length === 3);
	});

	it("returns from a location opened from it as it was left, before and after its reread lands", async () => {
		h.spot = [
			location(1, { heading: 10 }),
			location(2, { heading: 20 }),
			location(3, { heading: 30 }),
		];
		h.ranked = [
			{ id: 2, score: 3 },
			{ id: 1, score: 1 },
			{ id: 3, score: 0 },
		];
		await Editor.open(1);
		const { container } = await mountAsync(<SameLocation />);
		const pane = () => container.querySelector<HTMLElement>(".duplicates")!;
		const rows = () =>
			[...container.querySelectorAll(".duplicates__member")].map((row) => ({
				heading: row.querySelector('[data-tooltip="Heading"] .mono')!.textContent,
				keeps: [...row.querySelectorAll("button")]
					.find((b) => b.textContent === "Merge here")!
					.classList.contains("button--primary"),
			}));
		const asLeft = [
			{ heading: "10°", keeps: false },
			{ heading: "20°", keeps: true },
			{ heading: "30°", keeps: false },
		];
		await vi.waitUntil(() => rows()[1]?.keeps);
		expect(rows()).toEqual(asLeft);

		await Editor.openDuplicate(h.spot[0]);
		expect(pane().parentElement!.style.display).toBe("none");

		let land!: () => void;
		h.stall = new Promise((resolve) => (land = resolve));
		h.spot = h.spot.map((l) => ({ ...l }));
		act(() => Editor.close());
		expect(pane().parentElement!.style.display).toBe("contents");
		expect(rows()).toEqual(asLeft);

		await act(async () => land());
		await vi.waitUntil(() => Editor.get().duplicateLocations === h.spot);
		await act(async () => {});
		expect(rows()).toEqual(asLeft);
	});

	it("opening a location from anywhere else forgets the pane", async () => {
		await Editor.open(1);
		h.spot = [location(9)];
		await Editor.open(9);
		expect(Editor.get().open?.id).toBe(9);
		Editor.close();
		expect(Editor.get().workArea).toBe("overview");
		expect(listed()).toEqual([]);
	});

	it("draws the location pointed at as the marked marker", async () => {
		h.spot = [location(1), location(2, { lat: 1 })];
		await Editor.open(1);
		const marked = () =>
			buildSceneLayers(new CellManager(), SCENE).find(
				(layer) => layer.id === `${LOCATION_LAYER_ID}-current-sdf`,
			)?.props.data;

		expect(marked()).toBeUndefined();
		Editor.point(2);
		expect(marked()).toEqual([expect.objectContaining({ id: 2, lat: 1 })]);
		Editor.point(null);
		expect(marked()).toBeUndefined();
	});

	it("marks the location a merge keeps by its Merge here, from the store's ranking", async () => {
		h.ranked = [
			{ id: 2, score: 3 },
			{ id: 1, score: 1 },
		];
		await Editor.open(1);
		const { container } = await mountAsync(<SameLocation />);
		const merges = () =>
			[...container.querySelectorAll(".duplicates__member")].map((row) =>
				[...row.querySelectorAll("button")].find((b) => b.textContent === "Merge here")!,
			);
		await vi.waitUntil(() => merges()[1]?.classList.contains("button--primary"));
		expect(merges()[1].dataset.tooltip).toBe("A merge keeps this location by default");
		expect(merges()[0].classList.contains("button--primary")).toBe(false);
		expect(merges()[0].dataset.tooltip).toBe(
			"Merge the others into this one, combining their tags",
		);
	});

	it("Merge here merges the spot into that location, and Delete removes only its own", async () => {
		await Editor.open(1);
		const { container } = await mountAsync(<SameLocation />);
		const [first, second] = [...container.querySelectorAll(".duplicates__member")];

		await act(async () => {
			[...first.querySelectorAll("button")].find((b) => b.textContent === "Merge here")!.click();
		});
		expect(h.works).toEqual([
			{
				selector: { type: "Locations", locations: [1, 2], name: null },
				work: { kind: "merge", groups: [[1, 2]], score: "id == 1" },
			},
		]);

		await act(async () => {
			second.querySelector<HTMLButtonElement>('[aria-label="Delete location"]')!.click();
		});
		expect(h.removed).toEqual([{ remove: 2 }]);
	});

	it("hovering a location points at it on the map, and Back leaves the pane", async () => {
		await Editor.open(1);
		const { container } = await mountAsync(<SameLocation />);
		const second = container.querySelectorAll(".duplicates__member")[1];

		act(() => {
			second.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
		});
		expect(Editor.get().pointed).toBe(2);
		act(() => {
			second.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
		});
		expect(Editor.get().pointed).toBeNull();

		act(() => {
			container.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click();
		});
		expect(Editor.get().workArea).toBe("overview");
		expect(listed()).toEqual([]);
	});
});

describe("Merge duplicates", () => {
	const pressMerge = () =>
		act(async () => {
			[...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")]
				.find((b) => b.textContent === "Merge")!
				.click();
		});

	it("merges the groups the map holds when Merge is pressed and says what it merged", async () => {
		h.groups = [[1, 2]];
		const onOpenChange = vi.fn();
		await mountAsync(<MergeDuplicatesModal open onOpenChange={onOpenChange} distance={1} />);
		await vi.waitUntil(() => document.body.textContent?.includes("1 group within"));

		h.groups = [
			[1, 2],
			[3, 4, 5],
		];
		await pressMerge();
		expect(h.works).toEqual([
			{
				selector: { type: "Everything" },
				work: { kind: "merge", groups: h.groups, score: null },
			},
		]);
		expect(toast).toHaveBeenCalledWith("Merged 3 duplicates into 2 locations");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("shows why a merge failed and stays open", async () => {
		h.groups = [[1, 2]];
		h.workError = new Error("merge groups must be disjoint");
		const onOpenChange = vi.fn();
		await mountAsync(<MergeDuplicatesModal open onOpenChange={onOpenChange} distance={1} />);
		await vi.waitUntil(() => document.body.textContent?.includes("1 group within"));

		await pressMerge();
		await vi.waitUntil(() => document.body.textContent?.includes("merge groups must be disjoint"));
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(toast).not.toHaveBeenCalled();
	});
});

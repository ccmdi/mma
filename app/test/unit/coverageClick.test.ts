// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PickingInfo } from "@deck.gl/core";
import type { Location } from "@/bindings.gen";

const h = vi.hoisted(() => ({
	rows: [] as Location[],
	added: [] as Location[],
	lookups: [] as ((found: Location | null) => void)[],
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/lib/util/toast", () => ({ toast: vi.fn() }));
vi.mock("@/lib/sv/streetView", () => ({
	StreetView: {
		lookup: () => new Promise<Location | null>((settle) => h.lookups.push(settle)),
	},
}));
vi.mock("@/store/location", async (original) => {
	const { emit } = await import("@/lib/events");
	return {
		Location: {
			...(await original<typeof import("@/store/location")>()).Location,
			add: async (locations: Location[]) => {
				const ids = locations.map((location) => {
					const id = 100 + h.rows.length;
					h.rows.push({ ...location, id });
					h.added.push(location);
					return id;
				});
				emit("store:change", { version: 1, patch: [], added: ids, updated: [], removed: [] });
				return ids;
			},
		},
	};
});
vi.mock("@/lib/commands", async () => ({
	cmd: {
		storeRead: (await import("./fixtures/mocks")).readEach(
			async (
				_target: unknown,
				selector: { type: string; lat?: number; lng?: number; locations?: number[] },
			) => ({
				kind: "locations",
				locations: {
					kind: "inline",
					locations: h.rows.filter((row) =>
						selector.type === "Nearby"
							? row.lat === selector.lat && row.lng === selector.lng
							: selector.locations?.includes(row.id),
					),
				},
			}),
		),
		storeCloseLayer: async () => {},
	},
}));

import { Store } from "@/store/store";
import { Editor } from "@/store/editor";
import { subscribe } from "@/lib/events";
import { toast } from "@/lib/util/toast";
import { handleMapClick, type MapClickCtx } from "@/lib/map/mapClick";
import type { MapHost } from "@/lib/map/mapHost";

const spot = (lat: number, id = 0): Location => ({
	id,
	lat,
	lng: 0,
	heading: 0,
	pitch: 0,
	zoom: 0,
	panoId: `pano-${lat}`,
	flags: 0,
	tags: [],
	extra: null,
	createdAt: 0,
	modifiedAt: null,
});

const host = { container: document.createElement("div"), getZoom: () => 12 } as unknown as MapHost;
const ctx = { host, clickMode: "add" } as unknown as MapClickCtx;
const press = () => new MouseEvent("click", { button: 0 });
const coverage = (lat: number) =>
	handleMapClick({ coordinate: [0, lat] } as unknown as PickingInfo, press(), ctx);
const marker = async (location: Location) => {
	const info = { layer: { id: "cell:a" }, index: 0, object: location } as unknown as PickingInfo;
	await handleMapClick(info, press(), ctx);
	await vi.waitUntil(() => Editor.get().open?.id === location.id);
};

beforeEach(() => {
	Editor.setArea("overview");
	h.rows = [];
	h.added = [];
	h.lookups = [];
	vi.mocked(toast).mockClear();
	Store.patch({ mapId: "test-map", map: null });
});

describe("a coverage click", () => {
	it("that a newer coverage click overtakes adds and opens nothing, not even briefly", async () => {
		const ids: (number | null)[] = [];
		const off = subscribe("open:change", (id) => ids.push(id));
		const slow = coverage(10);
		const fast = coverage(20);
		h.lookups[1](spot(20));
		await fast;
		h.lookups[0](spot(10));
		await slow;
		off();

		expect(h.added.map((location) => location.lat)).toEqual([20]);
		expect(ids).toEqual([100]);
		expect(Editor.get().open?.location.lat).toBe(20);
	});

	it("that a marker click overtakes leaves the marker's location open", async () => {
		h.rows = [spot(30, 7)];
		const slow = coverage(10);
		await marker(h.rows[0]);
		h.lookups[0](spot(10));
		await slow;

		expect(h.added).toEqual([]);
		expect(Editor.get().open?.id).toBe(7);
	});

	it("on no coverage says so and opens nothing", async () => {
		const click = coverage(10);
		h.lookups[0](null);
		await click;

		expect(toast).toHaveBeenCalledWith("No coverage found at this location.", 1500, host.container);
		expect(Editor.get().open).toBeNull();
		expect(h.added).toEqual([]);
	});

	it("on no coverage says nothing once a newer click has overtaken it", async () => {
		h.rows = [spot(30, 7)];
		const slow = coverage(10);
		await marker(h.rows[0]);
		h.lookups[0](null);
		await slow;

		expect(toast).not.toHaveBeenCalled();
		expect(Editor.get().open?.id).toBe(7);
	});

	it("while the duplicates pane shows opens the location it adds", async () => {
		h.rows = [spot(30, 1), spot(30, 2)];
		await Editor.open(1);
		expect(Editor.get().workArea).toBe("duplicates");

		const click = coverage(10);
		h.lookups[0](spot(10));
		await click;

		expect(Editor.get().open?.location.lat).toBe(10);
		expect(Editor.get().workArea).toBe("location");
	});
});

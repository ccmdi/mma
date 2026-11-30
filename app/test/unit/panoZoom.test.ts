// @vitest-environment jsdom
import { beforeAll, describe, it, expect, vi } from "vitest";

const state = vi.hoisted(() => ({ zoom: 0 }));
vi.mock("@/lib/sv/opensv", () => ({
	loadOpenSV: async () => {},
	google: {
		maps: {
			StreetViewPanorama: function () {
				return {
					getZoom: () => state.zoom,
					setZoom: (zoom: number) => {
						state.zoom = zoom;
					},
					getPov: () => ({ heading: 0, pitch: 0 }),
					setPov: () => {},
					addListener: () => ({ remove: () => {} }),
				};
			},
		},
	},
}));
vi.mock("@/lib/sv/opensvPatch", () => ({ patchOpenSV: () => {}, setPanoHovered: () => {} }));
import { Pano } from "@/lib/sv/pano";
const zoom = Pano.zoom;
beforeAll(() => Pano.ready());

describe("panorama zoom", () => {
	it("opens stored zero at the floor and preserves explicit zooms", () => {
		expect(zoom.from(0)).toBe(zoom.min);
		for (const value of [2.5, -0.5]) expect(zoom.from(value)).toBe(value);
	});
	it("stores the floor and anything below it as zero", () => {
		for (const value of [zoom.min, zoom.min - 1]) {
			zoom.set(value);
			expect(zoom.stored).toBe(0);
			expect(zoom.isMin).toBe(true);
		}
	});
	it("preserves intermediate real zooms", () => {
		for (const value of [-0.5, 1.25]) {
			zoom.set(value);
			expect(zoom.stored).toBe(value);
		}
	});
	it.each([
		[2, 1],
		[1, 0],
		[0, zoom.min],
		[-1.5, zoom.min],
		[zoom.min, zoom.min],
	])("steps out from %s to %s", (from, to) => {
		zoom.set(from);
		zoom.out();
		expect(zoom.value).toBe(to);
	});
	it.each([
		[zoom.min, 0],
		[-0.5, 0],
		[0, 1],
		[zoom.max, zoom.max],
	])("steps in from %s to %s", (from, to) => {
		zoom.set(from);
		zoom.in();
		expect(zoom.value).toBe(to);
	});
	it("round-trips the stored representation", () => {
		for (const value of [0, -0.5, 1, 4, zoom.min]) {
			zoom.set(zoom.from(value));
			const stored = zoom.stored;
			zoom.set(zoom.from(stored));
			expect(zoom.stored).toBe(stored);
		}
	});
});

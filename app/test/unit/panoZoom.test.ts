// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, it, expect, vi } from "vitest";

const state = vi.hoisted(() => ({ zoom: 0 }));
vi.mock("@/lib/sv/opensv", () => ({
	loadOpenSV: async () => {},
	google: {
		maps: {
			event: { trigger: () => {} },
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
let surface: HTMLElement;
beforeAll(async () => {
	await Pano.ready();
	const host = document.createElement("div");
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	Pano.mount(host);
	surface = host.firstElementChild as HTMLElement;
});
beforeEach(() => {
	Object.defineProperties(surface, {
		clientWidth: { value: 3600, configurable: true },
		clientHeight: { value: 900, configurable: true },
	});
	state.zoom = 0;
});

describe("panorama zoom", () => {
	it.each([
		[3600, 900, -1],
		[1800, 900, 0],
		[1400, 900, 0.3625700793847084],
	])("derives the floor for %sx%s", (width, height, min) => {
		Object.defineProperties(surface, {
			clientWidth: { value: width, configurable: true },
			clientHeight: { value: height, configurable: true },
		});
		expect(zoom.min).toBeCloseTo(min, 12);
		if (width / height === 2 || width / height === 4) expect(zoom.min).toBe(min);
		expect(zoom.from(0)).toBe(zoom.min);
		zoom.reset();
		expect(zoom.value).toBe(zoom.min);
		expect(zoom.isMin).toBe(true);
		expect(Pano.camera.stored.zoom).toBe(0);
		zoom.in();
		expect(zoom.value).toBeCloseTo(min + 1, 12);
		zoom.out();
		expect(zoom.isMin).toBe(true);
	});
	it("preserves every nonzero stored zoom", () => {
		for (const value of [-0.5, 1.25, 2.5]) {
			expect(zoom.from(value)).toBe(value);
			zoom.set(value);
			expect(zoom.stored).toBe(value);
		}
	});
	it("stores a rounded floor and anything below it as zero", () => {
		for (const value of [zoom.min, zoom.min - 1, zoom.min + 1e-10]) {
			zoom.set(value);
			expect(zoom.isMin).toBe(true);
			expect(zoom.stored).toBe(0);
		}
		zoom.set(zoom.min + 0.01);
		expect(zoom.isMin).toBe(false);
		expect(zoom.stored).toBe(zoom.value);
	});
	it.each([
		[2, 1],
		[1, 0],
		[0, -1],
		[-0.5, -1],
		[-1, -1],
	])("steps out from %s to %s on a wide viewport", (from, to) => {
		zoom.set(from);
		zoom.out();
		expect(zoom.value).toBe(to);
	});
	it.each([
		[-1, 0],
		[-0.5, 0.5],
		[0, 1],
		[4, 4],
	])("steps in from %s to %s on a wide viewport", (from, to) => {
		zoom.set(from);
		zoom.in();
		expect(zoom.value).toBe(to);
	});
	it("keeps a real zoom stable through stored conversion", () => {
		for (const value of [0, -0.5, 1, 4, zoom.min]) {
			zoom.set(zoom.from(value));
			const stored = zoom.stored;
			zoom.set(zoom.from(stored));
			expect(zoom.stored).toBe(stored);
		}
	});
	it("reads the new floor after a resize without rewriting the camera", () => {
		zoom.reset();
		Object.defineProperty(surface, "clientWidth", { value: 1800, configurable: true });
		state.zoom = 0;
		expect(zoom.min).toBe(0);
		expect(zoom.isMin).toBe(true);
		expect(zoom.stored).toBe(0);
		zoom.in();
		expect(zoom.value).toBe(1);
	});
	it("does not invent a finite floor for an unsized viewport", () => {
		Object.defineProperty(surface, "clientWidth", { value: 0, configurable: true });
		expect(zoom.min).toBe(-Infinity);
	});
});

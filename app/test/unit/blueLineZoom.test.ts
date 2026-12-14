import { describe, it, expect } from "vitest";
import {
	calculateZoom,
	keepRate,
	cellKeepRate,
	thinCells,
	spacedFilter,
	spacedZoom,
	sampleGridlines,
} from "@/plugins/generator/engine/blueLineSampler";
import type { Bounds } from "@/types";

const ARGENTINA: Bounds = { west: -73.6, south: -55.1, east: -53.6, north: -21.8 };
const SMALL: Bounds = { west: -58.44, south: -34.64, east: -58.4, north: -34.6 };

describe("blueline tile plan", () => {
	it("a wider axis cap buys a finer zoom for a large region", () => {
		const base = calculateZoom(ARGENTINA, 50);
		const fine = calculateZoom(ARGENTINA, 150);
		expect(fine.zoom).toBeGreaterThan(base.zoom);
		expect(fine.cols).toBeLessThanOrEqual(150);
		expect(fine.rows).toBeLessThanOrEqual(150);
	});

	it("fine pixels thin back to the base zoom's line density", () => {
		const base = calculateZoom(ARGENTINA, 50);
		const fine = calculateZoom(ARGENTINA, 150);
		expect(keepRate(fine.zoom, base.zoom)).toBeCloseTo(2 ** (base.zoom - fine.zoom));
		expect(keepRate(fine.zoom, base.zoom)).toBeLessThan(1);
	});

	it("density keeps the global rate; even flattens dense cells; balanced sits between", () => {
		const quota = 600 * (32 / 256) ** 2;
		expect(cellKeepRate(2_000, 0.25, 0)).toBe(0.25);
		expect(cellKeepRate(2_000, 0.25, 1)).toBeCloseTo(quota / 2_000);
		expect(cellKeepRate(5, 0.25, 1)).toBe(1);
		const balanced = cellKeepRate(2_000, 0.25, 0.5);
		expect(balanced).toBeGreaterThan(cellKeepRate(2_000, 0.25, 1));
		expect(balanced).toBeLessThan(0.25);
		expect(cellKeepRate(0, 0.25, 0.5)).toBe(0);
	});

	it("even mode holds inside a tile: a dense corner is capped, a sparse road is untouched", () => {
		const xs: number[] = [];
		const ys: number[] = [];
		for (let i = 0; i < 1000; i++) {
			xs.push(i % 32);
			ys.push((i / 32) | 0);
		}
		for (let i = 0; i < 5; i++) {
			xs.push(64 + i);
			ys.push(0);
		}
		thinCells(xs, ys, 0, 1, 1);
		const dense = xs.filter((x) => x < 32).length;
		const sparse = xs.filter((x) => x >= 64).length;
		expect(sparse).toBe(5);
		expect(dense).toBeLessThan(60);
		expect(dense).toBeGreaterThan(0);
	});

	it("density mode keeps everything when the global rate is 1", () => {
		const xs = Array.from({ length: 500 }, (_, i) => i % 32);
		const ys = Array.from({ length: 500 }, (_, i) => (i / 32) | 0);
		thinCells(xs, ys, 0, 1, 0);
		expect(xs).toHaveLength(500);
	});

	it("probe density scales the global and even shares, capped at every pixel", () => {
		const quota = 600 * (32 / 256) ** 2;
		expect(cellKeepRate(2_000, 0.25, 0, 2)).toBeCloseTo(0.5);
		expect(cellKeepRate(2_000, 0.25, 0, 4)).toBe(1);
		expect(cellKeepRate(2_000, 0.25, 0, 0.5)).toBeCloseTo(0.125);
		expect(cellKeepRate(2_000, 0.25, 1, 2)).toBeCloseTo((quota * 2) / 2_000);
		expect(cellKeepRate(2_000, 0.25, 1, 8)).toBeCloseTo((quota * 8) / 2_000);
		expect(cellKeepRate(2, 0.25, 1, 0.25)).toBe(1);
		expect(cellKeepRate(2_000, 0.25, 0.5, 4)).toBeGreaterThan(cellKeepRate(2_000, 0.25, 0.5, 1));
		expect(cellKeepRate(0, 0.25, 0.5, 4)).toBe(0);
	});

	it("a high probe density thins fewer pixels while a low one thins more", () => {
		const keepAt = (density: number, roll: number) => {
			const xs = Array.from({ length: 500 }, (_, i) => i % 32);
			const ys = Array.from({ length: 500 }, (_, i) => (i / 32) | 0);
			const random = Math.random;
			Math.random = () => roll;
			try {
				thinCells(xs, ys, 0, 0.25, 0, density);
			} finally {
				Math.random = random;
			}
			return xs.length;
		};
		expect(keepAt(0.5, 0.2)).toBe(0);
		expect(keepAt(1, 0.2)).toBe(500);
		expect(keepAt(2, 0.3)).toBe(500);
	});

	it("a small region already at its finest zoom keeps every pixel", () => {
		const base = calculateZoom(SMALL, 50);
		const fine = calculateZoom(SMALL, 150);
		expect(fine.zoom).toBe(base.zoom);
		expect(keepRate(fine.zoom, base.zoom)).toBe(1);
	});

	it("uses finer coverage tiles for a shorter spacing distance", () => {
		expect(spacedZoom(ARGENTINA, 100, 16)).toBeGreaterThan(spacedZoom(ARGENTINA, 1_000, 16));
		expect(spacedZoom(ARGENTINA, 1_000, 5)).toBe(5);
	});

	it("keeps scanline crossings at the requested cadence", () => {
		const keyScale = 2 ** 24;
		const zoom = 10;
		const x = 1_000;
		const equatorY = 512 * 256;
		const pixels = new Set<number>();
		for (let y = equatorY; y < equatorY + 300; y++) pixels.add(x * keyScale + y);

		const points = sampleGridlines(pixels, zoom, 1_000);

		expect(points.length).toBeGreaterThanOrEqual(40);
		expect(points.length).toBeLessThanOrEqual(50);
	});

	it("suppresses nearby points across the antimeridian and at high latitude", () => {
		const take = spacedFilter(1_000);

		expect(take([{ lat: 0, lng: 179.999 }])).toHaveLength(1);
		expect(take([{ lat: 0, lng: -179.999 }])).toHaveLength(0);
		expect(take([{ lat: 85, lng: 0 }])).toHaveLength(1);
		expect(take([{ lat: 85, lng: 0.05 }])).toHaveLength(0);
	});
});

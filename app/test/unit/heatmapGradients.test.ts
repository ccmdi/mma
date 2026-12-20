import { beforeAll, describe, it, expect, vi } from "vitest";
import {
	GRADIENTS,
	colorAt,
	evenStops,
	gradientCss,
	setStopColor,
	type Gradient,
	type GradientStop,
} from "@/lib/util/gradient";
import type { RGB } from "@/bindings.gen";

type Carried = typeof import("../../../plugins/heatmap/src/gradients");
let heatmap: Carried;

beforeAll(async () => {
	vi.stubGlobal("MMA", { evenStops });
	heatmap = await import("../../../plugins/heatmap/src/gradients");
});

const blackWhite: GradientStop[] = [
	{ color: [0, 0, 0], pos: 0 },
	{ color: [255, 255, 255], pos: 1 },
];

describe("built-in gradients", () => {
	it("have unique ids and run evenly from start to end", () => {
		expect(new Set(GRADIENTS.map((g) => g.id)).size).toBe(GRADIENTS.length);
		for (const g of GRADIENTS) {
			expect(g.stops[0].pos).toBe(0);
			expect(g.stops.at(-1)!.pos).toBe(1);
		}
	});

	it("include the one heatmap layers start on", () => {
		expect(GRADIENTS.some((g) => g.id === heatmap.DEFAULT_GRADIENT_ID)).toBe(true);
	});
});

describe("a gradient a map carries", () => {
	const stored = (stops: unknown) => ({ id: "g", name: "g", stops }) as Gradient;

	it("spreads 1.1's bare colour list evenly", () => {
		const legacy: RGB[] = [
			[0, 0, 0],
			[10, 10, 10],
			[255, 255, 255],
		];
		expect(heatmap.normalizeGradient(stored(legacy)).stops).toEqual([
			{ color: [0, 0, 0], pos: 0 },
			{ color: [10, 10, 10], pos: 0.5 },
			{ color: [255, 255, 255], pos: 1 },
		]);
	});

	it("keeps positional stops, sorted and clamped", () => {
		const raw = [
			{ color: [1, 1, 1], pos: 2 },
			{ color: [2, 2, 2], pos: -1 },
		];
		expect(heatmap.normalizeGradient(stored(raw)).stops).toEqual([
			{ color: [2, 2, 2], pos: 0 },
			{ color: [1, 1, 1], pos: 1 },
		]);
	});

	it("survives junk", () => {
		expect(heatmap.normalizeGradient(stored(undefined)).stops).toEqual([]);
		expect(heatmap.normalizeGradient(stored([])).stops).toEqual([]);
	});
});

describe("colorAt", () => {
	it("clamps outside the ramp", () => {
		expect(colorAt(blackWhite, -1)).toEqual([0, 0, 0]);
		expect(colorAt(blackWhite, 2)).toEqual([255, 255, 255]);
	});

	it("respects stop positions rather than even spacing", () => {
		const skewed: GradientStop[] = [
			{ color: [0, 0, 0], pos: 0 },
			{ color: [255, 255, 255], pos: 0.25 },
		];
		expect(colorAt(skewed, 0.125)).toEqual([128, 128, 128]);
		expect(colorAt(skewed, 0.5)).toEqual([255, 255, 255]);
	});

	it("handles coincident stops as a hard edge", () => {
		const hard: GradientStop[] = [
			{ color: [0, 0, 0], pos: 0 },
			{ color: [0, 0, 0], pos: 0.5 },
			{ color: [255, 255, 255], pos: 0.5 },
			{ color: [255, 255, 255], pos: 1 },
		];
		expect(colorAt(hard, 0.49)).toEqual([0, 0, 0]);
		expect(colorAt(hard, 0.51)).toEqual([255, 255, 255]);
	});
});

describe("gradientCss", () => {
	it("places each stop at its own position", () => {
		expect(
			gradientCss([
				{ color: [0, 0, 0], pos: 0 },
				{ color: [255, 0, 0], pos: 0.25 },
			]),
		).toBe("linear-gradient(to right, rgb(0, 0, 0) 0%, rgb(255, 0, 0) 25%)");
	});

	it("renders a single stop flat and an empty ramp transparent", () => {
		expect(gradientCss([{ color: [1, 2, 3], pos: 0 }])).toBe("rgb(1, 2, 3)");
		expect(gradientCss([])).toBe("transparent");
	});
});

describe("setStopColor", () => {
	it("replaces one colour and keeps positions", () => {
		expect(setStopColor(blackWhite, 1, [9, 9, 9])).toEqual([
			{ color: [0, 0, 0], pos: 0 },
			{ color: [9, 9, 9], pos: 1 },
		]);
	});
});

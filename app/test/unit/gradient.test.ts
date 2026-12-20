import { createFieldDef } from "@/types";
import { describe, it, expect } from "vitest";
import { isNumericField, fieldScale, colorPartition } from "@/plugins/gradient/gradientMath";
import {
	addStopAt,
	colorAt,
	evenStops,
	gradientSpread,
	moveStop,
	removeStop,
	reverseStops,
} from "@/lib/util/gradient";

import type { KeySpec, PartitionBucket } from "@/bindings.gen";

describe("colorAt between two colors", () => {
	it("t=0 returns first color", () => {
		expect(
			colorAt(
				evenStops([
					[10, 20, 30],
					[200, 100, 50],
				]),
				0,
			),
		).toEqual([10, 20, 30]);
	});

	it("t=1 returns second color", () => {
		expect(
			colorAt(
				evenStops([
					[10, 20, 30],
					[200, 100, 50],
				]),
				1,
			),
		).toEqual([200, 100, 50]);
	});

	it("t=0.5 returns midpoint", () => {
		expect(
			colorAt(
				evenStops([
					[0, 0, 0],
					[100, 100, 100],
				]),
				0.5,
			),
		).toEqual([50, 50, 50]);
	});

	it("t=0.25 returns quarter point", () => {
		expect(
			colorAt(
				evenStops([
					[0, 0, 0],
					[100, 200, 40],
				]),
				0.25,
			),
		).toEqual([25, 50, 10]);
	});

	it("rounds to integers", () => {
		expect(
			colorAt(
				evenStops([
					[0, 0, 0],
					[1, 1, 1],
				]),
				0.5,
			),
		).toEqual([1, 1, 1]);
		expect(
			colorAt(
				evenStops([
					[0, 0, 0],
					[3, 3, 3],
				]),
				0.5,
			),
		).toEqual([2, 2, 2]);
	});

	it("identical colors return same", () => {
		expect(
			colorAt(
				evenStops([
					[42, 99, 200],
					[42, 99, 200],
				]),
				0.7,
			),
		).toEqual([42, 99, 200]);
	});

	it("handles negative channel interpolation", () => {
		expect(
			colorAt(
				evenStops([
					[200, 200, 200],
					[0, 0, 0],
				]),
				0.5,
			),
		).toEqual([100, 100, 100]);
	});
});

describe("colorAt", () => {
	const twoStops: [number, number, number][] = [
		[0, 0, 0],
		[255, 255, 255],
	];

	const threeStops: [number, number, number][] = [
		[255, 0, 0],
		[0, 255, 0],
		[0, 0, 255],
	];

	it("t=0 returns first stop", () => {
		expect(colorAt(evenStops(twoStops), 0)).toEqual([0, 0, 0]);
	});

	it("t=1 returns last stop", () => {
		expect(colorAt(evenStops(twoStops), 1)).toEqual([255, 255, 255]);
	});

	it("t<0 clamps to first stop", () => {
		expect(colorAt(evenStops(twoStops), -0.5)).toEqual([0, 0, 0]);
	});

	it("t>1 clamps to last stop", () => {
		expect(colorAt(evenStops(twoStops), 1.5)).toEqual([255, 255, 255]);
	});

	it("t=0.5 with 2 stops returns midpoint", () => {
		expect(colorAt(evenStops(twoStops), 0.5)).toEqual([128, 128, 128]);
	});

	it("3 stops: t=0 first, t=0.5 second, t=1 third", () => {
		expect(colorAt(evenStops(threeStops), 0)).toEqual([255, 0, 0]);
		expect(colorAt(evenStops(threeStops), 0.5)).toEqual([0, 255, 0]);
		expect(colorAt(evenStops(threeStops), 1)).toEqual([0, 0, 255]);
	});

	it("3 stops: t=0.25 midpoint of first two", () => {
		expect(colorAt(evenStops(threeStops), 0.25)).toEqual([128, 128, 0]);
	});

	it("5 stops at segment boundaries", () => {
		const fiveStops: [number, number, number][] = [
			[10, 0, 0],
			[20, 0, 0],
			[30, 0, 0],
			[40, 0, 0],
			[50, 0, 0],
		];
		expect(colorAt(evenStops(fiveStops), 0)).toEqual([10, 0, 0]);
		expect(colorAt(evenStops(fiveStops), 0.25)).toEqual([20, 0, 0]);
		expect(colorAt(evenStops(fiveStops), 0.5)).toEqual([30, 0, 0]);
		expect(colorAt(evenStops(fiveStops), 0.75)).toEqual([40, 0, 0]);
		expect(colorAt(evenStops(fiveStops), 1)).toEqual([50, 0, 0]);
	});

	it("single stop returns it for any t", () => {
		const oneStop: [number, number, number][] = [[42, 42, 42]];
		expect(colorAt(evenStops(oneStop), 0)).toEqual([42, 42, 42]);
		expect(colorAt(evenStops(oneStop), 1)).toEqual([42, 42, 42]);
	});
});

describe("gradientSpread", () => {
	const stops: [number, number, number][] = [
		[0, 0, 0],
		[200, 100, 0],
	];

	it("runs from the first stop to the last in even steps", () => {
		expect(gradientSpread(evenStops(stops), 5)).toEqual([
			[0, 0, 0],
			[50, 25, 0],
			[100, 50, 0],
			[150, 75, 0],
			[200, 100, 0],
		]);
	});

	it("puts a single color at the middle", () => {
		expect(gradientSpread(evenStops(stops), 1)).toEqual([[100, 50, 0]]);
	});

	it("gives nothing for no items", () => {
		expect(gradientSpread(evenStops(stops), 0)).toEqual([]);
	});
});

describe("editing stops", () => {
	const stops = evenStops([
		[0, 0, 0],
		[100, 100, 100],
		[200, 200, 200],
	]);

	it("keeps stops in order when one is dragged past another", () => {
		const moved = moveStop(stops, 0, 0.75);
		expect(moved.stops.map((s) => s.pos)).toEqual([0.5, 0.75, 1]);
		expect(moved.index).toBe(1);
	});

	it("adds a stop in the color the gradient already has there", () => {
		const added = addStopAt(stops, 0.25);
		expect(added.stops[added.index]).toEqual({ color: [50, 50, 50], pos: 0.25 });
	});

	it("never drops below two stops", () => {
		const two = removeStop(stops, 1);
		expect(two).toHaveLength(2);
		expect(removeStop(two, 0)).toBe(two);
	});

	it("reverses positions and order together", () => {
		const uneven = [
			{ color: [1, 1, 1] as [number, number, number], pos: 0 },
			{ color: [2, 2, 2] as [number, number, number], pos: 0.2 },
		];
		expect(reverseStops(uneven)).toEqual([
			{ color: [2, 2, 2], pos: 0.8 },
			{ color: [1, 1, 1], pos: 1 },
		]);
	});
});

describe("isNumericField", () => {
	it("undefined returns false", () => {
		expect(isNumericField(undefined)).toBe(false);
	});

	it("number type returns true", () => {
		expect(isNumericField(createFieldDef("number"))).toBe(true);
	});

	it("date type returns true", () => {
		expect(isNumericField(createFieldDef("date"))).toBe(true);
	});

	it("string type returns false", () => {
		expect(isNumericField(createFieldDef("string"))).toBe(false);
	});

	it("enum type returns false", () => {
		expect(isNumericField(createFieldDef("enum"))).toBe(false);
	});

	it("month type returns false", () => {
		expect(isNumericField(createFieldDef("month"))).toBe(false);
	});
});

describe("fieldScale", () => {
	it("maps months to an ordinal month count (proportional to time)", () => {
		const jan2010 = fieldScale("2010-01", "month")!;
		const jan2011 = fieldScale("2011-01", "month")!;
		const jul2010 = fieldScale("2010-07", "month")!;
		expect(jan2011 - jan2010).toBe(12);
		expect(jul2010 - jan2010).toBe(6);
	});

	it("parses numeric strings to their value", () => {
		expect(fieldScale("80", "string")).toBe(80);
		expect(fieldScale("300", "string")).toBe(300);
	});

	it("returns null for non-numeric categories", () => {
		expect(fieldScale("gen4", "enum")).toBeNull();
		expect(fieldScale("", "string")).toBeNull();
		expect(fieldScale("2010-XX", "month")).toBeNull();
	});
});

describe("colorPartition", () => {
	const VALUE_SPEC: KeySpec = { kind: "value" };
	const stops: [number, number, number][] = [
		[0, 0, 0],
		[255, 255, 255],
	];
	const numericBins: PartitionBucket[] = [
		{ key: "0–50", ids: [1, 2], bin: [0, 50] },
		{ key: "50–100", ids: [3], bin: [50, 100] },
	];

	it("skips the empty bins the pivot keeps, so no selection selects nothing", () => {
		const withGap: PartitionBucket[] = [
			{ key: "0–50", ids: [1, 2], bin: [0, 50] },
			{ key: "50–100", ids: [], bin: [50, 100] },
			{ key: "100–150", ids: [3], bin: [100, 150] },
		];
		const sels = colorPartition(withGap, {
			fieldKey: "altitude",
			fieldType: "number",
			spec: VALUE_SPEC,
			stops: evenStops(stops),
			narrowed: false,
			ordinal: true,
			eqFilter: false,
		});
		expect(sels).toHaveLength(2);
		expect(sels[0].color).toEqual([0, 0, 0]);
		expect(sels[1].color).toEqual([255, 255, 255]);
	});

	it("whole-map numeric bins emit live Filter `between` selections", () => {
		const sels = colorPartition(numericBins, {
			fieldKey: "altitude",
			fieldType: "number",
			spec: VALUE_SPEC,
			stops: evenStops(stops),
			narrowed: false,
			ordinal: true,
			eqFilter: false,
		});
		expect(sels.every((s) => s.selector.type === "Filter")).toBe(true);
		expect(sels.map((s) => s.selector)).toEqual(
			numericBins.map((g) => ({
				type: "Filter",
				field: "altitude",
				test: { op: "between", lo: g.bin![0], hi: g.bin![1] },
			})),
		);
	});

	it("narrowed numeric bins emit static Locations selections keyed by their id list", () => {
		const sels = colorPartition(numericBins, {
			fieldKey: "altitude",
			fieldType: "number",
			spec: VALUE_SPEC,
			stops: evenStops(stops),
			narrowed: true,
			ordinal: true,
			eqFilter: false,
		});
		expect(sels.every((s) => s.selector.type === "Locations")).toBe(true);
		const ids = sels.flatMap((s) => (s.selector.type === "Locations" ? s.selector.locations : []));
		expect(ids.sort()).toEqual([1, 2, 3]);
		const first = sels[0];
		if (first.selector.type === "Locations") {
			expect(first.selector.locations).toEqual(numericBins[0].ids);
			// carries the group key as its name, so it isn't a generic "Selection"
			expect(first.selector.name).toBe("0–50");
		}
	});

	it("whole-map value groups emit live Filter `eq` selections", () => {
		const groups: PartitionBucket[] = [
			{ key: "a", ids: [1, 3], bin: null },
			{ key: "b", ids: [2], bin: null },
		];
		const sels = colorPartition(groups, {
			fieldKey: "tag",
			fieldType: "string",
			spec: VALUE_SPEC,
			stops: evenStops(stops),
			narrowed: false,
			ordinal: false,
			eqFilter: true,
		});
		expect(sels.every((s) => s.selector.type === "Filter")).toBe(true);
		expect(sels.map((s) => s.selector)).toEqual(
			["a", "b"].map((value) => ({ type: "Filter", field: "tag", test: { op: "eq", value } })),
		);
	});

	it("whole-map projection groups (no eqFilter, no bin) fall back to static Locations", () => {
		const groups: PartitionBucket[] = [
			{ key: "2020-01-01", ids: [1, 2], bin: null },
			{ key: "2020-01-02", ids: [3], bin: null },
		];
		const sels = colorPartition(groups, {
			fieldKey: "datetime",
			fieldType: "date",
			spec: VALUE_SPEC,
			stops: evenStops(stops),
			narrowed: false,
			ordinal: false,
			eqFilter: false,
		});
		expect(sels.every((s) => s.selector.type === "Locations")).toBe(true);
	});

	it("empty groups yield no selections", () => {
		expect(
			colorPartition([], {
				fieldKey: "x",
				fieldType: "number",
				spec: VALUE_SPEC,
				stops: evenStops(stops),
				narrowed: true,
				ordinal: true,
				eqFilter: false,
			}),
		).toEqual([]);
	});
});

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { Update } from "@/types/util";

describe("Update", () => {
	it("preserves values under identity transformations", () => {
		fc.assert(
			fc.property(fc.integer(), (value) => {
				expect(Update.apply(value, (current) => current)).toBe(value);
			}),
		);
	});
	it("applies scalar transformations in order", () => {
		fc.assert(
			fc.property(fc.integer({ min: -1000, max: 1000 }), (value) => {
				expect(
					Update.apply(
						Update.apply(value, (n) => n + 1),
						(n) => n * 2,
					),
				).toBe((value + 1) * 2);
			}),
		);
	});
	it("merges object patches without changing the original", () => {
		fc.assert(
			fc.property(fc.integer(), fc.integer(), (a, b) => {
				const value = Object.freeze({ a, b });
				expect(Update.apply(value, (current) => current)).toBe(value);
				expect(Update.apply(value, { a: b })).toEqual({ a: b, b });
				expect(Update.apply(value, (current) => ({ b: current.a }))).toEqual({ a, b: a });
				expect(value).toEqual({ a, b });
			}),
		);
	});
});

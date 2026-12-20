import { describe, it, expect } from "vitest";
import { mapDataFilters } from "@/lib/util/tauri";

describe("mapDataFilters", () => {
	it("offers the map data extensions first, then every file", () => {
		expect(mapDataFilters("json", "csv")).toEqual([
			{ name: "Map data", extensions: ["json", "csv"] },
			{ name: "All files", extensions: ["*"] },
		]);
	});
});

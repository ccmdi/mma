// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import "@/store/commandDefs";
import { getCommand } from "@/store/commands";
import { getLocal } from "@/lib/hooks/useLocalStorage";
import { MAP_EMBED_PREFS, MAP_TYPES, MARKER_STYLES } from "@/store/mapEmbedPrefs";

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());

const run = (id: string) => getCommand(id)!.execute();

describe("map display commands", () => {
	it("cycle marker style steps through every style and wraps", () => {
		const seen = MARKER_STYLES.map(() => {
			run("cycle-marker-style");
			return getLocal(MAP_EMBED_PREFS).markerStyle;
		});
		expect(seen).toEqual([...MARKER_STYLES.slice(1), MARKER_STYLES[0]]);
	});

	it("previous and next basemap step both ways and wrap", () => {
		run("basemapPrev");
		expect(getLocal(MAP_EMBED_PREFS).mapType).toBe(MAP_TYPES.at(-1));
		run("basemapNext");
		expect(getLocal(MAP_EMBED_PREFS).mapType).toBe(MAP_TYPES[0]);
	});
});

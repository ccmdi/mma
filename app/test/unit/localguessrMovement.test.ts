// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const key = "mma_plugin:localguessr";

function saved(movementMode: string) {
	const config = {
		movementMode,
		roundMode: "classic",
		rounds: 1,
		timerMode: "off",
		timeLimit: 60,
		streakMode: "off",
	};
	const location = { id: 7, lat: 1, lng: 2, heading: 90, pitch: 5, zoom: 0, panoId: "pano" };
	return {
		config,
		savedGames: [
			{
				config,
				mapId: "map",
				mapName: "Map",
				maxError: 185,
				locations: [location],
				index: 0,
				results: [],
				streak: 0,
				startedAt: 1,
				roundStartedAt: 2,
			},
		],
		history: [
			{
				config,
				mapId: "map",
				mapName: "Map",
				maxError: 185,
				startedAt: 1,
				finishedAt: 2,
				rounds: [{ location, guess: null, elapsedMs: 100 }],
			},
		],
		showTags: true,
		note: "noMove",
	};
}

beforeEach(() => {
	vi.resetModules();
	localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

describe("LocalGuessr movement saves", () => {
	it.each(["noMove", "no-move", "moving", "nmpz"])(
		"reads %s through the shared storage boundary",
		async (mode) => {
			const original = saved(mode);
			localStorage.setItem(key, JSON.stringify(original));
			const { pluginSetting, reloadStorage } = await import("@/plugins/pluginStorage");
			const { DEFAULT_CONFIG } = await import("@/plugins/localguessr/game");
			const { getSavedGames, getHistory } = await import("@/plugins/localguessr/storage");
			const config = pluginSetting("localguessr", "config", DEFAULT_CONFIG);
			const expected = saved(mode === "noMove" ? "no-move" : mode);
			expect(config.get()).toEqual(expected.config);
			expect(getSavedGames("map")).toEqual(expected.savedGames);
			expect(getHistory(null)).toEqual(expected.history);
			expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected);
			const write = vi.spyOn(Storage.prototype, "setItem");
			reloadStorage("localguessr");
			expect(config.get()).toEqual(expected.config);
			expect(write).not.toHaveBeenCalled();
			config.set({ ...config.get(), movementMode: "no-move" });
			expect(JSON.parse(localStorage.getItem(key)!).config.movementMode).toBe("no-move");
		},
	);
	it("leaves missing and unrelated plugin values alone", async () => {
		const original = { showTags: true, savedGames: [null, { config: null }], history: "unrelated" };
		localStorage.setItem(key, JSON.stringify(original));
		localStorage.setItem("mma_plugin:other", JSON.stringify(saved("noMove")));
		const { storage } = await import("@/plugins/pluginStorage");
		expect(storage("localguessr").get("showTags")).toBe(true);
		expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
		expect(storage("other").get("config")).toEqual(saved("noMove").config);
	});
});

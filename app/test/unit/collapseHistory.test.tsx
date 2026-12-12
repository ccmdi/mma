// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act } from "react";
import { mountAsync } from "./fixtures/harness";
import { Maps } from "@/store/maps";
import { getJobs } from "@/lib/jobs";
import type { MapFootprint, MapMeta } from "@/bindings.gen";

const disk = vi.hoisted(() => ({
	maps: [] as unknown[],
	footprints: [] as unknown[],
	collapsed: [] as string[],
}));
vi.mock("@/lib/commands", async () =>
	(await import("./fixtures/mocks")).cmdProxy({
		storeListMaps: async () => disk.maps,
		storeMapFootprints: async () => disk.footprints,
		storeCollapseHistory: async (...args: unknown[]) => {
			disk.collapsed.push(args[0] as string);
			return 1024;
		},
	}),
);
vi.mock("@tauri-apps/api/event", () => ({ emit: async () => {}, listen: async () => () => {} }));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());

import { CollapseHistory } from "@/components/dialogs/CollapseHistory";

const meta = (id: string, name: string) => ({ id, name }) as MapMeta;
const footprint = (mapId: string, bytes: number, commits: number, frees = 0): MapFootprint => ({
	mapId,
	bytes,
	commits,
	frees,
});

const rows = () =>
	[...document.querySelectorAll(".modal tbody tr")].map(
		(row) => row.querySelector(".choice__text")?.textContent,
	);
const tick = (name: string) =>
	act(() =>
		[...document.querySelectorAll<HTMLLabelElement>(".modal tbody label")]
			.find((label) => label.textContent === name)!
			.querySelector("input")!
			.click(),
	);
const primary = () =>
	[...document.querySelectorAll<HTMLButtonElement>(".modal__actions button")].at(-1)!;

beforeEach(async () => {
	disk.maps = [meta("a", "Alpha"), meta("b", "Bravo"), meta("c", "Charlie")];
	disk.footprints = [
		footprint("b", 900, 3, 300 * 1024),
		footprint("deleted", 800, 5),
		footprint("a", 500, 2, 100 * 1024),
		footprint("c", 400, 1),
	];
	disk.collapsed = [];
	await Maps.reload();
});

describe("the compress data storage dialog", () => {
	it("lists the maps with older versions in the order their size gives them", async () => {
		await mountAsync(<CollapseHistory open onOpenChange={() => {}} />);
		expect(rows()).toEqual(["Bravo", "Alpha"]);
		expect(primary().disabled).toBe(true);
	});

	it("says roughly how much each map saves, and the ticked maps together", async () => {
		await mountAsync(<CollapseHistory open onOpenChange={() => {}} />);
		const saves = () =>
			[...document.querySelectorAll(".modal tbody tr")].map(
				(row) => row.lastElementChild?.textContent,
			);
		const total = () => document.querySelector(".modal__actions-start")?.textContent;
		expect(saves()).toEqual(["~300.0 KB", "~100.0 KB"]);
		expect(total()).toBeUndefined();

		tick("Alpha");
		expect(total()).toBe("Saves ~100.0 KB");
		tick("Bravo");
		expect(total()).toBe("Saves ~400.0 KB");
	});

	it("compresses the ticked maps largest first, then closes", async () => {
		const onOpenChange = vi.fn();
		await mountAsync(<CollapseHistory open onOpenChange={onOpenChange} />);
		tick("Alpha");
		tick("Bravo");
		expect(primary().textContent).toBe("Compress 2 maps");

		await act(async () => primary().click());

		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(disk.collapsed).toEqual(["b", "a"]);
		expect(getJobs()).toHaveLength(0);
	});

	it("has nothing to compress when no map has older versions", async () => {
		disk.footprints = [footprint("c", 400, 1)];
		await mountAsync(<CollapseHistory open onOpenChange={() => {}} />);
		expect(document.querySelector(".modal")?.textContent).toContain("Nothing to compress.");
		expect(rows()).toEqual([]);
	});

	it("leaves a map that was ticked twice alone", async () => {
		await mountAsync(<CollapseHistory open onOpenChange={() => {}} />);
		tick("Alpha");
		tick("Alpha");
		tick("Bravo");
		await act(async () => primary().click());
		expect(disk.collapsed).toEqual(["b"]);
	});
});

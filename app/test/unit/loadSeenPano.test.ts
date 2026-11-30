// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createLocation } from "@/types";
import type { PanoViewer } from "@/lib/sv/pano";

const active = { ...createLocation({ lat: 1, lng: 2, panoId: null }), id: 7 };

vi.mock("@/lib/commands", () => ({ cmd: {} }));
vi.mock("@/store/settings", () => ({ getSettings: () => ({}) }));
vi.mock("@/store/query", () => ({
	Query: {
		read: async () => [active],
	},
}));
vi.mock("@/store/location", () => ({
	Location: {
		add: vi.fn(),
	},
}));
vi.mock("@/store/editor", () => ({
	Editor: {
		get: () => ({ open: { location: active } }),
		open: vi.fn(),
	},
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
import { Seen } from "@/lib/seen/seen";

describe("Seen.loadPano", () => {
	it.each([
		[0, -0.75],
		[1, 1],
		[-0.5, -0.5],
	])("opens stored zoom %s as live zoom %s", async (stored, live) => {
		const jump = vi.fn();
		const from = vi.fn((zoom: number) => (zoom === 0 ? -0.75 : zoom));
		const viewer = { exists: true, jump, zoom: { from } } as unknown as PanoViewer;
		await Seen.loadPano(
			{
				locationId: 7,
				panoId: null,
				lat: 1,
				lng: 2,
				heading: 90,
				pitch: 5,
				zoom: stored,
				countryCode: null,
			},
			viewer,
		);
		expect(from).toHaveBeenCalledWith(stored);
		expect(jump).toHaveBeenCalledWith({ lat: 1, lng: 2 }, { heading: 90, pitch: 5, zoom: live });
	});
});

describe("Seen.onMap", () => {
	it("finds an entry's location only while that location still shows the entry's pano", async () => {
		expect(
			await Seen.onMap([
				{ locationId: 7, panoId: null },
				{ locationId: 7, panoId: "moved" },
				{ locationId: null, panoId: null },
			]),
		).toEqual([active, null, null]);
	});
});

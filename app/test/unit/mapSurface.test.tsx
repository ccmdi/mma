// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "./fixtures/harness";
import type { MapHost } from "@/lib/map/mapHost";

const h = vi.hoisted(() => ({
	tip: true,
	heading: 0,
	listeners: new Map<string, Set<() => void>>(),
	build: vi.fn(),
	paint: vi.fn(),
}));
vi.mock("@/lib/sv/pano", () => ({
	Pano: {
		trail: [],
		camera: {
			get orientation() {
				return { heading: h.heading, pitch: 0 };
			},
		},
		on: (event: string, fn: () => void) => {
			const listeners = h.listeners.get(event) ?? new Set();
			listeners.add(fn);
			h.listeners.set(event, listeners);
			return () => listeners.delete(fn);
		},
	},
}));
vi.mock("@/lib/render/buildSceneLayers", () => ({ buildSceneLayers: h.build }));
vi.mock("@/lib/render/scene", () => ({ Scene: { get: () => ({}) } }));
vi.mock("@/store/settings", () => ({ useSetting: () => true, getSettings: () => ({}) }));
vi.mock("@/lib/geo/scoring", () => ({ useScoreMaxError: () => 0 }));
vi.mock("@/lib/map/mapClick", () => ({ handleMapClick: vi.fn(), handleMapHover: vi.fn() }));
vi.mock("@/lib/hooks/useHotkey", () => ({ useHotkey: vi.fn() }));
vi.mock("@/lib/util/hotkeys", () => ({ useBinding: vi.fn() }));
vi.mock("@/lib/hooks/useMapKeyboardNav", () => ({ useMapKeyboardNav: vi.fn() }));
vi.mock("@/store/editor", () => ({ Editor: { get: () => ({}) } }));
vi.mock("@/lib/review/review", () => ({ Review: { session: () => null } }));

import { useMapSurface } from "@/lib/render/useMapSurface";
import { DEFAULT_PREFS } from "@/store/mapEmbedPrefs";

const host = {
	createDeckOverlay: () => ({ setProps: h.paint, finalize: vi.fn() }),
} as unknown as MapHost;

function Surface({ markerSize = 1 }: { markerSize?: number }) {
	useMapSurface(host, { prefs: { ...DEFAULT_PREFS, markerSize } });
	return null;
}

function emit(event: string) {
	act(() => {
		for (const fn of h.listeners.get(event) ?? []) fn();
	});
}
function advance(ms: number) {
	act(() => {
		vi.advanceTimersByTime(ms);
	});
}
function open() {
	const mounted = mount(<Surface />);
	h.build.mockClear();
	h.paint.mockClear();
	return mounted;
}

beforeEach(() => {
	vi.useFakeTimers();
	h.tip = true;
	h.heading = 0;
	h.listeners.clear();
	h.build.mockReset().mockImplementation(() => (h.tip ? [{ id: "sv-trail-position" }] : []));
	h.paint.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("map panorama camera updates", () => {
	it("waits for 200 ms of quiet, then rebuilds once with the latest camera heading", () => {
		open();
		for (let frame = 0; frame < 30; frame++) {
			h.heading = frame;
			emit("pov_changed");
			advance(16);
		}
		advance(183);
		expect(h.build).not.toHaveBeenCalled();
		advance(20);
		expect(h.build).toHaveBeenCalledOnce();
		expect(h.build.mock.calls[0][1].heading).toBe(29);
		expect(h.paint).toHaveBeenCalledOnce();
	});
	it("does no camera-triggered map work when there is no rendered trail tip", () => {
		h.tip = false;
		open();
		for (let frame = 0; frame < 30; frame++) {
			emit("pov_changed");
			advance(16);
		}
		advance(1000);
		expect(h.build).not.toHaveBeenCalled();
		expect(h.paint).not.toHaveBeenCalled();
	});
	it("rechecks visibility when a pending camera update settles", () => {
		const mounted = open();
		emit("pov_changed");
		h.tip = false;
		act(() => mounted.root.render(<Surface markerSize={2} />));
		h.build.mockClear();
		h.paint.mockClear();
		advance(300);
		expect(h.build).not.toHaveBeenCalled();
		expect(h.paint).not.toHaveBeenCalled();
	});
	it("repaints navigation immediately and cancels a redundant pending camera update", () => {
		open();
		emit("pov_changed");
		advance(100);
		emit("trail_changed");
		advance(20);
		expect(h.build).toHaveBeenCalledOnce();
		advance(300);
		expect(h.build).toHaveBeenCalledOnce();
	});
	it("drops pending camera updates and subscriptions on unmount", () => {
		const mounted = open();
		emit("pov_changed");
		mounted.unmount();
		emit("pov_changed");
		advance(300);
		expect(h.build).not.toHaveBeenCalled();
		expect(h.paint).not.toHaveBeenCalled();
	});
});

// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@/lib/events";

const mocks = vi.hoisted(() => ({
	lock: null as { heading: number; pitch: number; zoom: number } | null,
	settings: {
		showScreenshotButton: false,
		showFullscreenButton: false,
		showJumpButtons: true,
		showCompass: false,
		showCompassTape: true,
		showZoom: false,
		showReturnToSpawn: false,
		showMapLinks: false,
		showCoordinateDisplay: false,
		showPanoMetadata: false,
		defaultMovementMode: "moving",
	},
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/settings", () => ({
	useSettings: () => mocks.settings,
	getSettings: () => ({ units: "metric" }),
}));
vi.mock("@/lib/util/hotkeys", () => ({ useBinding: () => "v" }));
vi.mock("@/lib/hooks/useHotkey", () => ({ useHotkeyRef: () => ({ current: null }) }));
vi.mock("@/lib/hooks/usePano", async () => {
	const { emit } = await import("@/lib/events");
	const viewer = {
		jumpAhead: async () => false,
		camera: {
			orientation: { heading: 0, pitch: 0 },
			lock: {
				get value() {
					return mocks.lock;
				},
				toggle: async () => {
					mocks.lock = mocks.lock ? null : { heading: 90, pitch: -5, zoom: 1 };
					emit("viewport-lock:changed");
					return mocks.lock !== null;
				},
			},
		},
	};
	return {
		usePano: () => viewer,
		usePanoEvent: (_event: string, handler: () => void) => useEffect(handler),
	};
});
vi.mock("@/store/editor", () => ({
	Editor: { use: (select: (state: { open: null }) => unknown) => select({ open: null }) },
}));
vi.mock("@/lib/sv/opensv", () => ({ google: { maps: {} } }));

import { PanoControls } from "@/components/editor/location/PanoControls";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const unlockButton = () => container.querySelector<HTMLButtonElement>('[aria-label="Unlock view"]');

beforeEach(() => {
	mocks.lock = null;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() =>
		root.render(
			<PanoControls isFullscreen={false} onFullscreen={vi.fn()} onReturnToSpawn={vi.fn()} />,
		),
	);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("the view lock control", () => {
	it("shows only while the view is held, with what it holds", () => {
		expect(unlockButton()).toBeNull();

		act(() => {
			mocks.lock = { heading: -178.3, pitch: -38.3, zoom: 2.3 };
			emit("viewport-lock:changed");
		});
		expect(unlockButton()?.dataset.tooltip).toBe(
			"Unlock view (V): heading -178.3°, pitch -38.3°, zoom 2.3",
		);
	});

	it("unlocks the view when clicked, and goes away", async () => {
		act(() => {
			mocks.lock = { heading: 90, pitch: -5, zoom: 1 };
			emit("viewport-lock:changed");
		});

		await act(async () => unlockButton()!.click());
		expect(mocks.lock).toBeNull();
		expect(unlockButton()).toBeNull();
	});
});

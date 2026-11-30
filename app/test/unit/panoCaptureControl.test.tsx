// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	snapshot: vi.fn(),
	location: null as { heading: number; pitch: number; zoom: number } | null,
	zoom: { value: 1, isMin: false },
	render: vi.fn(),
	toBlob: vi.fn(),
	download: vi.fn(),
	copyImage: vi.fn(),
	toast: vi.fn(),
	settings: {
		showScreenshotButton: true,
		showFullscreenButton: false,
		showJumpButtons: false,
		showCompass: false,
		showCompassTape: false,
		showZoom: false,
		showReturnToSpawn: false,
		showMapLinks: false,
		showCoordinateDisplay: false,
		showPanoMetadata: false,
		defaultMovementMode: "moving",
	},
}));

vi.mock("@/lib/sv/panoCapture", () => ({
	renderPanoView: mocks.render,
}));
vi.mock("@/lib/util/image", () => ({ canvasToBlob: mocks.toBlob }));
vi.mock("@/lib/util/util", () => ({
	copyImageToClipboard: mocks.copyImage,
	schemeBase: () => "",
}));
vi.mock("@/lib/util/download", () => ({ downloadBlob: mocks.download }));
vi.mock("@/lib/util/toast", () => ({ toast: mocks.toast }));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/settings", () => ({
	useSettings: () => mocks.settings,
	getSettings: () => ({ units: "metric" }),
}));
vi.mock("@/lib/util/hotkeys", () => ({ useBinding: () => "f" }));
vi.mock("@/lib/hooks/useHotkey", () => ({ useHotkeyRef: () => ({ current: null }) }));
vi.mock("@/lib/hooks/usePano", () => {
	const viewer = {
		snapshot: mocks.snapshot,
		jumpAhead: async () => false,
		camera: { orientation: { heading: 0, pitch: 0 } },
		zoom: mocks.zoom,
	};
	return {
		usePano: () => viewer,
		usePanoEvent: (_event: string, handler: () => void) => useEffect(handler),
	};
});
vi.mock("@/store/editor", () => ({
	Editor: {
		use: (select: (state: { open: { location: typeof mocks.location } }) => unknown) =>
			select({ open: { location: mocks.location } }),
	},
}));
vi.mock("@/lib/sv/opensv", () => ({ google: { maps: {} } }));
vi.mock("@/components/primitives/Tooltip", () => ({
	Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));

import { PanoControls } from "@/components/editor/location/PanoControls";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function renderControls() {
	act(() =>
		root.render(
			<PanoControls isFullscreen={false} onFullscreen={vi.fn()} onReturnToSpawn={vi.fn()} />,
		),
	);
}

beforeEach(() => {
	vi.useFakeTimers();
	mocks.snapshot
		.mockReset()
		.mockReturnValue({ panoId: "pano-id", pov: { heading: 0, pitch: 0 }, zoom: 1 });
	mocks.render.mockReset();
	mocks.toBlob.mockReset();
	mocks.download.mockReset();
	mocks.copyImage.mockReset().mockResolvedValue(true);
	mocks.toast.mockReset();
	mocks.settings.showScreenshotButton = true;
	mocks.settings.showFullscreenButton = false;
	mocks.settings.showReturnToSpawn = false;
	mocks.location = null;
	Object.assign(mocks.zoom, { value: 1, isMin: false });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.useRealTimers();
});

describe("PanoControls screenshot button", () => {
	it("has an independent visibility setting", () => {
		renderControls();
		const screenshot = container.querySelector("[data-qa='pano-screenshot']")!;
		expect(screenshot).not.toBeNull();
		expect(screenshot.getAttribute("aria-label")).toBe("Copy screenshot to clipboard");
		expect(screenshot.closest(".map-control")?.querySelectorAll("button")).toHaveLength(1);

		mocks.settings.showScreenshotButton = false;
		renderControls();
		expect(container.querySelector("[data-qa='pano-screenshot']")).toBeNull();
	});

	it("disables during capture and copies the completed PNG once", async () => {
		let finish!: (canvas: HTMLCanvasElement) => void;
		mocks.render.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const blob = new Blob(["png"], { type: "image/png" });
		mocks.toBlob.mockResolvedValue(blob);
		renderControls();
		const button = container.querySelector<HTMLButtonElement>("[data-qa='pano-screenshot']")!;

		act(() => button.click());
		expect(button.disabled).toBe(true);
		expect(mocks.render).toHaveBeenCalledOnce();
		expect(mocks.render).toHaveBeenCalledWith(
			{ panoId: "pano-id", pov: { heading: 0, pitch: 0 }, zoom: 1 },
			1920,
			1080,
		);

		await act(async () => finish(document.createElement("canvas")));
		expect(mocks.copyImage).toHaveBeenCalledOnce();
		expect(mocks.copyImage).toHaveBeenCalledWith(blob);
		expect(mocks.download).not.toHaveBeenCalled();
		expect(mocks.toast).toHaveBeenCalledWith("Screenshot copied");

		await act(() => vi.advanceTimersByTime(500));
		expect(button.disabled).toBe(false);
	});

	it("downloads instead of copying on shift-click", async () => {
		const blob = new Blob(["png"], { type: "image/png" });
		mocks.render.mockResolvedValue(document.createElement("canvas"));
		mocks.toBlob.mockResolvedValue(blob);
		renderControls();
		const button = container.querySelector<HTMLButtonElement>("[data-qa='pano-screenshot']")!;

		await act(async () =>
			button.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
		);
		expect(mocks.copyImage).not.toHaveBeenCalled();
		expect(mocks.download).toHaveBeenCalledWith(
			blob,
			expect.stringMatching(/^pano-id_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png$/),
		);
		expect(mocks.toast).not.toHaveBeenCalled();
	});

	it("falls back to downloading when the clipboard refuses the image", async () => {
		const blob = new Blob(["png"], { type: "image/png" });
		mocks.render.mockResolvedValue(document.createElement("canvas"));
		mocks.toBlob.mockResolvedValue(blob);
		mocks.copyImage.mockResolvedValue(false);
		renderControls();
		const button = container.querySelector<HTMLButtonElement>("[data-qa='pano-screenshot']")!;

		await act(async () => button.click());
		expect(mocks.download).toHaveBeenCalledOnce();
		expect(mocks.toast).not.toHaveBeenCalled();
	});

	it("toasts and re-enables when capture fails", async () => {
		mocks.render.mockRejectedValue(new Error("no canvas"));
		renderControls();
		const button = container.querySelector<HTMLButtonElement>("[data-qa='pano-screenshot']")!;

		await act(async () => button.click());
		expect(mocks.toast).toHaveBeenCalledWith("Screenshot failed");
		expect(mocks.download).not.toHaveBeenCalled();
		expect(button.disabled).toBe(false);
	});
});

describe("PanoControls jump buttons", () => {
	it("follow their visibility setting", () => {
		const jumps = () =>
			[...container.querySelectorAll("button")].filter((b) =>
				/^Jump (forward|backward)/.test(b.getAttribute("aria-label") ?? ""),
			);
		renderControls();
		expect(jumps()).toHaveLength(0);
		mocks.settings.showJumpButtons = true;
		renderControls();
		expect(jumps()).toHaveLength(2);
		mocks.settings.showJumpButtons = false;
	});
});

describe("return to spawn zoom comparison", () => {
	it.each([
		[0, 0.3625700793847084 + 1e-10, true, true],
		[0, 1.3625700793847084, false, false],
		[2, 2, false, true],
		[-1, -1, true, true],
	])("compares stored %s with live %s", (stored, live, isMin, disabled) => {
		mocks.settings.showReturnToSpawn = true;
		mocks.location = { heading: 0, pitch: 0, zoom: stored };
		Object.assign(mocks.zoom, { value: live, isMin });
		renderControls();
		const button = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Return to spawn (R)"]',
		)!;
		expect(button.disabled).toBe(disabled);
	});
});

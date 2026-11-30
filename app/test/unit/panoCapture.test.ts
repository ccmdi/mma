// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawScaled, frameFingerprint } from "@/lib/util/image";

afterEach(() => vi.restoreAllMocks());
import { getSettings } from "@/store/settings";

describe("pano capture", () => {
	it.each([
		[2560, 1080, 1920, 1080, 320, 0, 1920, 1080],
		[1920, 1440, 1920, 1080, 0, 180, 1920, 1080],
		[960, 540, 1920, 1080, 0, 0, 960, 540],
	])(
		"cover-crops %sx%s to %sx%s with high-quality scaling",
		(sw, sh, width, height, x, y, w, h) => {
			const drawImage = vi.fn();
			const ctx = { drawImage, imageSmoothingEnabled: false, imageSmoothingQuality: "low" };
			vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
				ctx as unknown as CanvasRenderingContext2D,
			);
			const source = document.createElement("canvas");
			source.width = sw;
			source.height = sh;
			const out = drawScaled(source, width, height);
			expect([out?.width, out?.height]).toEqual([width, height]);
			expect(drawImage).toHaveBeenCalledWith(source, x, y, w, h, 0, 0, width, height);
			expect(ctx.imageSmoothingEnabled).toBe(true);
			expect(ctx.imageSmoothingQuality).toBe("high");
		},
	);

	it("shows the screenshot button by default", () => {
		expect(getSettings().showScreenshotButton).toBe(true);
	});

	it("distinguishes blank frames from stable rendered imagery", () => {
		const blank = new Uint8ClampedArray(16);
		const rendered = new Uint8ClampedArray([
			10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
		]);
		expect(frameFingerprint(blank)).toBeNull();
		expect(frameFingerprint(rendered)).toBe(frameFingerprint(rendered.slice()));
	});
});

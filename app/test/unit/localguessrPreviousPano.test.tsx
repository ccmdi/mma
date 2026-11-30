// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mountAsync } from "./fixtures/harness";
import type { RoundLocation } from "@/plugins/localguessr/game";

const viewer = vi.hoisted(() => ({
	ready: vi.fn(async () => {}),
	resetHistory: vi.fn(),
	mount: vi.fn(() => vi.fn()),
	show: vi.fn(async (loc: { panoId: string }) => ({ status: "ok", value: loc.panoId })),
	preload: vi.fn(async () => {}),
	configure: vi.fn(),
}));
vi.mock("@/lib/hooks/usePano", () => ({ usePano: () => viewer }));
import { PanoView } from "@/plugins/localguessr/PanoView";
const round = (panoId: string): RoundLocation => ({
	id: 1,
	lat: 0,
	lng: 0,
	heading: 0,
	pitch: 0,
	zoom: 0,
	panoId,
});
beforeEach(() => vi.clearAllMocks());

describe("LocalGuessr panorama", () => {
	it("resets viewer history each round while retaining its mount", async () => {
		const first = round("A");
		const mounted = await mountAsync(<PanoView round={first} movementMode="moving" />);
		expect(viewer.resetHistory).toHaveBeenCalledOnce();
		expect(viewer.show).toHaveBeenLastCalledWith(first, { concealUntilReady: true });
		await act(async () =>
			mounted.root.render(<PanoView round={round("X")} movementMode="moving" />),
		);
		expect(viewer.resetHistory).toHaveBeenCalledTimes(2);
		expect(viewer.mount).toHaveBeenCalledOnce();
	});
	it.each(["moving", "no-move", "nmpz"] as const)("applies %s restrictions", async (mode) => {
		await mountAsync(<PanoView round={round("A")} movementMode={mode} />);
		expect(viewer.configure).toHaveBeenCalledWith(
			expect.objectContaining({
				linksControl: mode === "moving",
				clickToGo: mode === "moving",
				scrollwheel: mode !== "nmpz",
			}),
		);
	});
});

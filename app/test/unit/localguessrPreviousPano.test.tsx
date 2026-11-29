// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, createRef } from "react";
import { mountAsync } from "./fixtures/harness";
import type { PanoHandle } from "@/plugins/localguessr/PanoView";
import type { RoundLocation } from "@/plugins/localguessr/game";

const viewer = vi.hoisted(() => {
	const changed = new Set<() => void>();
	const state = { id: null as string | null, pov: { heading: 0, pitch: 0 } };
	const walk = (id: string) => {
		state.id = id;
		for (const fn of changed) fn();
	};
	return {
		state,
		walk,
		jump: vi.fn((id: string, frame: { heading: number; pitch: number }) => {
			state.pov = frame;
			walk(id);
			return true;
		}),
		on: (event: string, fn: () => void) => {
			if (event === "pano_changed") changed.add(fn);
			return () => changed.delete(fn);
		},
		panoId: () => state.id,
		pov: () => state.pov,
		mount: () => () => {},
		show: vi.fn(async (loc: { panoId: string }) => {
			walk(loc.panoId);
			return { status: "ok", value: loc.panoId };
		}),
		preload: async () => {},
		configure: () => {},
	};
});

vi.mock("@/lib/hooks/usePano", () => ({ usePano: () => viewer }));
vi.mock("@/lib/sv/opensv", () => ({ loadOpenSV: async () => {}, google: { maps: {} } }));

const { PanoView } = await import("@/plugins/localguessr/PanoView");

function round(panoId: string): RoundLocation {
	return { id: 1, lat: 0, lng: 0, heading: 0, pitch: 0, zoom: 0, panoId };
}

async function play(spawn: string) {
	const ref = createRef<PanoHandle>();
	const mounted = await mountAsync(
		<PanoView ref={ref} round={round(spawn)} movementMode="moving" />,
	);
	return { ref, mounted };
}

describe("previous panorama", () => {
	it("walks back the way the player came, keeping the view", async () => {
		const { ref } = await play("A");
		act(() => viewer.walk("B"));
		act(() => viewer.walk("C"));
		viewer.state.pov = { heading: 123, pitch: -10 };

		act(() => void ref.current!.previousPano());
		expect(viewer.jump).toHaveBeenLastCalledWith("B", { heading: 123, pitch: -10 });
		act(() => void ref.current!.previousPano());
		expect(viewer.jump).toHaveBeenLastCalledWith("A", { heading: 123, pitch: -10 });
		expect(ref.current!.previousPano()).toBe(false);
	});

	it("starts a fresh trail each round", async () => {
		const { ref, mounted } = await play("A");
		act(() => viewer.walk("B"));
		await act(async () =>
			mounted.root.render(<PanoView ref={ref} round={round("X")} movementMode="moving" />),
		);
		expect(ref.current!.previousPano()).toBe(false);
	});
});

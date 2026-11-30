// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { mount } from "./fixtures/harness";
import type SDFMarkerLayer from "@/lib/render/sdf-marker-layer/SDFMarkerLayer";
import type { PanoViewer } from "@/lib/sv/pano";
import type { Location, Pano } from "@/bindings.gen";
import { LocationFlag } from "@/bindings.consts";
import { createLocation } from "@/types";
import { Cancelled, Ok } from "@/types/util";

const sv = vi.hoisted(() => {
	class FakePano {
		pano = "";
		status = "OK";
		povState = { heading: 0, pitch: 0 };
		zoomValue = 0;
		positionState: { lat: number; lng: number } | null = null;
		linkState: google.maps.StreetViewLink[] = [];
		listeners = new Map<string, Set<() => void>>();
		setPano = vi.fn((id: string) => {
			this.pano = id;
		});
		setPosition = vi.fn();
		setPov = vi.fn((pov: { heading: number; pitch: number }) => {
			this.povState = pov;
		});
		setZoom = vi.fn((zoom: number) => {
			this.zoomValue = zoom;
		});
		setVisible = vi.fn();
		setOptions = vi.fn();
		focus = vi.fn();
		getPano() {
			return this.pano;
		}
		getStatus() {
			return this.status;
		}
		getPosition() {
			const at = this.positionState;
			if (!at) return null;
			return { lat: () => at.lat, lng: () => at.lng, toJSON: () => ({ ...at }) };
		}
		getPov() {
			return this.povState;
		}
		getZoom() {
			return this.zoomValue;
		}
		getLinks() {
			return this.linkState;
		}
		addListener(event: string, fn: () => void) {
			const set = this.listeners.get(event) ?? new Set();
			set.add(fn);
			this.listeners.set(event, set);
			return { remove: () => set.delete(fn) };
		}
		emit(event: string) {
			for (const fn of [...(this.listeners.get(event) ?? [])]) fn();
		}
	}
	return {
		FakePano,
		instances: [] as InstanceType<typeof FakePano>[],
		options: [] as google.maps.StreetViewPanoramaOptions[],
	};
});
const lookup = vi.hoisted(() => ({
	resolve: vi.fn(),
	lookup: vi.fn(),
	metadata: vi.fn(),
	load: vi.fn<() => Promise<void>>(),
	offset: vi.fn(),
}));

vi.mock("@/lib/sv/opensv", () => ({
	loadOpenSV: () => lookup.load(),
	google: {
		maps: {
			StreetViewPanorama: function (
				_container: HTMLElement,
				options: google.maps.StreetViewPanoramaOptions,
			) {
				sv.options.push(options);
				const viewer = new sv.FakePano();
				sv.instances.push(viewer);
				return viewer;
			},
			event: { trigger: () => {} },
			geometry: { spherical: { computeOffset: lookup.offset } },
		},
	},
}));
vi.mock("@/lib/sv/opensvPatch", () => ({ patchOpenSV: () => {}, setPanoHovered: () => {} }));
vi.mock("@/lib/sv/streetView", async (original) => ({
	StreetView: {
		...(await original<typeof import("@/lib/sv/streetView")>()).StreetView,
		resolve: lookup.resolve,
		lookup: lookup.lookup,
		metadata: lookup.metadata,
	},
}));
const session = vi.hoisted(() => ({
	pano: null as PanoViewer | null,
	open: null as { location: Location; layer: object } | null,
	edit: vi.fn(),
}));
vi.mock("@/lib/hooks/usePano", () => ({ usePano: () => session.pano }));
vi.mock("@/store/editor", () => ({
	Editor: {
		use: (select: (s: { open: typeof session.open }) => unknown) => select(session),
		draft: () => ({ edit: session.edit }),
		get: () => ({
			open: session.open ? { ...session.open, spawn: session.open.location } : null,
			workArea: "location",
		}),
	},
}));
vi.mock("@/components/editor/location/PanoControls", () => ({ sendHideCar: () => {} }));

const gpu = vi.hoisted(() => ({ releaseWebglContexts: vi.fn() }));
vi.mock("@/lib/render/webglContexts", () => gpu);

function loc(panoId: string) {
	return createLocation({ lat: 1, lng: 2, panoId, flags: LocationFlag.LoadAsPanoId });
}

function resolved(id: string) {
	return { id, lat: 1, lng: 2 } as unknown as Pano;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function freshPano() {
	vi.resetModules();
	const { Pano: pano } = await import("@/lib/sv/pano");
	await pano.ready();
	const host = document.createElement("div");
	pano.mount(host);
	const surface = host.firstElementChild as HTMLElement;
	Object.defineProperties(surface, {
		clientWidth: { value: 1400, configurable: true },
		clientHeight: { value: 900, configurable: true },
	});
	return { pano, surface };
}

function addSceneCanvas(surface: HTMLElement): HTMLCanvasElement {
	const canvas = document.createElement("canvas");
	canvas.className = "mapsImagerySceneScene__canvas widget-scene-canvas";
	canvas.width = 640;
	canvas.height = 360;
	surface.appendChild(canvas);
	return canvas;
}

/** jsdom has no rasterizer: hand drawScaled a context whose readback we choose. */
function stubCanvas2d(fill: number | null): () => void {
	const original = HTMLCanvasElement.prototype.getContext;
	HTMLCanvasElement.prototype.getContext = function (type: string) {
		if (type !== "2d") return null;
		return {
			drawImage: () => {},
			getImageData: (_x: number, _y: number, w: number, h: number) => {
				const data = new Uint8ClampedArray(w * h * 4);
				if (fill !== null) for (let i = 0; i < data.length; i++) data[i] = (i * 7 + fill) % 256;
				return { data };
			},
		} as unknown as CanvasRenderingContext2D;
	} as typeof HTMLCanvasElement.prototype.getContext;
	return () => {
		HTMLCanvasElement.prototype.getContext = original;
	};
}

const live = () => sv.instances[sv.instances.length - 1];

function visit(id: string, lat: number, lng: number) {
	live().pano = id;
	live().positionState = { lat, lng };
	live().emit("status_changed");
}

beforeEach(() => {
	sv.instances.length = 0;
	sv.options.length = 0;
	lookup.resolve.mockReset();
	lookup.load.mockResolvedValue(undefined);
	lookup.lookup.mockReset();
	lookup.metadata.mockReset();
	lookup.offset.mockReset();
	session.edit.mockClear();
	session.open = null;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
});

describe("showing a pano", () => {
	it("never moves the pano for a show that a newer show overtook", async () => {
		const { pano } = await freshPano();
		const slow = deferred<Pano | null>();
		lookup.resolve.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(resolved("B"));
		const first = pano.show(loc("A"));
		const second = pano.show(loc("B"));
		await expect(second).resolves.toEqual(new Ok("B"));
		slow.resolve(resolved("A"));
		await expect(first).resolves.toEqual(new Cancelled());
		expect(live().setPano.mock.calls).toEqual([["B"]]);
	});

	it("keeps the pano hidden until the requested pano is ready", async () => {
		const { pano, surface } = await freshPano();
		lookup.resolve.mockResolvedValueOnce(resolved("A"));
		await pano.show(loc("A"), { concealUntilReady: true });
		expect(surface.style.opacity).toBe("0");
		live().emit("status_changed");
		expect(surface.style.opacity).toBe("1");
	});

	it("reveals at once, from the cache, when the pano is already on screen", async () => {
		const { pano, surface } = await freshPano();
		lookup.resolve.mockResolvedValueOnce(resolved("A"));
		await pano.show(loc("A"), { concealUntilReady: true });
		live().emit("status_changed");
		surface.style.transition = "";
		await pano.show(loc("A"), { concealUntilReady: true });
		expect(surface.style.opacity).toBe("1");
		expect(surface.style.transition).toContain("opacity");
		expect(lookup.resolve).toHaveBeenCalledTimes(1);
	});

	it("resolves again after a lookup that found nothing", async () => {
		const { pano } = await freshPano();
		lookup.resolve.mockResolvedValueOnce(null).mockResolvedValueOnce(resolved("A"));
		await pano.show(loc("A"));
		await expect(pano.show(loc("A"))).resolves.toEqual(new Ok("A"));
		expect(lookup.resolve).toHaveBeenCalledTimes(2);
	});

	it("keeps a pinned pano on screen when its lookup fails", async () => {
		const { pano } = await freshPano();
		lookup.resolve.mockRejectedValueOnce(new Error("offline"));
		await expect(pano.show(loc("A"))).resolves.toEqual(new Ok("A"));
		expect(live().setPano.mock.calls).toEqual([["A"]]);
	});

	it("fails the show when an unpinned location's lookup fails", async () => {
		const { pano } = await freshPano();
		lookup.resolve.mockRejectedValueOnce(new Error("offline"));
		await expect(pano.show(createLocation({ lat: 1, lng: 2 }))).rejects.toThrow("offline");
	});

	it("sends the viewer to the coordinates when nothing resolves", async () => {
		const { pano } = await freshPano();
		lookup.resolve.mockResolvedValueOnce(null);
		await expect(pano.show(loc("A"))).resolves.toEqual(new Ok(null));
	});

	it("swaps without hiding or fading unless asked to conceal", async () => {
		const { pano, surface } = await freshPano();
		lookup.resolve.mockResolvedValueOnce(resolved("A")).mockResolvedValueOnce(resolved("B"));
		await pano.show(loc("A"));
		await pano.show(loc("B"));
		pano.jump("C");
		expect(surface.style.opacity).toBe("");
		expect(surface.style.transition).toBe("");
	});
});

describe("jumping", () => {
	it("overtakes a show that is still resolving", async () => {
		const { pano } = await freshPano();
		const pending = deferred<Pano | null>();
		lookup.resolve.mockReturnValueOnce(pending.promise);
		const shown = pano.show(loc("A"));
		pano.jump("JUMP");
		pending.resolve(resolved("A"));
		await expect(shown).resolves.toEqual(new Cancelled());
		expect(live().setPano.mock.calls).toEqual([["JUMP"]]);
	});

	it("sets the camera it was given along with the pano", async () => {
		const { pano } = await freshPano();
		pano.jump("A", { heading: 90, pitch: -10, zoom: 2 });
		expect(pano.camera.orientation).toEqual({ heading: 90, pitch: -10 });
		expect(pano.zoom.value).toBe(2);
	});
});

describe("preloading", () => {
	it("never lands over a show that started after it", async () => {
		const { pano } = await freshPano();
		const warm = deferred<Pano | null>();
		lookup.resolve.mockReturnValueOnce(warm.promise).mockResolvedValueOnce(resolved("CURRENT"));
		const warming = pano.preload(loc("NEXT"));
		await pano.show(loc("CURRENT"));
		warm.resolve(resolved("NEXT"));
		await warming;
		expect(live().setPano.mock.calls).toEqual([["CURRENT"]]);
	});

	it("waits out a show whose pano is not ready yet", async () => {
		const { pano } = await freshPano();
		lookup.resolve
			.mockResolvedValueOnce(resolved("CURRENT"))
			.mockResolvedValueOnce(resolved("NEXT"));
		await pano.show(loc("CURRENT"), { concealUntilReady: true });
		await pano.preload(loc("NEXT"));
		expect(live().setPano.mock.calls).toEqual([["CURRENT"]]);
	});

	it("warms the next pano at its own zoom, not the zoom the last one was left at", async () => {
		const { pano } = await freshPano();
		lookup.resolve
			.mockResolvedValueOnce(resolved("CURRENT"))
			.mockResolvedValueOnce(resolved("NEXT"));
		await pano.show(loc("CURRENT"));
		pano.zoom.in();
		await pano.preload({ ...loc("NEXT"), zoom: 2 });
		expect(live().getPano()).toBe("NEXT");
		expect(pano.zoom.value).toBe(2);
	});
});

describe("the camera", () => {
	it("drops a reserved camera move once the pano has moved since", async () => {
		const { pano } = await freshPano();
		pano.jump("A");
		const look = pano.camera.reserve();
		pano.jump("B");
		expect(look({ heading: 45, pitch: 0 })).toBe(false);
		expect(pano.camera.orientation).toEqual({ heading: 0, pitch: 0 });
	});

	it("copies the camera instead of handing out the live POV object", async () => {
		const { pano } = await freshPano();
		pano.jump("pano-id", { heading: 123.5, pitch: -7.25, zoom: 2.5 });
		const snapshot = pano.snapshot();
		live().povState.heading = 250;
		expect(snapshot).toEqual({ panoId: "pano-id", heading: 123.5, pitch: -7.25, zoom: 2.5 });
	});

	it("refuses a snapshot before a pano is ready", async () => {
		const { pano } = await freshPano();
		expect(() => pano.snapshot()).toThrow("Street View is not ready");
	});
});

describe("pointing north", () => {
	async function settledPano(start: { heading: number; pitch: number }) {
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			cb(performance.now() + 10_000);
			return 1;
		});
		vi.stubGlobal("cancelAnimationFrame", () => {});
		const { pano } = await freshPano();
		pano.jump("A", start);
		return pano;
	}

	it("faces north and keeps the pitch when off north", async () => {
		const pano = await settledPano({ heading: 90, pitch: 25 });
		pano.camera.turn(pano.camera.north);
		expect(live().povState).toEqual({ heading: 0, pitch: 25 });
		expect(live().setZoom).not.toHaveBeenCalledWith(pano.zoom.min);
	});

	it("looks straight down zoomed out within two degrees of north at any pitch", async () => {
		const pano = await settledPano({ heading: 1.5, pitch: 30 });
		pano.camera.turn(pano.camera.north);
		expect(live().zoomValue).toBe(pano.zoom.min);
		expect(live().povState).toEqual({ heading: 0, pitch: -89 });
	});
});

describe("listening", () => {
	it("keeps its listeners across a viewer rebuild", async () => {
		const { pano } = await freshPano();
		const heard = vi.fn();
		pano.on("pov_changed", heard);
		pano.jump("A");
		live().emit("pov_changed");
		pano.reload({ lat: 1, lng: 2 });
		live().emit("pov_changed");
		expect(sv.instances).toHaveLength(2);
		expect(heard).toHaveBeenCalledTimes(2);
	});
});

describe("capturing the live frame", () => {
	it("reads the scene canvas, not whatever canvas happens to come first", async () => {
		const { pano, surface } = await freshPano();
		const foreign = document.createElement("canvas");
		foreign.width = 32;
		foreign.height = 32;
		surface.appendChild(foreign);
		const scene = addSceneCanvas(surface);
		expect(pano.canvas).toBe(scene);
	});

	it("leaves no dead viewer behind on reload, so the next capture cannot read its canvas", async () => {
		const { pano, surface } = await freshPano();
		pano.jump("A");
		addSceneCanvas(surface);
		pano.reload({ lat: 1, lng: 2 });
		expect(surface.childElementCount).toBe(0);
		expect(pano.canvas).toBeNull();
	});

	it("refuses a blank readback rather than handing back a black frame", async () => {
		const { pano, surface } = await freshPano();
		addSceneCanvas(surface);
		const restore = stubCanvas2d(null);
		try {
			expect(pano.captureImage(320, 180)).toBeNull();
		} finally {
			restore();
		}
	});

	it("returns the frame once the viewer holds imagery", async () => {
		const { pano, surface } = await freshPano();
		addSceneCanvas(surface);
		const restore = stubCanvas2d(3);
		try {
			const out = pano.captureImage(320, 180);
			expect(out?.width).toBe(320);
			expect(out?.height).toBe(180);
		} finally {
			restore();
		}
	});
});

describe("mounting", () => {
	it("lives in the newest container and returns to the previous one on release", async () => {
		vi.resetModules();
		const { Pano: pano } = await import("@/lib/sv/pano");
		await pano.ready();
		const editor = document.createElement("div");
		const game = document.createElement("div");
		const releaseEditor = pano.mount(editor);
		const releaseGame = pano.mount(game);
		expect(game.childElementCount).toBe(1);
		expect(editor.childElementCount).toBe(0);
		releaseGame();
		expect(editor.childElementCount).toBe(1);
		releaseEditor();
		expect(editor.childElementCount).toBe(0);
	});

	it("stays put when an older container releases first", async () => {
		vi.resetModules();
		const { Pano: pano } = await import("@/lib/sv/pano");
		await pano.ready();
		const editor = document.createElement("div");
		const game = document.createElement("div");
		const releaseEditor = pano.mount(editor);
		pano.mount(game);
		releaseEditor();
		expect(game.childElementCount).toBe(1);
	});
});

describe("independent viewers", () => {
	it("moves only the viewer it was asked to move", async () => {
		vi.resetModules();
		const { Pano } = await import("@/lib/sv/pano");
		const editor = await Pano.create().ready();
		const game = await Pano.create().ready();
		editor.jump("EDITOR");
		game.jump("GAME");
		expect(editor.panoId).toBe("EDITOR");
		expect(game.panoId).toBe("GAME");
		expect(sv.instances).toHaveLength(3);
	});

	it("leaves its container and listeners behind when disposed", async () => {
		vi.resetModules();
		const { Pano } = await import("@/lib/sv/pano");
		const viewer = await Pano.create().ready();
		const host = document.createElement("div");
		const heard = vi.fn();
		viewer.mount(host);
		viewer.on("pov_changed", heard);
		viewer.jump("A");
		const created = live();
		viewer.dispose();
		created.emit("pov_changed");
		expect(host.childElementCount).toBe(0);
		expect(viewer.exists).toBe(false);
		expect(heard).not.toHaveBeenCalled();
	});
});

describe("GPU contexts", () => {
	it("releases the old viewer's WebGL context when it rebuilds", async () => {
		const { pano, surface } = await freshPano();
		pano.jump("A");
		gpu.releaseWebglContexts.mockClear();
		pano.reload({ lat: 1, lng: 2 });
		expect(gpu.releaseWebglContexts).toHaveBeenCalledWith(surface);
	});

	it("releases its WebGL context when disposed", async () => {
		vi.resetModules();
		const { Pano } = await import("@/lib/sv/pano");
		const viewer = await Pano.create().ready();
		viewer.jump("A");
		gpu.releaseWebglContexts.mockClear();
		viewer.dispose();
		expect(gpu.releaseWebglContexts).toHaveBeenCalledOnce();
	});
});

describe("editor pano sessions", () => {
	async function open(location: Location, pano: PanoViewer) {
		session.pano = pano;
		session.open = { location, layer: {} };
		const { usePanoSession } = await import("@/components/editor/location/usePanoSession");
		function Session() {
			usePanoSession();
			return null;
		}
		const mounted = mount(createElement(Session));
		await act(async () => {});
		return mounted;
	}

	it.each([LocationFlag.None, LocationFlag.LoadAsPanoId])(
		"opens and reopens at the live position without a Google status event (flags %s)",
		async (flags) => {
			const { pano } = await freshPano();
			pano.jump("A");
			live().positionState = { lat: 12, lng: 34 };
			const status = vi.fn();
			pano.on("status_changed", status);
			lookup.resolve.mockResolvedValue(resolved("A"));
			const first = await open({ ...loc("A"), flags, heading: 75 }, pano);
			expect(session.edit).toHaveBeenLastCalledWith({ panoId: "A", lat: 12, lng: 34 });
			expect(pano.trail).toEqual([{ id: "A", lat: 12, lng: 34 }]);
			expect(pano.camera.orientation.heading).toBe(75);
			first.unmount();
			session.edit.mockClear();
			const second = await open({ ...loc("A"), flags }, pano);
			expect(session.edit).toHaveBeenCalledExactlyOnceWith({ panoId: "A", lat: 12, lng: 34 });
			expect(status).not.toHaveBeenCalled();
			second.unmount();
		},
	);

	it("feeds a newly loaded pano and subsequent walks into the draft and trail, then unsubscribes", async () => {
		const { pano } = await freshPano();
		live().status = "ZERO_RESULTS";
		lookup.resolve.mockResolvedValue(resolved("A"));
		const mounted = await open(loc("A"), pano);
		expect(session.edit).not.toHaveBeenCalled();
		live().positionState = { lat: 12, lng: 34 };
		live().status = "OK";
		live().emit("status_changed");
		expect(session.edit).toHaveBeenLastCalledWith({ panoId: "A", lat: 12, lng: 34 });
		live().pano = "WALK";
		live().positionState = { lat: 56, lng: 78 };
		live().emit("status_changed");
		expect(session.edit).toHaveBeenLastCalledWith({ panoId: "WALK", lat: 56, lng: 78 });
		expect(pano.trail).toEqual([
			{ id: "A", lat: 12, lng: 34 },
			{ id: "WALK", lat: 56, lng: 78 },
		]);
		mounted.unmount();
		expect(pano.trail).toEqual([]);
		live().emit("status_changed");
		expect(session.edit).toHaveBeenCalledTimes(2);
	});
});

describe("viewer readiness", () => {
	it("does not create a viewer after being disposed during opensv loading", async () => {
		const loading = deferred<void>();
		lookup.load.mockReturnValue(loading.promise);
		vi.resetModules();
		const { Pano: pano } = await import("@/lib/sv/pano");
		pano.dispose();
		loading.resolve();
		await expect(pano.ready()).rejects.toThrow("disposed");
		expect(sv.instances).toHaveLength(0);
	});

	it("creates the viewer when opensv loads, before any movement, and retains early configuration", async () => {
		const loading = deferred<void>();
		lookup.load.mockReturnValue(loading.promise);
		vi.resetModules();
		const { Pano: pano } = await import("@/lib/sv/pano");
		pano.configure({ clickToGo: false });
		expect(pano.exists).toBe(false);
		loading.resolve();
		await pano.ready();
		expect(pano.exists).toBe(true);
		expect(sv.instances).toHaveLength(1);
		expect(live().setPano).not.toHaveBeenCalled();
		expect(sv.options[0].clickToGo).toBe(false);
	});

	it("releases a show still resolving when disposed", async () => {
		const { pano } = await freshPano();
		const pending = deferred<Pano | null>();
		lookup.resolve.mockReturnValue(pending.promise);
		const shown = pano.show(loc("A"));
		const native = live();
		pano.dispose();
		pending.resolve(resolved("A"));
		await expect(shown).resolves.toEqual(new Cancelled());
		expect(native.setPano).not.toHaveBeenCalled();
	});
});

describe("navigation and locking", () => {
	it("steps along the closest link in either direction", async () => {
		const { pano } = await freshPano();
		pano.jump("A", { heading: 350, pitch: 0 });
		live().linkState = [
			{ pano: "NORTH", heading: 10, description: "" },
			{ pano: "SOUTH", heading: 180, description: "" },
		];
		expect(pano.step("forward")).toBe(true);
		expect(pano.panoId).toBe("NORTH");
		expect(pano.step("backward")).toBe(true);
		expect(pano.panoId).toBe("SOUTH");
	});

	it.each([LocationFlag.None, LocationFlag.LoadAsPanoId])(
		"jumps ahead using the lookup's destination (flags %s)",
		async (flags) => {
			const { pano } = await freshPano();
			live().positionState = { lat: 1, lng: 2 };
			lookup.offset.mockReturnValue({ lat: () => 3, lng: () => 4 });
			lookup.lookup.mockResolvedValueOnce({ ...loc("A"), flags });
			expect(await pano.jumpAhead(90)).toBe(true);
			if (flags === LocationFlag.LoadAsPanoId) expect(live().setPano).toHaveBeenCalledWith("A");
			else expect(live().setPosition).toHaveBeenCalledWith({ lat: 1, lng: 2 });
		},
	);

	it("drops a jump ahead overtaken during its lookup", async () => {
		const { pano } = await freshPano();
		live().positionState = { lat: 1, lng: 2 };
		lookup.offset.mockReturnValue({ lat: () => 3, lng: () => 4 });
		const found = deferred<Location | null>();
		lookup.lookup.mockReturnValueOnce(found.promise);
		const ahead = pano.jumpAhead(90);
		await Promise.resolve();
		pano.jump("NEWER");
		found.resolve(loc("A"));
		await expect(ahead).resolves.toBe(false);
		expect(pano.panoId).toBe("NEWER");
	});

	it("applies the lock on native pano changes without an editor session", async () => {
		const { pano } = await freshPano();
		lookup.metadata.mockResolvedValueOnce([{ cameraFrame: { heading: 10, pitch: 2 } }]);
		pano.jump("LOCK_A", { heading: 40, pitch: 5, zoom: 2 });
		expect(await pano.camera.lock.toggle()).toBe(true);
		lookup.metadata.mockResolvedValueOnce([{ cameraFrame: { heading: 100, pitch: -1 } }]);
		live().pano = "LOCK_B";
		live().emit("pano_changed");
		await vi.waitFor(() => expect(pano.camera.orientation).toEqual({ heading: 130, pitch: 2 }));
		expect(pano.zoom.value).toBe(2);
		expect(await pano.camera.lock.toggle()).toBe(false);
	});
});

describe("panorama history and remembered views", () => {
	it("shortens the trail on Back and preserves the camera without recording the return twice", async () => {
		const { pano } = await freshPano();
		for (const [i, id] of ["A", "B", "C"].entries()) visit(id, i, i);
		const before = pano.trail;
		pano.camera.look({ heading: 123, pitch: -10, zoom: 2 });
		expect(pano.back()).toBe(true);
		expect(pano.trail.map((p) => p.id)).toEqual(["A", "B"]);
		visit("B", 1, 1);
		expect(pano.trail).toHaveLength(2);
		expect(pano.camera.value).toEqual({ heading: 123, pitch: -10, zoom: 2 });
		expect(before).toHaveLength(3);
		expect(pano.back()).toBe(true);
		visit("A", 0, 0);
		expect(pano.trail).toEqual([{ id: "A", lat: 0, lng: 0 }]);
		expect(pano.back()).toBe(false);
	});
	it("clears the trail once and starts the next navigation without the outgoing panorama", async () => {
		const { pano } = await freshPano();
		visit("A", 0, 0);
		visit("B", 1, 1);
		const changed = vi.fn();
		pano.on("trail_changed", changed);
		pano.clearTrail();
		pano.clearTrail();
		expect(pano.trail).toEqual([]);
		expect(changed).toHaveBeenCalledOnce();
		visit("X", 2, 2);
		expect(pano.trail).toEqual([{ id: "X", lat: 2, lng: 2 }]);
		expect(pano.back()).toBe(false);
	});
	it("records loaded ids and coordinates, deduplicates notifications and keeps repeated visits", async () => {
		const { pano } = await freshPano();
		const changed = vi.fn();
		pano.on("trail_changed", changed);
		live().emit("status_changed");
		live().pano = "A";
		live().emit("pano_changed");
		live().emit("status_changed");
		expect(pano.trail).toEqual([]);
		visit("A", 1, 2);
		visit("A", 1, 2);
		expect(changed).toHaveBeenCalledOnce();
		visit("A", 3, 4);
		expect(pano.trail).toEqual([{ id: "A", lat: 3, lng: 4 }]);
		visit("B", 3, 4);
		visit("A", 3, 4);
		expect(pano.trail.map((p) => p.id)).toEqual(["A", "B", "A"]);
		const trail = pano.trail;
		pano.camera.look({ heading: 90 });
		live().emit("pov_changed");
		expect(pano.trail).toBe(trail);
		expect(pano.trail.at(-1)).toEqual({ id: "A", lat: 3, lng: 4 });
	});
	it("keeps visits and trail notifications independent for each viewer", async () => {
		const { pano } = await freshPano();
		visit("EDITOR", 1, 2);
		const changed = vi.fn();
		pano.on("trail_changed", changed);
		const other = await pano.create().ready();
		visit("GAME_A", 3, 4);
		visit("GAME_B", 5, 6);
		expect(other.back()).toBe(true);
		expect(other.trail.map((p) => p.id)).toEqual(["GAME_A"]);
		expect(pano.trail.map((p) => p.id)).toEqual(["EDITOR"]);
		other.dispose();
		expect(other.trail).toEqual([]);
		expect(changed).not.toHaveBeenCalled();
	});
	it("draws the same trail shorter on Back and points its tip using the live camera", async () => {
		const { pano } = await freshPano();
		const { Store } = await import("@/store/store");
		const { buildSceneLayers } = await import("@/lib/render/buildSceneLayers");
		const { CellManager } = await import("@/lib/render/CellManager");
		Store.patch({ map: {} as import("@/bindings.gen").MapMeta });
		session.open = { location: loc("A"), layer: {} };
		const scene = new CellManager();
		const layers = () =>
			buildSceneLayers(scene, {
				trail: pano.trail,
				heading: pano.camera.orientation.heading,
				markerStyle: "arrow",
				markerOpacity: 1,
				selectedOpacity: 1,
				markerSize: 1,
				showPerfectScoreCircle: false,
				scoreMaxError: 0,
				svPanoramas: false,
				svTrail: true,
				svTrailColor: [0, 0, 0],
				svTrailPosition: true,
				panoDotColor: [0, 0, 0],
				panoDotScaled: false,
				openLocationColor: [0, 0, 0],
				importPreviewColor: [0, 0, 0],
				freehandPath: null,
				polygonVertices: null,
			});
		visit("A", 1, 2);
		visit("B", 3, 4);
		visit("C", 5, 6);
		expect(layers().find((l) => l.id === "sv-trail")?.props.data).toHaveLength(2);
		pano.camera.look({ heading: 75 });
		pano.back();
		expect(layers().find((l) => l.id === "sv-trail")?.props.data).toEqual([
			expect.objectContaining({
				path: [
					[2, 1],
					[4, 3],
				],
			}),
		]);
		const tip = () =>
			layers().find((l) => l.id === "sv-trail-position") as
				| SDFMarkerLayer<[number, number]>
				| undefined;
		expect(tip()?.props.data).toEqual([[4, 3]]);
		expect(tip()?.props.getAngle).toBe(-75);
		pano.camera.look({ heading: 90 });
		expect(tip()?.props.getAngle).toBe(-90);
		pano.back();
		expect(layers().find((l) => l.id === "sv-trail")).toBeUndefined();
		visit("B", 1, 2);
		expect(pano.trail).toHaveLength(2);
		expect(layers().find((l) => l.id === "sv-trail")).toBeUndefined();
		visit("C", 3, 4);
		expect(layers().find((l) => l.id === "sv-trail")?.props.data).toHaveLength(1);
		session.open = null;
		expect(layers().find((l) => l.id === "sv-trail")).toBeUndefined();
		scene.clear();
	});
	it("remembers selected camera fields without restoring omitted zoom", async () => {
		const { pano } = await freshPano();
		expect(pano.remember()).toBeNull();
		pano.jump("A", { heading: 90, pitch: 5, zoom: 2 });
		const frame = { ...pano.camera.orientation };
		const restore = pano.remember(frame)!;
		frame.heading = 270;
		pano.jump("B", { heading: 180, pitch: 0, zoom: 3 });
		expect(restore()).toBe(true);
		expect(pano.panoId).toBe("A");
		expect(pano.camera.value).toEqual({ heading: 90, pitch: 5, zoom: 3 });
	});
	it("uses functions for relative looks", async () => {
		const { pano } = await freshPano();
		pano.camera.look({ heading: 350, pitch: 80 });
		pano.camera.look(({ heading, pitch }) => ({ heading: heading + 20, pitch: pitch + 20 }));
		expect(pano.camera.orientation).toEqual({ heading: 10, pitch: 89 });
	});
});

describe("panorama API boundaries", () => {
	it("changes zoom without rewriting orientation", async () => {
		const { pano } = await freshPano();
		live().setPov.mockClear();
		pano.zoom.set(2);
		pano.zoom.in();
		expect(pano.zoom.value).toBe(3);
		expect(live().setPov).not.toHaveBeenCalled();
	});
	it("keeps game checkpoints from affecting another viewer mount", async () => {
		const { pano } = await freshPano();
		const game = document.createElement("div");
		const release = pano.mount(game);
		pano.jump("game");
		const restore = pano.remember()!;
		release();
		pano.jump("editor");
		expect(restore()).toBe(false);
		expect(pano.panoId).toBe("editor");
	});
	it("accepts a capture directly without changing its live zoom", async () => {
		const { pano } = await freshPano();
		pano.jump({ lat: 1, lng: 2, panoId: "captured", heading: 30, pitch: 5, zoom: 0 });
		expect(pano.panoId).toBe("captured");
		expect(pano.camera.value).toEqual({ heading: 30, pitch: 5, zoom: 0 });
	});
	it("allows an orientation-only return to a round while retaining zoom", async () => {
		const { pano } = await freshPano();
		pano.zoom.set(2);
		pano.jump(
			{ lat: 1, lng: 2, panoId: "spawn", heading: 90, pitch: 5, zoom: 0 },
			{ heading: 90, pitch: 5 },
		);
		expect(pano.camera.value).toEqual({ heading: 90, pitch: 5, zoom: 2 });
	});
});

it("keeps next-link input inert during an active turn", async () => {
	const callbacks: FrameRequestCallback[] = [];
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		callbacks.push(callback);
		return callbacks.length;
	});
	const cancel = vi.fn();
	vi.stubGlobal("cancelAnimationFrame", cancel);
	const { pano } = await freshPano();
	cancel.mockClear();
	live().linkState = [{ heading: 90, pano: "next", description: null }];
	pano.camera.turn({ heading: 180 });
	const frames = callbacks.length;
	pano.camera.turn(pano.camera.next);
	expect(callbacks).toHaveLength(frames);
	expect(cancelAnimationFrame).not.toHaveBeenCalled();
	callbacks.at(-1)!(performance.now() + 1000);
	expect(pano.camera.orientation.heading).toBe(180);
});

describe("viewport zoom storage", () => {
	it.each([
		[3600, 900],
		[1800, 900],
		[1400, 900],
	])("opens and captures the floor at %sx%s", async (width, height) => {
		const { pano, surface } = await freshPano();
		Object.defineProperties(surface, {
			clientWidth: { value: width, configurable: true },
			clientHeight: { value: height, configurable: true },
		});
		lookup.resolve.mockResolvedValue(resolved("floor"));
		live().positionState = { lat: 1, lng: 2 };
		await pano.show({ ...loc("floor"), zoom: 0 });
		expect(pano.zoom.value).toBe(pano.zoom.min);
		expect(pano.capture()?.zoom).toBe(0);
		expect(pano.snapshot().zoom).toBe(pano.zoom.min);
		pano.zoom.set(pano.zoom.min + 1e-10);
		expect(pano.capture()?.zoom).toBe(0);
		pano.zoom.set(pano.zoom.min + 0.25);
		expect(pano.capture()?.zoom).toBe(pano.zoom.value);
		await pano.preload({ ...loc("floor"), zoom: 0 });
		expect(pano.zoom.isMin).toBe(true);
		await pano.show({ ...loc("floor"), zoom: 2.5 });
		expect(pano.zoom.value).toBe(2.5);
	});
});

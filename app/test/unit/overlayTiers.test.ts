// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

// Each deck overlay paints into its own container, and the containers share one layer of the
// map, so what draws on top is decided by z-index first and the order they joined second.
const layer = vi.hoisted(() => ({ el: null as unknown as HTMLElement }));

function container(style?: Partial<CSSStyleDeclaration>): HTMLElement {
	const el = document.createElement("div");
	el.style.position = "absolute";
	Object.assign(el.style, style);
	layer.el.appendChild(el);
	return el;
}

vi.mock("@deck.gl/google-maps", () => ({
	GoogleMapsOverlay: class {
		props: { style?: Partial<CSSStyleDeclaration> };
		el: HTMLElement | null = null;
		constructor(props: { style?: Partial<CSSStyleDeclaration> }) {
			this.props = props;
		}
		setMap(map: unknown) {
			if (map) this.el = container(this.props.style);
		}
		setProps() {}
		finalize() {}
	},
}));

vi.mock("@deck.gl/mapbox", () => ({
	MapboxOverlay: class {
		_container: HTMLElement | null = null;
		onAdd() {
			this._container = container();
			return this._container;
		}
		setProps() {}
	},
}));

vi.mock("@/lib/sv/opensv", async () => {
	const mock = (await import("./fixtures/mocks")).googleMapsMock();
	class OverlayView {
		setMap() {}
	}
	Object.assign(mock.google.maps, { OverlayView });
	return mock;
});
vi.mock("@/lib/geo/stackedMapType", async () =>
	(await import("./fixtures/mocks")).stackedMapTypeMock(),
);
vi.mock("maplibre-gl", () => {
	class Map {
		touchZoomRotate = { disableRotation() {} };
		keyboard = { disable() {} };
		on() {}
		once() {}
		remove() {}
		getCanvas() {
			return document.createElement("canvas");
		}
		addControl(control: { onAdd: (map: unknown) => HTMLElement }) {
			control.onAdd(this);
		}
	}
	return { Map, setWorkerUrl() {}, setMaxParallelImageRequests() {} };
});
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "/worker.js" }));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());

import { createGoogleMapHost } from "@/lib/map/googleHost";
import { createMapLibreHost } from "@/lib/map/maplibreHost";
import { DEFAULT_PREFS } from "@/store/mapEmbedPrefs";
import type { MapHost } from "@/lib/map/mapHost";

/** The layer's containers from bottom to top as the browser stacks them, each named by the
 *  order it joined the layer. */
function painted(): number[] {
	const children = [...layer.el.children] as HTMLElement[];
	return children
		.map((el, i) => ({ i, z: Number(el.style.zIndex || 0) }))
		.sort((a, b) => a.z - b.z || a.i - b.i)
		.map(({ i }) => i);
}

const hosts: [string, () => MapHost][] = [
	[
		"google",
		() => createGoogleMapHost(document.createElement("div"), DEFAULT_PREFS, { customStyles: [] }),
	],
	[
		"vector",
		() => createMapLibreHost(document.createElement("div"), DEFAULT_PREFS, { customStyles: [] }),
	],
];

beforeEach(() => {
	layer.el = document.createElement("div");
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	});
});

describe.each(hosts)("overlays on the %s map", (_, makeHost) => {
	it("draw the editor's markers beneath a plugin overlay that opened first", () => {
		const host = makeHost();
		host.createDeckOverlay();
		host.createDeckOverlay("base");
		expect(painted()).toEqual([1, 0]);
	});

	it("keep overlays of one tier in the order they opened", () => {
		const host = makeHost();
		host.createDeckOverlay();
		host.createDeckOverlay();
		expect(painted()).toEqual([0, 1]);
	});
});

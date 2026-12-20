import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const appRequire = createRequire(new URL("../../../app/package.json", import.meta.url));
globalThis.__mma_require = (name) => appRequire(name);
globalThis.document = {
	head: { querySelectorAll: () => [], appendChild: () => {} },
	createElement: () => ({ dataset: {} }),
};

function fakeMap() {
	const overlays = [];
	return {
		overlays,
		createDeckOverlay: () => {
			const overlay = {
				layers: null,
				finalized: false,
				setProps(props) {
					if (props.layers) overlay.layers = props.layers;
				},
				finalize() {
					overlay.finalized = true;
				},
			};
			overlays.push(overlay);
			return overlay;
		},
	};
}

// Mirrors the app's MapHost: `each` runs on the open map and on every map that replaces it.
let current = null;
const bindings = new Set();
const MapHost = {
	get: () => current,
	each(attach) {
		const binding = { attach, detach: current ? attach(current) : undefined };
		bindings.add(binding);
		return () => {
			bindings.delete(binding);
			binding.detach?.();
		};
	},
};
function open(map) {
	for (const binding of bindings) binding.detach?.();
	current = map;
	for (const binding of bindings) binding.detach = map ? binding.attach(map) : undefined;
}

const stored = new Map();
const setting = (key, fallback) => {
	stored.set(key, { value: fallback, listeners: new Set() });
	const s = {
		get: () => stored.get(key).value,
		set: (value) => {
			stored.get(key).value = value;
			for (const listener of stored.get(key).listeners) listener();
		},
		on: (listener) => {
			stored.get(key).listeners.add(listener);
			return () => stored.get(key).listeners.delete(listener);
		},
		use: () => [stored.get(key).value],
	};
	return { ...s, perMap: () => s };
};
const listeners = new Map();
const emit = (event) => listeners.get(event)?.forEach((listener) => listener());
let made = [];
const ramp = (id, shade) => ({
	id,
	name: id,
	stops: [
		{ color: [0, 0, 0], pos: 0 },
		{ color: [shade, shade, shade], pos: 1 },
	],
});

let plugin;
globalThis.MMA = {
	registerPlugin: (p) => {
		plugin = p;
	},
	pluginSetting: (_id, key, fallback) =>
		setting(key, key === "layers" ? [{ visible: true }] : fallback),
	Scene: {
		positions: () => ({ ids: [1], positions: [2, 1] }),
		selected: () => new Set(),
		useSelected: () => new Set(),
	},
	Query: { read: async () => [] },
	Store: { use: () => 0 },
	MapHost,
	selectorForPick: () => ({ type: "Everything" }),
	on: (event, listener) => {
		listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
		return () => listeners.get(event).delete(listener);
	},
	Gradients: {
		custom: () => made,
		find: (id, others = []) =>
			[ramp("classic", 255), ...made, ...others].find((g) => g.id === id),
	},
	gradientSpread: (stops, n) => Array.from({ length: n }, () => stops[0].color),
	evenStops: (colors) => colors.map((color, i) => ({ color, pos: i / (colors.length - 1) })),
	ui: {},
};

await import(new URL("../index.js", import.meta.url).href);

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("draws on the map that is open when it turns on", async () => {
	const map = fakeMap();
	open(map);
	const off = plugin.activate();
	await settle();
	assert.equal(map.overlays.length, 1);
	assert.equal(map.overlays[0].layers.length, 1);
	off();
	assert.ok(map.overlays[0].finalized);
	open(null);
});

test("moves onto the map that replaces the open one", async () => {
	const first = fakeMap();
	open(first);
	const off = plugin.activate();
	await settle();
	const second = fakeMap();
	open(second);
	await settle();
	assert.ok(first.overlays[0].finalized);
	assert.equal(second.overlays.length, 1);
	assert.equal(second.overlays[0].layers.length, 1);
	off();
	open(null);
});

test("turns on before any map is open and draws once one opens", async () => {
	const off = plugin.activate();
	const map = fakeMap();
	open(map);
	await settle();
	assert.equal(map.overlays[0].layers.length, 1);
	off();
	open(null);
});

test("keeps a copy of a gradient made on this device with the map, and keeps it once it is deleted here", async () => {
	const map = fakeMap();
	open(map);
	const off = plugin.activate();
	made = [ramp("mine", 100)];
	const layers = stored.get("layers");
	layers.value = [{ visible: true, gradientId: "mine" }];
	layers.listeners.forEach((listener) => listener());
	assert.deepEqual(stored.get("gradients").value, [ramp("mine", 100)]);

	made = [ramp("mine", 200)];
	emit("gradients:changed");
	assert.deepEqual(stored.get("gradients").value, [ramp("mine", 200)]);

	made = [];
	emit("gradients:changed");
	assert.deepEqual(stored.get("gradients").value, [ramp("mine", 200)]);
	await settle();
	assert.equal(map.overlays[0].layers.length, 1);
	off();
	open(null);
});

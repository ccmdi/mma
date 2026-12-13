// @vitest-environment jsdom
import { createFieldDef } from "@/types";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { FieldDef } from "@/bindings.gen";

const sent = vi.hoisted(() => ({ fields: [] as unknown[] }));
vi.mock("@/lib/commands", async () =>
	(await import("./fixtures/mocks")).cmdProxy({
		pluginFieldsSet: async (fields) => {
			sent.fields.push(fields);
		},
	}),
);

import {
	getFieldDef,
	getAllFieldDefs,
	getKnownFieldKeys,
	getFieldKeys,
	registerPluginFieldDefs,
	unregisterPluginFieldDefs,
	isBuiltinField,
	isWritableField,
	isListableField,
	getBuiltinKeys,
	fieldLabel,
	projectionsForType,
} from "@/lib/data/fieldDefRegistry";
import { subscribe } from "@/lib/events";
import { initLocale } from "@/lib/i18n";
import { pseudo } from "../../scripts/i18n-extract.mjs";

// The user layer is engine state (`MapState.fieldDefs`); the registry only reads it.
const h = vi.hoisted(() => ({ fieldDefs: {} as Record<string, unknown> }));
vi.mock("@/store/store", () => ({
	Store: {
		get: () => ({ fieldDefs: h.fieldDefs }),
	},
}));

function setUserFieldDefs(defs: Record<string, FieldDef>) {
	h.fieldDefs = defs;
}

beforeEach(() => {
	setUserFieldDefs({});
});

// SV field defs live in Rust (`known_field_def`) and reach the registry via the user
// layer (persisted into a map's `extra.fields`). The registry itself hardcodes only
// the builtin/virtual Location fields; user > plugin > builtin resolution.

describe("pickable field keys", () => {
	it("offer the built-ins and the map's own keys, not a plugin's fields the map never had", () => {
		registerPluginFieldDefs({ pluginOnly: createFieldDef("number", { label: "Plugin only" }) });
		setUserFieldDefs({ elevation: createFieldDef("number", { label: "Elevation" }) });
		const keys = getFieldKeys();
		expect(keys).toContain("elevation");
		expect(keys).toContain("panoId");
		expect(keys).toContain("tagCount");
		expect(keys).not.toContain("pluginOnly");
		expect(keys).not.toContain("lat");
		unregisterPluginFieldDefs(["pluginOnly"]);
	});
});

describe("field kinds", () => {
	it("identity fields are builtin, readable, but never writable or listable", () => {
		for (const key of ["lat", "lng", "id"]) {
			expect(isBuiltinField(key)).toBe(true);
			expect(getFieldDef(key)).toBeDefined();
			expect(isWritableField(key)).toBe(false);
			expect(isListableField(key)).toBe(false);
		}
	});

	it("virtual fields are not builtin and not writable", () => {
		expect(isBuiltinField("tagCount")).toBe(false);
		expect(isWritableField("tagCount")).toBe(false);
		expect(isListableField("tagCount")).toBe(true);
		expect(getBuiltinKeys()).not.toContain("tagCount");
	});

	it("panoId is readable and listable but never a bulk-set target", () => {
		expect(isBuiltinField("panoId")).toBe(true);
		expect(isWritableField("panoId")).toBe(false);
		expect(isListableField("panoId")).toBe(true);
	});

	it("kindless builtins are listable and readable but not writable", () => {
		for (const key of ["createdAt", "modifiedAt"]) {
			expect(isBuiltinField(key)).toBe(true);
			expect(isWritableField(key)).toBe(false);
			expect(isListableField(key)).toBe(true);
		}
	});

	it("writable builtins are the three scalar columns, tags, and the pin flag", () => {
		// `tags` is here because it is an ordinary list-valued field, not because it is tags:
		// it has a declared type, so it is writable and listable on the same terms as any other.
		expect(getBuiltinKeys().filter(isWritableField).sort()).toEqual([
			"heading",
			"loadAsPanoId",
			"pitch",
			"tags",
			"zoom",
		]);
	});

	it("extra fields are writable and listable", () => {
		expect(isWritableField("countryCode")).toBe(true);
		expect(isListableField("countryCode")).toBe(true);
		expect(isBuiltinField("countryCode")).toBe(false);
	});
});

describe("lookup", () => {
	it("returns undefined for keys with no def in any layer", () => {
		expect(getFieldDef("plumbus")).toBeUndefined();
		expect(getFieldDef("missingFieldForRegistryTest")).toBeUndefined();
	});
});

describe("plugin defs", () => {
	it("tells the backend every definition the plugins declare, on each change", () => {
		const azimuth = createFieldDef("number", { comparison: { type: "circular", period: 360 } });
		sent.fields = [];
		registerPluginFieldDefs({ azimuthForBackendTest: azimuth });
		expect(sent.fields.at(-1)).toMatchObject({ azimuthForBackendTest: azimuth });
		unregisterPluginFieldDefs(["azimuthForBackendTest"]);
		expect(sent.fields).toHaveLength(2);
		expect(sent.fields.at(-1)).not.toHaveProperty("azimuthForBackendTest");
	});

	it("registers and retrieves plugin field defs", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", { label: "Sun azimuth" }),
		});
		const def = getFieldDef("sunAzimuth");
		expect(def).toBeDefined();
		expect(def!.label).toBe("Sun azimuth");
	});

	it("plugin defs survive a map change", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", { label: "Sun azimuth" }),
		});
		setUserFieldDefs({});
		expect(getFieldDef("sunAzimuth")).toBeDefined();
	});
});

describe("user defs (highest priority)", () => {
	it("overrides plugin defs", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", { label: "Sun azimuth" }),
		});
		setUserFieldDefs({
			sunAzimuth: createFieldDef("number", { label: "My custom label" }),
		});
		expect(getFieldDef("sunAzimuth")!.label).toBe("My custom label");
	});

	it("cleared on map change", () => {
		const key = "userOnly_" + Math.random().toString(36).slice(2);
		setUserFieldDefs({
			[key]: createFieldDef("number", { label: "Custom" }),
		});
		expect(getFieldDef(key)!.label).toBe("Custom");
		setUserFieldDefs({});
		expect(getFieldDef(key)).toBeUndefined();
	});
});

describe("getAllFieldDefs", () => {
	it("merges user and plugin layers", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", { label: "Sun azimuth" }),
		});
		setUserFieldDefs({
			altitude: createFieldDef("number", { label: "Custom alt" }),
			userField: createFieldDef("string", { label: "Custom" }),
		});
		const all = getAllFieldDefs();
		expect(all.altitude.label).toBe("Custom alt");
		expect(all.sunAzimuth.label).toBe("Sun azimuth");
		expect(all.userField.label).toBe("Custom");
	});

	it("drops user defs on map change", () => {
		setUserFieldDefs({ onlyUser: createFieldDef("string", { label: "User" }) });
		expect(getAllFieldDefs().onlyUser).toBeDefined();
		setUserFieldDefs({});
		expect(getAllFieldDefs().onlyUser).toBeUndefined();
	});
});

describe("priority order", () => {
	it("user > plugin", () => {
		registerPluginFieldDefs({
			altitude: createFieldDef("number", { label: "Plugin alt" }),
		});
		expect(getFieldDef("altitude")!.label).toBe("Plugin alt");

		setUserFieldDefs({
			altitude: createFieldDef("number", { label: "User alt" }),
		});
		expect(getFieldDef("altitude")!.label).toBe("User alt");

		setUserFieldDefs({});
		expect(getFieldDef("altitude")!.label).toBe("Plugin alt");
	});
});

// Rust auto-registers a label-less placeholder into the user layer the first time a
// plugin-owned key appears in data (it can't see the plugin layer). That placeholder
// must not shadow the plugin's real label/comparison -- per-attribute fallthrough.
describe("placeholder does not shadow plugin def", () => {
	it("falls through to the plugin label/comparison when the user attr is null", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", {
				label: "Sun azimuth",
				comparison: { type: "circular", period: 360 },
			}),
		});
		// Simulates Rust's inferred placeholder landing in the user layer on first write.
		setUserFieldDefs({ sunAzimuth: createFieldDef("number", { label: null, comparison: null }) });

		const def = getFieldDef("sunAzimuth")!;
		expect(def.label).toBe("Sun azimuth");
		expect(def.comparison).toEqual({ type: "circular", period: 360 });
	});

	it("a real user label still wins over the plugin label", () => {
		registerPluginFieldDefs({ sunAzimuth: createFieldDef("number", { label: "Sun azimuth" }) });
		setUserFieldDefs({ sunAzimuth: createFieldDef("number", { label: "Solar bearing" }) });
		expect(getFieldDef("sunAzimuth")!.label).toBe("Solar bearing");
	});

	it("getAllFieldDefs composes the same way", () => {
		registerPluginFieldDefs({
			sunAzimuth: createFieldDef("number", {
				label: "Sun azimuth",
				comparison: { type: "circular", period: 360 },
			}),
		});
		setUserFieldDefs({ sunAzimuth: createFieldDef("number", { label: null, comparison: null }) });
		const all = getAllFieldDefs();
		expect(all.sunAzimuth.label).toBe("Sun azimuth");
		expect(all.sunAzimuth.comparison).toEqual({ type: "circular", period: 360 });
	});
});

// User-layer changes signal through the `MapState.fieldDefs` reference; only the
// plugin layer (invisible to state) signals through `fields:changed`.
describe("change signals", () => {
	it("plugin layer mutations bump fields:changed", () => {
		let fired = 0;
		const off = subscribe("fields:changed", () => fired++);
		registerPluginFieldDefs({ p: createFieldDef("number", { label: "P" }) });
		expect(fired).toBe(1);

		unregisterPluginFieldDefs(["p"]);
		expect(fired).toBe(2);
		off();
	});

	it("does not bump when unregistering an empty key list", () => {
		let fired = 0;
		const off = subscribe("fields:changed", () => fired++);
		unregisterPluginFieldDefs([]);
		expect(fired).toBe(0);
		off();
	});

	it("getKnownFieldKeys holds its reference until the user layer moves", () => {
		setUserFieldDefs({ a: createFieldDef("number", { label: "A" }) });
		const held = getKnownFieldKeys();
		expect(getKnownFieldKeys()).toBe(held);
		setUserFieldDefs({ a: createFieldDef("number", { label: "A" }) });
		expect(getKnownFieldKeys()).not.toBe(held);
		expect([...getKnownFieldKeys()]).toEqual(["a"]);
	});
});

describe("fieldLabel", () => {
	beforeEach(async () => {
		await initLocale("en-XA");
	});

	it("translates the label, wherever the layer it came from", async () => {
		registerPluginFieldDefs({ sunAzimuth: createFieldDef("number", { label: "Altitude" }) });
		expect(fieldLabel("sunAzimuth")).toBe(pseudo("Altitude"));
		expect(fieldLabel("lat")).toBe(pseudo("Latitude"));
		await initLocale("en");
		expect(fieldLabel("lat")).toBe("Latitude");
	});

	it("sentence-cases an unlabelled key rather than translating it", () => {
		expect(fieldLabel("sun_azimuth_raw")).toBe("Sun azimuth raw");
		expect(fieldLabel("someCustomKey")).toBe("Some custom key");
	});
});

describe("projectionsForType", () => {
	// The catalog of grouping keys (UI + KeySpec mapping); key derivation itself lives in
	// Rust (selections.rs), parity-tested in selections.test.rs.
	it("filters projections by field type", () => {
		expect(projectionsForType("string").map((p) => p.id)).toEqual(["value"]);
		expect(projectionsForType("enum").map((p) => p.id)).toEqual(["value"]);
		expect(projectionsForType("number").map((p) => p.id)).toEqual(["value"]);
		expect(projectionsForType("month").map((p) => p.id)).toEqual(["value", "year", "monthOfYear"]);
		expect(projectionsForType("date").map((p) => p.id)).toEqual([
			"day",
			"yearMonth",
			"year",
			"monthOfYear",
			"hourOfDay",
		]);
	});
});

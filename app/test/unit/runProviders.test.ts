import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { KeySpec, ProcedureProgress } from "@/bindings.gen";
import type { Selector } from "@/types";

// Bulk work is selector-first: JS never reads rows, it hands the Rust engine a set of
// provider declarations plus the caller's Selector. These mocks record every declaration.
const h = vi.hoisted(() => ({
	decls: [] as {
		id: string;
		select: Selector;
		fields: string[];
		requires: string[];
		invalidates: Record<string, string[]>;
		config: string | null;
		sink: string;
		force: boolean | null;
	}[],
	total: 5,
	failed: 0,
	skipped: 0,
	/// When set, the exact progress payloads the engine emits, in order, instead of one
	/// finished snapshot per declaration. Must end with every declaration finished.
	script: [] as Omit<ProcedureProgress, "runId">[],
	enrichFields: null as string[] | null,
	onProgress: null as ((p: unknown) => void) | null,
	onResult: null as ((p: unknown) => void) | null,
	resultCbs: [] as ((e: { payload: unknown }) => void)[],
	/// Answers a collect provider delivers, per provider id.
	answers: {} as Record<string, { id: number; json: string }[]>,
	/// Ids a provider fails, per provider id.
	failedIds: {} as Record<string, number[]>,
	queries: [] as {
		procedure: { entry: string; inflight: number | null; config: string | null };
		input: string;
		cancel: number | null;
	}[],
	targets: [] as unknown[],
	cancelled: [] as number[],
	reservedRuns: [] as number[],
	queryAnswer: ((input: string) => Promise.resolve(input)) as (i: string) => Promise<string>,
	runHook: null as ((runId: number) => void) | null,
	fieldOps: [] as { selector: Selector; op: unknown }[],
	registered: {} as Record<
		string,
		Record<string, unknown> & { fields: string[]; provides: string[] }
	>,
}));

vi.mock("@/lib/util/log", () => ({
	log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, trace: () => {} },
}));
vi.mock("@/lib/i18n", () => ({
	msg: (s: string) => s,
	t: (s: string) => s,
	getLocale: () => "en",
}));
vi.mock("@/lib/util/toast", () => ({ toast: () => {} }));
vi.mock("@/lib/sv/streetView", async (original) => ({
	StreetView: {
		...(await original<typeof import("@/lib/sv/streetView")>()).StreetView,
		metadata: async () => [],
	},
}));

vi.mock("@/store/edit", () => ({
	Edit: {
		work: async (selector: Selector, op: unknown) => {
			h.fieldOps.push({ selector, op });
			return { changed: 2, failed: [] };
		},
	},
}));
vi.mock("@/store/store", () => ({
	Store: {
		get: () => ({
			map: { settings: { enrichMetadata: true, enrichFields: h.enrichFields } },
		}),
	},
}));
vi.mock("@/store/location", () => ({
	Location: {
		update: async () => {},
	},
}));

// The real fieldDefs module runs here, so the field catalog it reads has to be present.
vi.mock("@/bindings.consts", () => ({
	SCRATCH_MAP_ID: "scratch",
	DEFAULT_MARKER_COLOR: [42, 42, 42],
	LocationFlag: { None: 0, LoadAsPanoId: 1, Informational: 2 },
	PanoType: { Official: 2, Unknown: 3, UserUploaded: 10 },
	OFFICIAL_ID_PATTERN: "^[-_A-Za-z0-9]{21}[AQgw]$",
	ValidationFlag: {},
	BUILTIN_FIELDS: {
		panoId: { label: "Pano ID", type: "string", kind: null, comparison: null },
		heading: { label: "Heading", type: "number", kind: "writable", comparison: null },
	},
	KNOWN_FIELDS: [
		{ key: "altitude", type: "number", label: "Altitude", defaultOff: false },
		{ key: "countryCode", type: "string", label: "Country code", defaultOff: false },
		{ key: "cameraType", type: "enum", label: "Camera type", defaultOff: false },
		{ key: "panoType", type: "enum", label: "Pano type", defaultOff: false },
		{ key: "imageDate", type: "month", label: "Image date", defaultOff: false },
		{ key: "datetime", type: "date", label: "Exact date", defaultOff: true },
		{ key: "timezone", type: "enum", label: "Timezone", defaultOff: true },
		{ key: "drivingDirection", type: "number", label: "Driving direction", defaultOff: true },
		{ key: "uploaderName", type: "string", label: "Uploader", defaultOff: true },
		{ key: "coverageDates", type: "array", label: "Coverage dates", defaultOff: true },
		{ key: "subdivision", type: "string", label: "Subdivision", defaultOff: true },
	].map((f) => ({ ...f, values: [], labels: [], circularPeriod: null })),
}));

vi.mock("@/bindings.gen", () => ({
	events: {
		procedureProgress: {
			listen: (cb: (e: { payload: unknown }) => void) => {
				h.onProgress = (p) => cb({ payload: p });
				return Promise.resolve(() => {});
			},
		},
		procedureResult: {
			listen: (cb: (e: { payload: unknown }) => void) => {
				h.resultCbs.push(cb);
				h.onResult = (p) => {
					for (const c of [...h.resultCbs]) c({ payload: p });
				};
				return Promise.resolve(() => {
					h.resultCbs = h.resultCbs.filter((c) => c !== cb);
				});
			},
		},
	},
}));

vi.mock("@/lib/commands", () => ({
	cmd: {
		pluginFieldsSet: async () => {},
		checkBorderFile: async () => true,
		downloadBorderFile: async () => {},
		providerRegister: async (def: (typeof h.registered)[string] & { id: string }) => {
			h.registered[def.id] = def;
		},
		providerUnregister: async (id: string) => {
			delete h.registered[id];
		},
		// The engine expands a provider item from what the provider registered.
		procedureRun: (
			items: ({ kind: string; id: string } & Record<string, unknown>)[],
			target: unknown,
			runId: number,
		) => {
			const decls = items.map((item) => {
				if (item.kind === "procedure") return item as unknown as (typeof h.decls)[number];
				const def = h.registered[item.id];
				if (!def) throw new Error(`no provider '${item.id}' is registered`);
				return {
					...def,
					id: item.id,
					select: item.select,
					fields: [...((item.fields as string[] | null) ?? def.fields), ...def.provides],
					config: (item.config as string | null) ?? def.config,
					sink: "patch",
					force: (item.force as boolean | null) ?? null,
				} as unknown as (typeof h.decls)[number];
			});
			h.decls.push(...decls);
			h.targets.push(target ?? null);
			queueMicrotask(() => {
				h.runHook?.(runId);
				for (const d of decls) {
					const entries = h.answers[d.id] ?? [];
					const failed = h.failedIds[d.id] ?? [];
					if (entries.length || failed.length)
						h.onResult?.({ runId, providerId: d.id, entries, failed });
				}
				if (h.script.length > 0) {
					for (const p of h.script) h.onProgress?.({ runId, ...p });
					return;
				}
				for (const d of decls)
					h.onProgress?.({
						runId,
						providerId: d.id,
						done: h.total,
						total: h.total,
						failed: h.failed,
						skipped: h.skipped,
						finished: true,
					});
			});
			return Promise.resolve(null);
		},
		runCancel: (runId: number) => {
			h.cancelled.push(runId);
			return Promise.resolve();
		},
		runReserve: () => {
			const runId = 100 + h.reservedRuns.length;
			h.reservedRuns.push(runId);
			return Promise.resolve(runId);
		},
		procedureQuery: (
			procedure: (typeof h.queries)[number]["procedure"],
			input: string,
			cancel: number | null,
		) => {
			h.queries.push({ procedure, input, cancel });
			return h.queryAnswer(input);
		},
	},
}));

import { Procedure, type ProcedurePart, type ProcedureSpec } from "@/lib/data/procedure";
import { Provider } from "@/lib/data/provider";
import { disposePlugin, runAsPlugin } from "@/plugins/scope";
import { getDefaultEnrichKeys } from "@/lib/data/fieldDefs";
import { enrich } from "@/lib/sv/providers";
import { StreetView } from "@/lib/sv/streetView";
import {
	BUILTIN_PROVIDERS,
	enrichRuns,
	panoResolveProvider,
	svMetaProvider,
} from "@/lib/sv/providers";
const plainProvider: Provider = {
	id: "prov",
	label: "Prov",
	fieldDefs: {
		altitude: { type: "number", label: "Altitude", values: null, comparison: null },
	},
	procedure: { entry: "res://p.js", batch: { mode: "chunk", size: 10 } },
};

const coreProvider: Provider = {
	id: "core",
	label: "Core",
	provides: ["panoId"],
	procedure: { entry: "res://procedures/c.js", batch: { mode: "chunk", size: 10 } },
};

for (const p of BUILTIN_PROVIDERS) void Provider.register(p);

/** Run providers the way a plugin would: registered first, then run by id. */
const runRegistered: typeof Provider.run = (runs, selector, opts) => {
	runAsPlugin("test-providers", () => {
		for (const { provider } of runs) void Provider.register(provider);
	});
	return Provider.run(runs, selector, opts);
};
afterEach(() => disposePlugin("test-providers"));

beforeEach(() => {
	h.decls = [];
	h.total = 5;
	h.failed = 0;
	h.skipped = 0;
	h.script = [];
	h.enrichFields = null;
	h.queries = [];
	h.cancelled = [];
	h.reservedRuns = [];
	h.answers = {};
	h.failedIds = {};
	h.queryAnswer = (input) => Promise.resolve(input);
	h.runHook = null;
	h.resultCbs = [];
	h.targets = [];
	h.fieldOps = [];
});

const ids = () => h.decls.map((d) => d.id);

const collectSpec: ProcedureSpec = {
	entry: "res://q.js",
	batch: { mode: "perRow" },
	sink: "collect",
};

describe("answers reach the caller", () => {
	it("a one-off run declares the sink its procedure asks for", async () => {
		await Procedure.run(collectSpec, { type: "Everything" }, { id: "collect" });
		expect(h.decls[0].sink).toBe("collect");
	});

	it("a provider run always patches", async () => {
		await runRegistered([{ provider: plainProvider }], { type: "Everything" });
		expect(h.decls[0].sink).toBe("patch");
	});

	it("Procedure.run borrows a writing procedure for its answers alone, typed by its spec", async () => {
		h.answers = { core: [{ id: 1, json: '{"panoId":"ABC"}' }] };
		const spec = coreProvider.procedure as ProcedureSpec<{ panoId: string }>;
		const run = await Procedure.run(spec, { type: "Everything" }, { id: "core", sink: "collect" });
		expect(h.decls[0]).toMatchObject({ id: "core", sink: "collect", fields: [] });
		expect(run.collected?.[0].value.panoId).toBe("ABC");
	});

	it("hands back every delivered entry, parsed", async () => {
		h.answers = {
			collect: [
				{ id: 1, json: "3" },
				{ id: 2, json: '{"panoId":"ABC"}' },
			],
		};
		const run = await Procedure.run(collectSpec, { type: "Everything" }, { id: "collect" });
		expect(run.collected).toEqual([
			{ id: 1, value: 3 },
			{ id: 2, value: { panoId: "ABC" } },
		]);
	});

	it("leaves `collected` off a provider that wrote its results", async () => {
		const run = await runRegistered([{ provider: plainProvider }], { type: "Everything" });
		expect(run.prov.collected).toBeUndefined();
	});

	it("drops an entry that is not JSON rather than the run", async () => {
		h.answers = { collect: [{ id: 1, json: "not json" }] };
		const run = await Procedure.run(collectSpec, { type: "Everything" }, { id: "collect" });
		expect(run.collected).toEqual([{ id: 1, value: null }]);
	});
});

describe("Provider.run hands the engine the caller's selector", () => {
	it("passes the run selector through when the procedure declares no select of its own", async () => {
		const selector: Selector = { type: "Manual", locations: [1, 2] };
		await runRegistered([{ provider: plainProvider }], selector);

		expect(h.decls).toHaveLength(1);
		expect(h.decls[0].select).toEqual(selector);
	});

	it("drops a provider whose every field was deselected", async () => {
		await runRegistered([{ provider: plainProvider, fields: [] }], { type: "Everything" });
		expect(h.decls).toEqual([]);
	});

	it("keeps a provider with no fieldDefs whatever the field selection is", async () => {
		await runRegistered([{ provider: coreProvider, fields: [] }], { type: "Everything" });
		expect(ids()).toEqual(["core"]);
		expect(h.decls[0].fields).toEqual(["panoId"]);
	});

	it("lets the caller override the config the procedure declares", async () => {
		const withConfig: Provider = {
			...coreProvider,
			id: "withConfig",
			procedure: { ...coreProvider.procedure, config: { radius: 50 } },
		};
		await runRegistered([{ provider: withConfig, config: { radius: 999 } }], {
			type: "Everything",
		});
		expect(h.decls[0].config).toBe(JSON.stringify({ radius: 999 }));

		h.decls = [];
		await runRegistered([{ provider: withConfig }], { type: "Everything" });
		expect(h.decls[0].config).toBe(JSON.stringify({ radius: 50 }));
	});

	it("reports a success count and the failed ids", async () => {
		h.total = 10;
		h.failed = 3;
		h.failedIds = { prov: [4, 8, 9] };
		const result = await runRegistered([{ provider: plainProvider }], { type: "Everything" });
		expect(result.prov).toMatchObject({ succeeded: 7, failed: [4, 8, 9] });
	});
});

describe("the implicit provider set", () => {
	it("holds every field-producing provider and no core-column one", () => {
		const set = enrichRuns(null).map((r) => r.provider.id);
		expect(set).toEqual(expect.arrayContaining(["svMeta", "exactDate", "timezone", "subdivision"]));
		expect(set).not.toContain("panoResolve");
		expect(set).not.toContain("headingRoad");
	});

	it("enrich resolves pano ids first, then every active field provider", async () => {
		// The default field set is the opt-out one, so only the metadata pass joins.
		await enrich({ type: "Everything" });
		expect(ids()).toEqual(["panoResolve", "svMeta"]);

		h.decls = [];
		h.enrichFields = ["imageDate", "datetime", "timezone", "subdivision"];
		await enrich({ type: "Everything" });
		expect(ids()[0]).toBe("panoResolve");
		expect(ids()).toEqual(
			expect.arrayContaining(["svMeta", "exactDate", "timezone", "subdivision"]),
		);
		expect(ids()).not.toContain("headingRoad");
	});

	it("enrich resolves a pano only for a row still lacking a wanted field", async () => {
		await enrich({ type: "Everything" });
		expect(h.decls[0].id).toBe("panoResolve");
		const json = JSON.stringify(h.decls[0].select);
		for (const key of getDefaultEnrichKeys()) expect(json).toContain(`"${key}"`);
		expect(json).toContain('"nothas"');
	});

	it("a forced enrich re-derives fields but never re-resolves a stored pano", async () => {
		await enrich({ type: "Everything" }, { force: true });
		expect(h.decls[0].id).toBe("panoResolve");
		expect(h.decls[0].force).toBe(false);
		expect(h.decls[0].select).toEqual({ type: "Everything" });
	});

	it("the single-location path runs no core-column provider", async () => {
		await runRegistered(enrichRuns(null, ["svMeta"]), {
			type: "Locations",
			locations: [42],
			name: null,
		});
		expect(ids()).not.toContain("panoResolve");
		expect(ids()).not.toContain("svMeta");
		for (const d of h.decls)
			expect(d.select).toEqual({ type: "Locations", locations: [42], name: null });
	});
});

describe("the bulk operations name their own providers", () => {
	it("StreetView.pin resolves unpinned rows from official coverage, then sets the flag", async () => {
		const out = await StreetView.pin({ type: "Everything" });
		expect(ids()).toEqual(["panoResolve"]);
		const resolve = h.decls[0];
		// The closest pano can be a photosphere, and a bulk pin must never relocate rows onto one.
		expect(resolve.config).toBe(JSON.stringify({ sources: [2] }));
		expect(resolve.force).toBe(false);
		expect(JSON.stringify(resolve.select)).toContain('"loadAsPanoId"');
		expect(h.fieldOps).toHaveLength(1);
		expect(h.fieldOps[0].op).toEqual({ kind: "set", key: "loadAsPanoId", value: true });
		const pinTarget = JSON.stringify(h.fieldOps[0].selector);
		expect(pinTarget).toContain('"field":"panoId"');
		expect(pinTarget).toContain('"op":"has"');
		expect(out).toEqual({ succeeded: 2, failed: [], resolved: 5 });
	});

	it("a capture pick forces the resolve so stored panos reach it", async () => {
		await StreetView.pin({ type: "Everything" }, { capture: "newest" });
		const resolve = h.decls[0];
		expect(resolve.config).toBe(JSON.stringify({ sources: [2], capture: "newest" }));
		expect(resolve.force).toBe(true);
		expect(JSON.stringify(resolve.select)).toContain('"loadAsPanoId"');
	});

	it("without force the resolve only sees rows that are not already pinned", async () => {
		await StreetView.pin({ type: "Everything" });
		const json = JSON.stringify(h.decls[0].select);
		expect(json).toContain('"Invert"');
		expect(json).toContain('"loadAsPanoId"');
		expect(json).toContain('"has"');
	});

	it("force re-resolves already pinned rows too", async () => {
		await StreetView.pin({ type: "Everything" }, { force: true });
		expect(h.decls[0].force).toBe(true);
		expect(h.decls[0].select).toEqual({ type: "Everything" });
	});

	it("without the resolve step only the flag is written", async () => {
		const out = await StreetView.pin({ type: "Everything" }, { resolve: false });
		expect(ids()).toEqual([]);
		expect(h.fieldOps).toHaveLength(1);
		expect(out).toEqual({ succeeded: 2, failed: [], resolved: 0 });
	});

	it("a row the resolve fails is offered back", async () => {
		h.failedIds = { panoResolve: [3, 9] };
		const out = await StreetView.pin({ type: "Everything" }, { force: true });
		expect(out.failed).toEqual([3, 9]);
	});

	it("StreetView.panHeading runs panoResolve then headingRoad, with the direction", async () => {
		const out = await StreetView.panHeading({ type: "Everything" }, "backwards");
		expect(ids()).toEqual(["panoResolve", "headingRoad"]);
		expect(h.decls[1].config).toBe(JSON.stringify({ direction: "backwards" }));
		expect(out.succeeded).toBe(5);
	});

	it("panoResolve declares panoId, so the engine schedules it before its consumers", () => {
		expect(panoResolveProvider.provides).toEqual(["panoId"]);
		expect(panoResolveProvider.fieldDefs).toBeUndefined();
		expect(panoResolveProvider.procedure.entry).toBe("res://procedures/panoResolve.js");
	});
});

describe("a provider's config type", () => {
	it("checks the declared config and every override against one type", () => {
		const typed: Provider<unknown, { direction: "forwards" | "backwards" }> = {
			id: "typed",
			label: "Typed",
			procedure: {
				entry: "res://t.js",
				batch: { mode: "perRow" },
				config: { direction: "forwards" },
			},
		};
		const compileOnly = () => {
			void runRegistered([{ provider: typed, config: { direction: "backwards" } }], {
				type: "Everything",
			});
			void runRegistered(
				// @ts-expect-error a key the procedure's config does not have
				[{ provider: typed, config: { speed: 1 } }],
				{ type: "Everything" },
			);
			void Procedure.run(
				typed.procedure,
				{ type: "Everything" },
				// @ts-expect-error a value the procedure's config does not accept
				{ id: "typed", config: { direction: "sideways" } },
			);
			const wrong: Provider<unknown, { direction: "forwards" | "backwards" }> = {
				id: "wrong",
				label: "Wrong",
				// @ts-expect-error the declared config is checked where it is written
				procedure: { entry: "res://t.js", batch: { mode: "perRow" }, config: { direction: 1 } },
			};
			return wrong;
		};
		expect(compileOnly).toBeTypeOf("function");
	});
});

describe("the query surface", () => {
	const Q = { entry: "res://q.js", batch: { mode: "perRow" } } satisfies ProcedureSpec;

	it("carries JSON both ways and only sends a config when one is given", async () => {
		h.queryAnswer = () => Promise.resolve('{"ok":true}');
		expect(await Procedure.query(Q, { op: "label" })).toEqual({ ok: true });
		expect(h.queries).toEqual([
			{
				procedure: expect.objectContaining({ entry: "res://q.js", config: null }) as unknown,
				input: '{"op":"label"}',
				cancel: null,
			},
		]);
	});

	it("asks within the network limits the procedure declares for its runs", async () => {
		h.queryAnswer = () => Promise.resolve("[]");
		await Procedure.query(
			{ ...Q, inflight: 192, retry: { attempts: 2, on: [429] }, config: { radius: 50 } },
			{ op: "at" },
		);
		expect(h.queries[0].procedure).toEqual({
			entry: "res://q.js",
			rate: null,
			retry: { attempts: 2, on: [429] },
			inflight: 192,
			config: '{"radius":50}',
		});
	});

	it("names a query by a run id the engine reserves, cancels it on abort, and rejects with the reason", async () => {
		const ac = new AbortController();
		let answer = () => {};
		h.queryAnswer = () => new Promise<string>((resolve) => (answer = () => resolve("[]")));
		const pending = Procedure.query(Q, { op: "at" }, { signal: ac.signal });
		await vi.waitFor(() => expect(h.queries).toHaveLength(1));
		expect(h.queries[0].cancel).toBe(h.reservedRuns[0]);
		ac.abort();
		expect(h.cancelled).toEqual([h.reservedRuns[0]]);
		answer();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});

	it("a call with nothing to cancel or stream reserves no run id", async () => {
		h.queryAnswer = () => Promise.resolve("[]");
		await Procedure.query(Q, { op: "at" });
		expect(h.queries[0].cancel).toBeNull();
		expect(h.reservedRuns).toEqual([]);
	});

	it("asks the field's provider for display labels", async () => {
		void Provider.register({
			id: "labelled",
			label: "Labelled",
			defaultOff: true,
			procedure: { entry: "res://procedures/labelled.js", batch: { mode: "perRow" } },
			fieldDefs: {
				labelledField: { type: "string", label: "L", values: null, comparison: null },
			},
		});
		h.queryAnswer = () => Promise.resolve('["\u00a9 2019","\u00a9 2022"]');

		expect(await Provider.labels("labelledField", ["2019", "2022"])).toEqual([
			"\u00a9 2019",
			"\u00a9 2022",
		]);
		expect(JSON.parse(h.queries[0].input)).toEqual({
			op: "label",
			field: "labelledField",
			values: ["2019", "2022"],
		});
	});

	it("keeps the raw keys when the module has no query, throws, or answers wrong", async () => {
		// No provider owns this field at all.
		expect(await Provider.labels("unowned", ["a"])).toEqual(["a"]);
		expect(h.queries).toEqual([]);

		h.queryAnswer = () => Promise.reject(new Error("module exports no `query`"));
		expect(await Provider.labels("labelledField", ["a", "b"])).toEqual(["a", "b"]);

		h.queryAnswer = () => Promise.resolve('["only one"]');
		expect(await Provider.labels("labelledField", ["a", "b"])).toEqual(["a", "b"]);

		h.queryAnswer = () => Promise.resolve('{"error":"nope"}');
		expect(await Provider.labels("labelledField", ["a"])).toEqual(["a"]);
	});

	it("never queries for an empty key set", async () => {
		expect(await Provider.labels("labelledField", [])).toEqual([]);
		expect(h.queries).toEqual([]);
	});

	it("names month-of-year tokens itself rather than asking the procedure", async () => {
		const spec: KeySpec = { kind: "datePart", part: "monthOfYear", tzLocal: false };
		expect(await Provider.labels("labelledField", ["01", "07", "12"], spec)).toEqual([
			"January",
			"July",
			"December",
		]);
		expect(h.queries).toEqual([]);
	});

	it("has no per-row transform hook: display formatting is a module query", () => {
		const provider: Provider = {
			id: "no-transform",
			label: "No transform",
			procedure: { entry: "res://procedures/x.js", batch: { mode: "perRow" } },
			// @ts-expect-error Provider.transform was deleted in favour of `query`.
			transform: () => null,
		};
		expect(provider.id).toBe("no-transform");
	});
});

// --- Progress ---------------------------------------------------------------------
// The bar reports rows finished through every provider in the run: skipped rows leave
// both sides of the fraction, and the slowest provider's count is the bar.

const provA: Provider = {
	id: "provA",
	label: "Prov A",
	provides: ["panoId"],
	procedure: { entry: "res://a.js", batch: { mode: "perRow" } },
};

const provB: Provider = {
	id: "provB",
	label: "Prov B",
	requires: ["panoId"],
	provides: ["heading"],
	procedure: { entry: "res://b.js", batch: { mode: "perRow" } },
};

type Tick = [number, number];

/** Run `providers` against a scripted engine event stream, collecting every `onProgress`.
 *  The first report is always the pre-engine waiting snapshot, asserted here once; the
 *  returned ticks are the scripted ones. */
async function ticks(providers: Provider[], script: Omit<ProcedureProgress, "runId">[]) {
	h.script = script;
	const seen: Tick[] = [];
	await runRegistered(
		providers.map((provider) => ({ provider })),
		{ type: "Everything" },
		{ onProgress: (done, total) => seen.push([done, total]) },
	);
	expect(seen[0]).toEqual([0, 0]);
	return seen.slice(1);
}

const step = (
	providerId: string,
	done: number,
	total: number,
	rest: Partial<ProcedureProgress> = {},
): Omit<ProcedureProgress, "runId"> => ({
	providerId,
	done,
	total,
	failed: 0,
	skipped: 0,
	finished: false,
	...rest,
});

describe("the progress bar counts real work", () => {
	it("drops skipped rows from both sides of the fraction", async () => {
		expect(
			await ticks(
				[provA],
				[
					step("provA", 4, 10, { skipped: 4 }),
					step("provA", 7, 10, { skipped: 4 }),
					step("provA", 10, 10, { skipped: 4, finished: true }),
				],
			),
		).toEqual([
			[0, 6],
			[3, 6],
			[6, 6],
		]);
	});

	it("shrinks the denominator as later pages discover more skipped rows", async () => {
		const seen = await ticks(
			[provA],
			[
				step("provA", 2, 100, { skipped: 0 }),
				step("provA", 40, 100, { skipped: 30 }),
				step("provA", 100, 100, { skipped: 80, finished: true }),
			],
		);
		expect(seen.map(([, total]) => total)).toEqual([100, 70, 20]);
		expect(seen.map(([done]) => done)).toEqual([2, 10, 20]);
	});

	it("reports no work at all when every row is skipped", async () => {
		expect(await ticks([provA], [step("provA", 10, 10, { skipped: 10, finished: true })])).toEqual([
			[0, 0],
		]);
	});

	it("never reports a run it was not asked to make", async () => {
		const seen: Tick[] = [];
		// Every field of the only provider was deselected, so no provider ever starts.
		const result = await runRegistered(
			[{ provider: plainProvider, fields: [] }],
			{ type: "Everything" },
			{ onProgress: (done, total) => seen.push([done, total]) },
		);
		expect(seen).toEqual([]);
		expect(result).toEqual({});
	});
});

describe("the progress bar is rows finished through every provider", () => {
	it("stays on the slowest provider, so it is monotonic across the whole run", async () => {
		expect(
			await ticks(
				[provA, provB],
				[
					step("provA", 5, 10),
					step("provA", 10, 10, { finished: true }),
					step("provB", 3, 10),
					step("provB", 10, 10, { finished: true }),
				],
			),
		).toEqual([
			// provB has not started, so nothing is finished through every provider yet.
			[0, 10],
			[0, 10],
			[3, 10],
			[10, 10],
		]);
	});

	it("combines concurrent providers as min over one row universe, never a sum", async () => {
		expect(
			await ticks(
				[provA, { ...provB, requires: [], provides: ["heading"] }],
				[
					step("provA", 2, 10),
					step("provB", 1, 10),
					step("provA", 10, 10, { finished: true }),
					step("provB", 5, 10),
					step("provB", 10, 10, { finished: true }),
				],
			),
		).toEqual([
			[0, 10],
			[1, 10],
			[1, 10],
			[5, 10],
			[10, 10],
		]);
	});

	it("hands every labeled provider's own counts to the caller, zeros before it starts", async () => {
		h.script = [
			step("provA", 2, 10),
			step("provB", 1, 10, { failed: 1 }),
			step("provA", 10, 10, { finished: true }),
			step("provB", 10, 10, { failed: 1, finished: true }),
		];
		const parts: ProcedurePart[][] = [];
		await runRegistered(
			[provA, { ...provB, requires: [], provides: ["heading"] }].map((provider) => ({ provider })),
			{ type: "Everything" },
			{ onProgress: (_d, _t, p) => parts.push(p) },
		);
		expect(parts[0]).toEqual([
			{ label: "Prov A", done: 0, total: 0, failed: 0, finished: false },
			{ label: "Prov B", done: 0, total: 0, failed: 0, finished: false },
		]);
		expect(parts[1]).toEqual([
			{ label: "Prov A", done: 2, total: 10, failed: 0, finished: false },
			{ label: "Prov B", done: 0, total: 0, failed: 0, finished: false },
		]);
		expect(parts[2]).toEqual([
			{ label: "Prov A", done: 2, total: 10, failed: 0, finished: false },
			{ label: "Prov B", done: 1, total: 10, failed: 1, finished: false },
		]);
		expect(parts[3]).toEqual([
			{ label: "Prov A", done: 10, total: 10, failed: 0, finished: true },
			{ label: "Prov B", done: 1, total: 10, failed: 1, finished: false },
		]);
	});

	it("tracks only itself on a single-provider run", async () => {
		expect(
			await ticks([provA], [step("provA", 3, 8), step("provA", 8, 8, { finished: true })]),
		).toEqual([
			[3, 8],
			[8, 8],
		]);
	});

	it("a provider that skipped everything does not pin the bar at zero", async () => {
		expect(
			await ticks(
				[provA, { ...provB, requires: [], provides: ["heading"] }],
				[
					step("provA", 10, 10, { skipped: 10, finished: true }),
					step("provB", 4, 10),
					step("provB", 10, 10, { finished: true }),
				],
			),
		).toEqual([
			[0, 0],
			[4, 10],
			[10, 10],
		]);
	});

	it("keeps success counts on raw engine totals, not the bar's net ones", async () => {
		h.script = [step("provA", 10, 10, { failed: 3, skipped: 2, finished: true })];
		const result = await runRegistered([{ provider: provA }], { type: "Everything" });
		expect(result.provA).toMatchObject({ succeeded: 5 });
	});
});

describe("aborting a run", () => {
	it("cancels the engine run and rejects", async () => {
		h.script = [
			{ providerId: "svMeta", done: 0, total: 1, failed: 0, skipped: 0, finished: false },
		];
		const ac = new AbortController();
		const run = runRegistered(
			[{ provider: svMetaProvider }],
			{ type: "Everything" },
			{
				signal: ac.signal,
			},
		);
		const settled = run.catch((e) => e);
		await new Promise((r) => setTimeout(r));
		ac.abort();
		expect(await settled).toBeInstanceOf(Error);
		expect(h.cancelled).toContain(h.reservedRuns[0]);
	});
});

// --- Dependency chain ----------------------------------------------------------------

const chainA: Provider = {
	id: "chainA",
	label: "Chain A",
	provides: ["fieldA"],
	procedure: { entry: "res://chainA.js", batch: { mode: "perRow" } },
};

const chainB: Provider = {
	id: "chainB",
	label: "Chain B",
	requires: ["fieldA"],
	provides: ["fieldB"],
	procedure: { entry: "res://chainB.js", batch: { mode: "perRow" } },
};

const chainC: Provider = {
	id: "chainC",
	label: "Chain C",
	requires: ["fieldB"],
	provides: ["fieldC"],
	procedure: { entry: "res://chainC.js", batch: { mode: "perRow" } },
};

describe("provider dependency declarations propagate requires through a chain", () => {
	it("each declaration carries its own requires array for the engine to gate on", async () => {
		await runRegistered(
			[chainA, chainB, chainC].map((provider) => ({ provider })),
			{ type: "Everything" },
		);
		const byId = Object.fromEntries(h.decls.map((d) => [d.id, d]));
		expect(byId.chainA.requires).toEqual([]);
		expect(byId.chainB.requires).toEqual(["fieldA"]);
		expect(byId.chainC.requires).toEqual(["fieldB"]);
	});

	it("all providers are declared regardless of the order they were handed in", async () => {
		await runRegistered(
			[chainC, chainA, chainB].map((provider) => ({ provider })),
			{ type: "Everything" },
		);
		expect(ids()).toEqual(expect.arrayContaining(["chainA", "chainB", "chainC"]));
		expect(h.decls).toHaveLength(3);
	});

	it("progress counts a row done only after every provider in the chain has passed it", async () => {
		expect(
			await ticks(
				[chainA, chainB, chainC],
				[
					step("chainA", 5, 10),
					step("chainA", 10, 10, { finished: true }),
					step("chainB", 3, 10),
					step("chainB", 10, 10, { finished: true }),
					step("chainC", 7, 10),
					step("chainC", 10, 10, { finished: true }),
				],
			),
		).toEqual([
			[0, 10],
			[0, 10],
			[0, 10],
			[0, 10],
			[7, 10],
			[10, 10],
		]);
	});

	it("an upstream failure that skips all downstream work still completes the run", async () => {
		h.script = [
			step("chainA", 10, 10, { failed: 10, finished: true }),
			step("chainB", 10, 10, { skipped: 10, finished: true }),
			step("chainC", 10, 10, { skipped: 10, finished: true }),
		];
		h.failedIds = { chainA: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
		const result = await runRegistered(
			[chainA, chainB, chainC].map((provider) => ({ provider })),
			{ type: "Everything" },
		);
		expect(result.chainA.succeeded).toBe(0);
		expect(result.chainA.failed).toHaveLength(10);
		expect(result.chainB.succeeded).toBe(0);
		expect(result.chainC.succeeded).toBe(0);
	});

	it("per-provider parts stay at zero for providers gated behind an unfinished one", async () => {
		h.script = [
			step("chainA", 5, 10),
			step("chainA", 10, 10, { finished: true }),
			step("chainB", 4, 10),
			step("chainB", 10, 10, { finished: true }),
			step("chainC", 10, 10, { finished: true }),
		];
		const parts: ProcedurePart[][] = [];
		await runRegistered(
			[chainA, chainB, chainC].map((provider) => ({ provider })),
			{ type: "Everything" },
			{ onProgress: (_d, _t, p) => parts.push(p) },
		);
		expect(parts[0].map((p) => [p.label, p.done])).toEqual([
			["Chain A", 0],
			["Chain B", 0],
			["Chain C", 0],
		]);
		expect(parts[1].map((p) => [p.label, p.done])).toEqual([
			["Chain A", 5],
			["Chain B", 0],
			["Chain C", 0],
		]);
		expect(parts[3].map((p) => [p.label, p.done])).toEqual([
			["Chain A", 10],
			["Chain B", 4],
			["Chain C", 0],
		]);
	});
});

// Concurrent provider progress independence

describe("concurrent providers report progress independently", () => {
	const fast: Provider = {
		id: "fast",
		label: "Fast",
		provides: ["f1"],
		procedure: { entry: "res://fast.js", batch: { mode: "perRow" } },
	};
	const slow: Provider = {
		id: "slow",
		label: "Slow",
		provides: ["f2"],
		procedure: { entry: "res://slow.js", batch: { mode: "perRow" } },
	};

	it("interleaved updates from two providers keep each part accurate", async () => {
		h.script = [
			step("fast", 8, 10),
			step("slow", 2, 10),
			step("fast", 10, 10, { finished: true }),
			step("slow", 6, 10),
			step("slow", 10, 10, { finished: true }),
		];
		const parts: ProcedurePart[][] = [];
		await runRegistered(
			[fast, slow].map((provider) => ({ provider })),
			{ type: "Everything" },
			{ onProgress: (_d, _t, p) => parts.push(p) },
		);
		expect(parts[0]).toEqual([
			{ label: "Fast", done: 0, total: 0, failed: 0, finished: false },
			{ label: "Slow", done: 0, total: 0, failed: 0, finished: false },
		]);
		expect(parts[1]).toEqual([
			{ label: "Fast", done: 8, total: 10, failed: 0, finished: false },
			{ label: "Slow", done: 0, total: 0, failed: 0, finished: false },
		]);
		expect(parts[2]).toEqual([
			{ label: "Fast", done: 8, total: 10, failed: 0, finished: false },
			{ label: "Slow", done: 2, total: 10, failed: 0, finished: false },
		]);
		expect(parts[3]).toEqual([
			{ label: "Fast", done: 10, total: 10, failed: 0, finished: true },
			{ label: "Slow", done: 2, total: 10, failed: 0, finished: false },
		]);
		expect(parts[4]).toEqual([
			{ label: "Fast", done: 10, total: 10, failed: 0, finished: true },
			{ label: "Slow", done: 6, total: 10, failed: 0, finished: false },
		]);
	});

	it("a fast provider finishing does not affect the overall bar until the slow one catches up", async () => {
		expect(
			await ticks(
				[fast, slow],
				[
					step("fast", 10, 10, { finished: true }),
					step("slow", 3, 10),
					step("slow", 10, 10, { finished: true }),
				],
			),
		).toEqual([
			[0, 10],
			[3, 10],
			[10, 10],
		]);
	});
});

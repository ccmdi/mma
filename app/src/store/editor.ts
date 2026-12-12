import { Store } from "./store";
import { Query } from "./query";
import type { Location } from "@/bindings.gen";
import type { LatLng, MaybeLocation, WorkArea, Patch, Selector } from "@/types";
import { locId } from "@/types";
import { Layer } from "./layer";
import { log } from "@/lib/util/log";
import { subscribe, emit as emitEvent, track, useEventValue, changedLocations } from "@/lib/events";
import { trace } from "@/lib/util/debug";
import { Import } from "./import";
import { latest } from "@/lib/util/latest";
import { touches } from "@/lib/util/jsonPatch";
import { enrich } from "@/lib/sv/providers";

/** Where an open location came from: the map, the seen history, or a pending import. */
export type OpeningOrigin = "map" | "seen" | "import";

/** A location open in the editor. A preview's id is its viewer-layer id. */
export interface Opening {
	id: number;
	origin: OpeningOrigin;
	/** The pending layer holding this opening's draft. */
	layer: Layer;
	/** The draft as last read from its layer. */
	location: Location;
	/** The location as this opening began. */
	readonly spawn: Location;
}

/** What the editor shows: the open location, the pane, and the panels that lead to them. */
export interface EditorState {
	/** The location open in the editor, or null. */
	open: Opening | null;
	/** The duplicates pane's locations as last read, held while the pane or a location opened
	 *  from it shows; empty otherwise. @unstable */
	duplicateLocations: Location[];
	/** The id of the duplicates pane's location pointed at on the map, or null. @unstable */
	pointed: number | null;
	/** @unstable */
	workArea: WorkArea;
	/** @unstable */
	activePluginId: string | null;
}

let state: EditorState = {
	open: null,
	duplicateLocations: [],
	pointed: null,
	workArea: "overview",
	activePluginId: null,
};

/** A selector the duplicates pane lists, and what it matched when last read. */
interface Pane {
	at: Selector;
	locations: Location[];
}

/** The held pane. Only `hold` writes it, together with `state.duplicateLocations`. */
let pane: Pane | null = null;

function update(next: Partial<EditorState>): void {
	state = { ...state, ...next };
	emitEvent("editor:changed");
}

function hold(next: Pane | null): void {
	pane = next;
	const locations = next?.locations ?? [];
	const pointed = locations.some((l) => l.id === state.pointed) ? state.pointed : null;
	update({ duplicateLocations: locations, pointed });
}

function fallbackArea(): WorkArea {
	return state.activePluginId ? "plugin" : "overview";
}

const refreshes = latest<{ open: Opening; location: Location | null }>({
	owner: () => state.open?.layer,
	publish: ({ open, location }) => {
		if (!location) return Editor.close();
		const next = { ...open, location };
		update({ open: next });
	},
	failed: (error) => log.error("[editor] draft read failed:", error),
});
const enrichments = new WeakMap<Layer, ReturnType<typeof latest>>();
type Opened = { kind: "opening"; opening: Opening; from?: Pane } | ({ kind: "duplicates" } & Pane);

const shown = {
	publish: (result: Opened | null) => {
		if (result?.kind === "duplicates") {
			const held = result.locations.length > 0;
			hold(held ? result : null);
			update({ workArea: held ? "duplicates" : fallbackArea() });
			setOpen(null);
		} else if (result) {
			hold(result.from ?? null);
			setOpen(result.opening, "location");
		}
	},
	discard: (result: Opened | null) =>
		result?.kind === "opening"
			? result.opening.layer
					.close()
					.catch((error) => log.error("[editor] layer close failed:", error))
			: undefined,
	failed: (error: Error) => log.error("[editor] open failed:", error),
};
const openings = latest<Opened | null>(shown);
const rereads = latest<Opened>({ ...shown, owner: () => state.open ?? pane });

type DraftPatch = Omit<Patch<Location>, "id">;

/** Edits and saves bound to one opening. Once another opening or none is current, they do
 *  nothing and resolve null. A failed edit or save is logged and resolves null. */
export interface Draft {
	/** Patch the draft, or derive the patch from the draft as it stands; resolves once the open
	 *  location shows it. */
	edit: (patch: DraftPatch | ((location: Location) => DraftPatch)) => Promise<void | null>;
	/** Land the draft with `patch` applied, resolving its id. */
	save: (patch: DraftPatch) => Promise<number | null>;
}

const lifetime = latest({ owner: () => state.open?.layer });
const drafts = new WeakMap<Layer, Draft>();
const inert: Draft = { edit: async () => null, save: async () => null };

function draftOf(open: Opening): Draft {
	const { id, layer } = open;
	const reenrich = lifetime.bind(() => enrichDraft(open));
	const edit = async (patch: DraftPatch | ((location: Location) => DraftPatch)) => {
		const { invalidated } = await layer.edit(async (read) => {
			const [location] = await read(
				{ type: "Locations", locations: [id], name: null },
				{ kind: "locations" },
			);
			if (!location) return [];
			return [{ put: { ...(typeof patch === "function" ? patch(location) : patch), id } }];
		});
		if (invalidated.length > 0) reenrich();
		await Editor.refresh();
	};
	const save = async (patch: DraftPatch) => {
		await layer.edit([{ put: { ...patch, id } }]);
		await layer.land();
		return id;
	};
	const bound = <A extends unknown[], R>(name: string, run: (...args: A) => Promise<R>) =>
		lifetime.bind(
			(...args: A): Promise<R | null> =>
				run(...args).catch((error) => {
					log.error(`[editor] ${name} failed:`, error);
					return null;
				}),
			async () => null,
		);
	return { edit: bound("edit", edit), save: bound("save", save) };
}

/** Publish an opening and close the previous opening's layer. */
function setOpen(open: Opening | null, workArea?: WorkArea): void {
	const previous = state.open;
	if (!open && !previous) return;
	update({ open, ...(workArea && { workArea }) });
	if (open) enrichDraft(open);
	if (previous)
		void previous.layer.close().catch((error) => log.error("[editor] layer close failed:", error));
	emitEvent("open:change", open?.origin === "map" ? open.id : null);
}

function enrichDraft(open: Opening): void {
	if (!Store.get().map?.settings.enrichMetadata) {
		enrichments.get(open.layer)?.cancel();
		return;
	}
	let runs = enrichments.get(open.layer);
	if (!runs) {
		runs = latest({ failed: (error) => log.error("[editor] enrichment failed:", error) });
		enrichments.set(open.layer, runs);
	}
	void runs.replace((signal) =>
		enrich(
			{ type: "Locations", locations: [open.id], name: null },
			{
				on: open.layer.target,
				resolve: false,
				signal,
				onPartial: (rows) => {
					if (rows.some((row) => row.id === open.id)) void Editor.refresh();
				},
			},
		),
	);
}

async function opening(
	id: number,
	location: Location,
	origin: OpeningOrigin,
	layer?: Layer,
): Promise<Opened> {
	return {
		kind: "opening",
		opening: { id, location, spawn: location, origin, layer: layer ?? (await Layer.open()) },
	};
}

/** A map location's opening, or the duplicates pane when 2+ locations stand within 2m of it. */
async function spot(loc: Location): Promise<Opened> {
	const at: Selector = {
		type: "Nearby",
		selection: null,
		lat: loc.lat,
		lng: loc.lng,
		radiusM: 2.0,
	};
	const locations = await Query.read(at, { kind: "locations" });
	return locations.length >= 2
		? { kind: "duplicates", at, locations }
		: opening(loc.id, loc, "map");
}

async function reread(at: Selector): Promise<Opened> {
	const locations = await Query.read(at, { kind: "locations" });
	const [left] = locations;
	return locations.length === 1
		? opening(left.id, left, "map")
		: { kind: "duplicates", at, locations };
}

/** Prepare a copy while keeping the import or seen record unchanged. */
async function openPreview(loc: Location, origin: OpeningOrigin): Promise<Opened | null> {
	const layer = await Layer.open();
	try {
		const result = await layer.edit([{ add: loc }]);
		const [id] = result.mutation.keys;
		const [location] =
			id == null
				? []
				: await layer.read(
						{ type: "Locations", locations: [id], name: null },
						{ kind: "locations" },
					);
		if (id == null || !location) {
			await layer.close();
			return null;
		}
		return await opening(id, location, origin, layer);
	} catch (error) {
		await layer.close();
		throw error;
	}
}

/** Open locations and change the editor pane. @api */
export const Editor = {
	/** Imperative snapshot of the editor state. */
	get: (): Readonly<EditorState> => {
		track("editor:changed");
		return state;
	},
	/** Reactive slice of the editor state. Select fields or memoized values, as with `Store.use`. */
	use: <T>(selector: (s: EditorState) => T): T =>
		useEventValue("editor:changed", () => selector(state)),
	/** Reread the current draft. Superseded reads and errors cannot update the next opening. @unstable */
	refresh: async (): Promise<void> => {
		const open = state.open;
		if (!open) return;
		await refreshes.replace(async () => {
			const [location = null] = await open.layer.read(
				{ type: "Locations", locations: [open.id], name: null },
				{ kind: "locations" },
			);
			return { open, location };
		});
	},
	/** The open draft's edit and save, the same pair for as long as this opening lasts. @unstable */
	draft: (): Draft => {
		const open = state.open;
		if (!open) return inert;
		let draft = drafts.get(open.layer);
		if (!draft) drafts.set(open.layer, (draft = draftOf(open)));
		return draft;
	},
	/** Where the open location stands, or 0,0 while nothing is open. @unstable */
	usePosition: (): LatLng => {
		const lat = Editor.use((s) => s.open?.location.lat ?? 0);
		const lng = Editor.use((s) => s.open?.location.lng ?? 0);
		return { lat, lng };
	},
	/** Whether procedure work is still writing to the open draft. @unstable */
	useWriting: (): boolean => {
		const name = Editor.use((s) => s.open?.layer.target.name);
		return Store.use((s) => name != null && s.writingLayers.includes(name));
	},
	/** Preview a copy of a staged-import location. The import row stays staged until Confirm. @unstable */
	openImport: async (index: number): Promise<void> => {
		const preview = Import.staging()?.preview;
		if (preview == null || index < 0 || index >= preview.keys.len) return;
		const id = preview.keys.first + index;
		await openings.replace(async () => {
			const [loc] = await Query.read(
				{ type: "Locations", locations: [id], name: null },
				{ kind: "locations" },
				preview.target,
			);
			return loc ? openPreview(loc, "import") : null;
		});
	},
	/** Open an arbitrary location read-only as a seen-preview: loads its pano without
	 *  adding anything to the map. The caller sets LoadAsPanoId so the exact pano resolves. @unstable */
	preview: (loc: Location) => {
		void openings.replace(() => openPreview(loc, "seen"));
	},
	/** Resolve a `MaybeLocation` (id or object) into a full `Location`, or null if not found. */
	resolve: async (m: MaybeLocation): Promise<Location | null> => {
		return typeof m === "number"
			? ((
					await Query.read({ type: "Locations", locations: [m], name: null }, { kind: "locations" })
				)[0] ?? null)
			: m;
	},
	/** Open a location in the editor. With `checkDuplicates`, opening a spot with 2+ locations
	 *  within 2m opens the duplicates pane instead. A later opening or closing supersedes one
	 *  still loading. */
	open: async (target: MaybeLocation, checkDuplicates = true) => {
		const t = trace("open");
		await openings.replace(async () => {
			if (state.open?.origin === "map" && state.open.id === locId(target)) return null;
			const loc = await Editor.resolve(target);
			t.step("ipc");
			if (!loc) return null;
			return checkDuplicates ? spot(loc) : opening(locId(target), loc, "map");
		});
		t.end();
	},
	/** Open the location `work` resolves to, as `open` does, unless another opening or a close
	 *  starts first: `work`'s signal then aborts and nothing opens. @unstable */
	openFrom: async (work: (signal: AbortSignal) => Promise<Location | null>): Promise<void> => {
		await openings.replace(async (signal) => {
			const location = await work(signal);
			return location && spot(location);
		});
	},
	/** Close the open location and return to the pane it was opened from. */
	close: () => {
		openings.cancel();
		const preview = state.open && state.open.origin !== "map" ? state.open.origin : null;
		const at = pane?.at;
		setOpen(null);
		if (preview) return update({ workArea: preview === "import" ? "import" : fallbackArea() });
		update({ workArea: at ? "duplicates" : fallbackArea() });
		if (at) void rereads.replace(() => reread(at));
	},
	/** Open one of the duplicates pane's locations; closing it returns to the pane. @unstable */
	openDuplicate: async (loc: Location): Promise<void> => {
		const from = pane ?? undefined;
		await openings.replace(async () => ({ ...(await opening(loc.id, loc, "map")), from }));
	},
	/** Point at one of the duplicates pane's locations on the map, or at none. @unstable */
	point: (id: number | null) => {
		if (state.pointed !== id) update({ pointed: id });
	},
	/** Transition the editor pane, enforcing state invariants: leaving "location" closes the
	 *  open location, leaving "plugin" clears the plugin id, and any pane but a location drops
	 *  the duplicates pane it would return to. @unstable */
	setArea: (area: WorkArea) => {
		if (area !== "location") openings.cancel();
		update({ workArea: area });
		if (area !== "location") setOpen(null);
		if (area !== "plugin") update({ activePluginId: null });
		if (area !== "location" && area !== "duplicates") hold(null);
	},
	/** Open a plugin's sidebar (switches the editor pane to "plugin"). */
	openPlugin: (pluginId: string) => {
		update({ activePluginId: pluginId });
		Editor.setArea("plugin");
	},
	/** Close the plugin sidebar and return to the overview. */
	closePlugin: () => {
		Editor.setArea("overview");
	},
};

subscribe("store:change", (change) => {
	const { added, updated, removed, patch } = change;
	const open = state.open;
	const at = pane?.at;
	if (at && state.workArea === "duplicates" && changedLocations(change))
		void rereads.replace(() => reread(at));
	if (!open) return;
	if (open.origin === "map" && removed.includes(open.id)) Editor.close();
	else if (touches(patch, "/writingLayers") || added.includes(open.id) || updated.includes(open.id))
		void Editor.refresh();
});

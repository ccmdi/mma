import {
	mdiUndo,
	mdiRestore,
	mdiSelectionSearch,
	mdiRedo,
	mdiFileImportOutline,
	mdiFileExportOutline,
	mdiContentSave,
	mdiContentSaveOutline,
	mdiSelectRemove,
	mdiSetCenter,
	mdiSetAll,
	mdiSelectInverse,
	mdiCodeJson,
	mdiFileDelimitedOutline,
	mdiCheckDecagram,
	mdiDatabaseArrowUp,
	mdiMapMarkerCheck,
	mdiHistory,
	mdiEye,
	mdiEyeOutline,
	mdiTagMultipleOutline,
	mdiTrashCanOutline,
	mdiDatabaseRemoveOutline,
	mdiDatabaseEditOutline,
	mdiFindReplace,
	mdiGhostOutline,
	mdiCompassOutline,
	mdiDiceMultiple,
	mdiDotsGrid,
	mdiDotsHexagon,
	mdiMapPlus,
	mdiMapMarkerPlus,
	mdiVectorPolygon,
	mdiMapSearchOutline,
	mdiFilterOutline,
	mdiPodium,
	mdiCallMerge,
	mdiPlayOutline,
	mdiBookmarkOutline,
	mdiBookmarkCheckOutline,
	mdiSelectAll,
	mdiTagOffOutline,
	mdiTagRemoveOutline,
	mdiTagMinusOutline,
	mdiTagEditOutline,
	mdiTagEdit,
	mdiPaletteOutline,
	mdiLayersOutline,
	mdiLayersTripleOutline,
	mdiMapMarkerMultipleOutline,
	mdiCompassOffOutline,
	mdiImageOutline,
	mdiImageOffOutline,
	mdiContentSaveAlertOutline,
	mdiEyeCheckOutline,
	mdiBookOpenOutline,
	mdiDownloadBoxOutline,
	mdiFileDocumentOutline,
	mdiDatabasePlusOutline,
} from "@mdi/js";
import type { Selector } from "@/types";
import { registerCommand, type CommandDef } from "./commands";
import { addSelection } from "./selections";
import { CommitDiff } from "./commitDiff";
import { MAP_EMBED_PREFS, MAP_TYPES, MARKER_STYLES, type MapEmbedPrefs } from "./mapEmbedPrefs";
import { Maps } from "./maps";
import { Store } from "@/store/store";
import { Scene } from "@/lib/render/scene";
import { SelectionList } from "@/store/selectionList";
import { Tag } from "@/store/tag";
import { History } from "@/store/history";
import { Location } from "@/store/location";
import { getLocal, setLocal } from "@/lib/hooks/useLocalStorage";
import { loadGeoJSON, polygonFeatureCollection } from "@/lib/util/geojson";
import { downloadBlob } from "@/lib/util/download";
import { toggleSeenOverlay } from "@/lib/seen/seenOverlay";
import { Review } from "@/lib/review/review";
import { openDialog } from "./dialogBus";
import {
	panoIdSelector,
	unpannedSelector,
	untaggedSelector,
	withoutTags,
} from "@/store/selections";
import { msg } from "@/lib/i18n";
import { cycle } from "@/types/util";
import { Editor } from "@/store/editor";
import { Edit } from "@/store/edit";

const requiresMap = () => Store.get().map !== null;
const requiresVersioning = () => requiresMap() && !Maps.isReserved(Store.get().mapId);
const openMapLocation = () => {
	const open = Editor.get().open;
	return open?.origin === "map" ? open.id : null;
};
const hasSelection = () => Scene.selected().size > 0;
const hasAnySelections = () => SelectionList.listed().length > 0;
const selectedTags = () => [...SelectionList.tagIds()];
const hasSelectedTags = () => SelectionList.tagIds().size > 0;
const othersOfSelectedTags = () => withoutTags(SelectionList.active(), selectedTags());
const hasSelectedTagsAndOthers = () =>
	hasSelectedTags() && othersOfSelectedTags().selections.length > 0;
const renameSelectedTags = (scope: Selector | null) => {
	const tagIds = selectedTags();
	openDialog("rename-tags", { tagIds, name: Tag.get(tagIds[0])?.name ?? "", scope });
};
const openBulkOp = (op: string) => () => openDialog("bulk-op", op);
const openInlinePanel = (id: string) => () => openDialog("inline-panel", id);

/** Step the map display pref `key` `n` places through `options`, wrapping at both ends. */
const stepPref =
	<K extends keyof MapEmbedPrefs>(key: K, options: readonly MapEmbedPrefs[K][], n: number) =>
	() => {
		const prefs = getLocal(MAP_EMBED_PREFS);
		setLocal(MAP_EMBED_PREFS, { ...prefs, [key]: cycle(options, prefs[key], n) });
	};

/** Every editor command (palette entries; all are hotkey-bindable in Settings). */
const COMMANDS = {
	save: {
		label: msg("Commit map"),
		icon: mdiContentSave,
		group: msg("Map"),
		defaultBinding: "Mod+s",
		aliases: ["save", "snapshot"],
		execute: () => openDialog("commit"),
		enabled: () => requiresVersioning() && CommitDiff.has(),
	},
	saveAs: {
		label: msg("Save as..."),
		icon: mdiContentSaveOutline,
		group: msg("Map"),
		aliases: ["duplicate", "copy map"],
		execute: () => openDialog("save-as"),
		enabled: requiresMap,
	},
	basemapPrev: {
		label: msg("Previous basemap"),
		icon: mdiLayersTripleOutline,
		group: msg("Map"),
		defaultBinding: "j",
		execute: stepPref("mapType", MAP_TYPES, -1),
		enabled: requiresMap,
	},
	basemapNext: {
		label: msg("Next basemap"),
		icon: mdiLayersOutline,
		group: msg("Map"),
		defaultBinding: "k",
		execute: stepPref("mapType", MAP_TYPES, 1),
		enabled: requiresMap,
	},
	"cycle-marker-style": {
		label: msg("Cycle marker style"),
		icon: mdiMapMarkerMultipleOutline,
		group: msg("Map"),
		aliases: ["pin", "circle", "arrow"],
		execute: stepPref("markerStyle", MARKER_STYLES, 1),
		enabled: requiresMap,
	},
	import: {
		label: msg("Import file"),
		icon: mdiFileImportOutline,
		group: msg("Map"),
		execute: () => openDialog("import"),
		enabled: requiresMap,
	},
	copyToMap: {
		label: msg("Copy location to map via hotkeys..."),
		icon: mdiMapPlus,
		group: msg("Map"),
		execute: () => openDialog("copy-to-map"),
		enabled: requiresMap,
	},
	quickCopyToMap: {
		label: msg("Copy location to map..."),
		icon: mdiMapMarkerPlus,
		group: msg("Map"),
		execute: () => {
			const id = openMapLocation();
			if (id != null) openDialog("quick-copy-to-map", id);
		},
		enabled: () => openMapLocation() != null,
	},
	undo: {
		label: msg("Undo"),
		icon: mdiUndo,
		group: msg("Map"),
		defaultBinding: "Mod+z",
		execute: () => History.step("undo", "edits"),
		enabled: () => History.available(Store.get().history, "undo", "edits"),
	},
	redo: {
		label: msg("Redo"),
		icon: mdiRedo,
		group: msg("Map"),
		defaultBinding: "Mod+y, Mod+Shift+z",
		execute: () => History.step("redo", "edits"),
		enabled: () => History.available(Store.get().history, "redo", "edits"),
	},
	export: {
		label: msg("Export"),
		icon: mdiFileExportOutline,
		group: msg("Map"),
		execute: () => openDialog("export"),
		enabled: requiresMap,
	},
	"open-history": {
		label: msg("Open version history"),
		icon: mdiHistory,
		group: msg("Map"),
		execute: () => openDialog("history"),
		enabled: requiresVersioning,
	},
	"open-seen": {
		label: msg("Open seen locations"),
		icon: mdiEye,
		group: msg("Map"),
		execute: () => openDialog("seen"),
		enabled: requiresMap,
	},
	"open-enrichment": {
		label: msg("Open enrichment"),
		icon: mdiDatabasePlusOutline,
		group: msg("Map"),
		aliases: ["metadata", "fields", "enrich"],
		execute: () => openDialog("enrichment"),
		enabled: requiresMap,
	},
	"toggle-seen-overlay": {
		label: msg("Toggle seen locations overlay"),
		icon: mdiEyeOutline,
		group: msg("Map"),
		execute: () => toggleSeenOverlay(),
		enabled: requiresMap,
	},
	selectAll: {
		label: msg("Select everything"),
		icon: mdiSelectAll,
		group: msg("Selections"),
		defaultBinding: "Mod+a",
		execute: () => Edit.selections(addSelection({ type: "Everything" })),
	},
	"select-untagged": {
		label: msg("Select untagged locations"),
		icon: mdiTagOffOutline,
		group: msg("Selections"),
		aliases: ["find untagged", "missing tags"],
		execute: () => Edit.selections(addSelection(untaggedSelector())),
	},
	"select-unpanned": {
		label: msg("Select unpanned locations"),
		icon: mdiCompassOffOutline,
		group: msg("Selections"),
		execute: () => Edit.selections(addSelection(unpannedSelector())),
	},
	"select-panoid": {
		label: msg("Select Pano ID locations"),
		icon: mdiImageOutline,
		group: msg("Selections"),
		execute: () => Edit.selections(addSelection(panoIdSelector(true))),
	},
	"select-no-panoid": {
		label: msg("Select non-Pano ID locations"),
		icon: mdiImageOffOutline,
		group: msg("Selections"),
		execute: () => Edit.selections(addSelection(panoIdSelector(false))),
	},
	"select-uncommitted": {
		label: msg("Select uncommitted locations"),
		icon: mdiContentSaveAlertOutline,
		group: msg("Selections"),
		execute: () => Edit.selections(addSelection({ type: "Uncommitted" })),
	},
	"select-reviewed": {
		label: msg("Select reviewed locations"),
		icon: mdiEyeCheckOutline,
		group: msg("Selections"),
		execute: () => Review.selectReviewed(),
		enabled: requiresMap,
	},
	"invert-selection": {
		label: msg("Invert selection"),
		icon: mdiSelectInverse,
		group: msg("Selections"),
		execute: () => Edit.selections({ kind: "active", op: { kind: "complement", keys: null } }),
	},
	"intersect-selections": {
		label: msg("Intersect (AND) selections"),
		icon: mdiSetCenter,
		group: msg("Selections"),
		execute: () =>
			Edit.selections({
				kind: "active",
				op: { kind: "combine", group: "Intersection", keys: null },
			}),
	},
	"union-selections": {
		label: msg("Union (OR) selections"),
		icon: mdiSetAll,
		group: msg("Selections"),
		execute: () =>
			Edit.selections({ kind: "active", op: { kind: "combine", group: "Union", keys: null } }),
	},
	"load-geojson": {
		label: msg("Load shapes from GeoJSON as selection"),
		icon: mdiCodeJson,
		group: msg("Selections"),
		aliases: ["import polygon", "load polygon"],
		execute: loadGeoJSON,
	},
	"download-polygon-geojson": {
		label: msg("Download polygon selections as GeoJSON"),
		icon: mdiVectorPolygon,
		group: msg("Selections"),
		enabled: () => SelectionList.active().some((s) => s.selector.type === "Polygon"),
		execute: () => {
			const polygons = SelectionList.active().flatMap((s) =>
				s.selector.type === "Polygon" ? [s.selector.polygon] : [],
			);
			const blob = new Blob([JSON.stringify(polygonFeatureCollection(polygons))], {
				type: "application/geo+json",
			});
			downloadBlob(blob, "selections.geojson");
		},
	},
	deselectAll: {
		label: msg("Deselect everything"),
		icon: mdiSelectRemove,
		group: msg("Selections"),
		defaultBinding: "Mod+d",
		execute: () => Edit.selections({ kind: "set", selections: [] }),
		enabled: hasAnySelections,
	},
	reselect: {
		label: msg("Undo selection change"),
		aliases: ["restore previous selection", "reselect"],
		icon: mdiRestore,
		group: msg("Selections"),
		defaultBinding: "Mod+Alt+d",
		execute: () => History.step("undo", "selections"),
		enabled: () => requiresMap() && History.available(Store.get().history, "undo", "selections"),
	},
	"redo-selection": {
		label: msg("Redo selection change"),
		icon: mdiSelectionSearch,
		group: msg("Selections"),
		defaultBinding: "Mod+Alt+Shift+d",
		execute: () => History.step("redo", "selections"),
		enabled: () => requiresMap() && History.available(Store.get().history, "redo", "selections"),
	},
	"find-duplicates": {
		label: msg("Find duplicates..."),
		icon: mdiMapSearchOutline,
		group: msg("Selections"),
		aliases: ["dedupe", "duplicate check"],
		execute: openInlinePanel("find-duplicates"),
	},
	"merge-duplicates": {
		label: msg("Merge duplicates..."),
		icon: mdiCallMerge,
		group: msg("Selections"),
		aliases: ["dedupe", "combine duplicates"],
		execute: () => openDialog("merge-duplicates"),
	},
	"filter-by-metadata": {
		label: msg("Filter by metadata..."),
		icon: mdiFilterOutline,
		group: msg("Selections"),
		aliases: ["search by field", "field filter"],
		execute: openInlinePanel("filter-by-metadata"),
	},
	"top-k": {
		label: msg("Select top/bottom K..."),
		icon: mdiPodium,
		group: msg("Selections"),
		execute: openInlinePanel("top-k"),
	},
	"review-selected": {
		label: msg("Review selected locations"),
		icon: mdiPlayOutline,
		group: msg("Selections"),
		enabled: hasSelection,
		execute: () => openDialog("review-selected"),
	},
	"review-sessions": {
		label: msg("Review sessions"),
		icon: mdiBookOpenOutline,
		group: msg("Selections"),
		execute: () => openDialog("review-sessions"),
	},
	"select-random": {
		label: msg("Pick random locations from selection"),
		icon: mdiDiceMultiple,
		group: msg("Selections"),
		aliases: ["sample", "random sample"],
		execute: openInlinePanel("select-random"),
		enabled: hasSelection,
	},
	"select-spaced": {
		label: msg("Thin selection by minimum distance"),
		icon: mdiDotsGrid,
		group: msg("Selections"),
		aliases: ["spaced", "thin", "reduce density", "distribute"],
		execute: openInlinePanel("select-spaced"),
		enabled: hasSelection,
	},
	"select-evenly-spaced": {
		label: msg("Pick evenly spaced locations from selection"),
		icon: mdiDotsHexagon,
		group: msg("Selections"),
		aliases: ["evenly spaced", "even", "grid", "honeycomb", "spacing"],
		execute: openInlinePanel("select-evenly-spaced"),
		enabled: hasSelection,
	},
	"ghost-selections": {
		label: msg("Ghost selections"),
		icon: mdiGhostOutline,
		group: msg("Selections"),
		aliases: ["hide selections", "dim selections"],
		execute: () => Edit.selections({ kind: "ghostAll" }),
		enabled: hasAnySelections,
	},
	"save-selections": {
		label: msg("Save current selections..."),
		icon: mdiBookmarkOutline,
		group: msg("Selections"),
		execute: () => openDialog("save-selections"),
		enabled: hasAnySelections,
	},
	"apply-saved-selection": {
		label: msg("Apply saved selection..."),
		icon: mdiBookmarkCheckOutline,
		group: msg("Selections"),
		execute: () => openDialog("apply-saved-selection"),
	},
	"selection-delete-locations": {
		label: msg("Delete selected locations"),
		icon: mdiTrashCanOutline,
		group: msg("Selections"),
		enabled: hasSelection,
		execute: async () => {
			const ids = Scene.selected();
			if (ids.size > 0) await Location.remove(ids);
		},
	},
	"bulk-validate": {
		label: msg("Validate locations"),
		icon: mdiCheckDecagram,
		group: msg("Bulk Operations"),
		aliases: ["check locations", "verify"],
		execute: openBulkOp("validate"),
	},
	"bulk-enrich": {
		label: msg("Enrich metadata fields"),
		icon: mdiDatabaseArrowUp,
		group: msg("Bulk Operations"),
		aliases: ["autotag", "fetch metadata", "auto-enrich"],
		execute: openBulkOp("enrich"),
	},
	"bulk-set-field": {
		label: msg("Set metadata field value"),
		icon: mdiDatabaseEditOutline,
		group: msg("Bulk Operations"),
		aliases: ["edit field", "assign field"],
		execute: openBulkOp("setField"),
	},
	"bulk-clear-fields": {
		label: msg("Clear metadata fields"),
		icon: mdiDatabaseRemoveOutline,
		group: msg("Bulk Operations"),
		aliases: ["remove fields", "strip metadata"],
		execute: openBulkOp("clearFields"),
	},
	"bulk-pin-pano": {
		label: msg("Pin locations to pano ID"),
		icon: mdiMapMarkerCheck,
		group: msg("Bulk Operations"),
		aliases: ["snap to pano", "lock pano", "unpin"],
		execute: openBulkOp("pinPano"),
	},
	"bulk-heading-road": {
		label: msg("Pan headings along road"),
		icon: mdiCompassOutline,
		group: msg("Bulk Operations"),
		aliases: ["align headings", "road direction"],
		execute: openBulkOp("headingRoad"),
	},
	"bulk-download-panoramas": {
		label: msg("Download panoramas"),
		icon: mdiDownloadBoxOutline,
		group: msg("Bulk Operations"),
		aliases: ["bulk download", "export panoramas", "download street view"],
		execute: openBulkOp("downloadPanoramas"),
	},
	"tag-download-csv": {
		label: msg("Download tag counts as CSV"),
		icon: mdiFileDelimitedOutline,
		group: msg("Tags"),
		execute: () => {
			const map = Store.get().map;
			if (!map) return;
			const counts = Tag.counts();
			const rows = Object.entries(counts)
				.map(([id, count]) => ({ name: Tag.all()[Number(id)]?.name ?? id, count }))
				.sort((a, b) => b.count - a.count);
			const csv =
				"name,count\n" + rows.map((r) => `"${r.name.replace(/"/g, '""')}",${r.count}`).join("\n");
			downloadBlob(new Blob([csv], { type: "text/csv" }), `${map.name} tags.csv`);
		},
	},
	"tag-find-replace": {
		label: msg("Find and replace in tag names"),
		icon: mdiFindReplace,
		group: msg("Tags"),
		aliases: ["rename tags", "bulk rename"],
		execute: () => openDialog("tag-find-replace"),
		enabled: requiresMap,
	},
	"apply-field-as-tags": {
		label: msg("Apply metadata as tags"),
		icon: mdiTagMultipleOutline,
		group: msg("Tags"),
		aliases: ["group by field", "metadata to tags"],
		execute: () => openDialog("apply-field-as-tags"),
		enabled: requiresMap,
	},
	"delete-selected-tags": {
		label: msg("Remove selected tags"),
		icon: mdiTagRemoveOutline,
		group: msg("Tags"),
		aliases: ["delete tags"],
		execute: () => Tag.remove(selectedTags()),
		enabled: hasSelectedTags,
	},
	"remove-selected-tags-from-other-selections": {
		label: msg("Remove selected tags from other selections"),
		icon: mdiTagMinusOutline,
		group: msg("Tags"),
		execute: () => Tag.remove(selectedTags(), othersOfSelectedTags()),
		enabled: hasSelectedTagsAndOthers,
	},
	"rename-selected-tags": {
		label: msg("Rename selected tags..."),
		icon: mdiTagEditOutline,
		group: msg("Tags"),
		aliases: ["merge tags"],
		execute: () => renameSelectedTags(null),
		enabled: hasSelectedTags,
	},
	"rename-selected-tags-in-other-selections": {
		label: msg("Rename selected tags in other selections..."),
		icon: mdiTagEdit,
		group: msg("Tags"),
		aliases: ["split tag"],
		execute: () => renameSelectedTags(othersOfSelectedTags()),
		enabled: hasSelectedTagsAndOthers,
	},
	"recolor-selected-tags": {
		label: msg("Recolor selected tags..."),
		icon: mdiPaletteOutline,
		group: msg("Tags"),
		execute: () => openDialog("recolor-tags", { tagIds: selectedTags(), root: null }),
		enabled: hasSelectedTags,
	},
	"assign-doclinks": {
		label: msg("Assign document links..."),
		icon: mdiFileDocumentOutline,
		group: msg("Tags"),
		aliases: ["doclinks", "link document"],
		execute: () => openDialog("doclink-assign"),
		enabled: requiresMap,
	},
} satisfies Record<string, CommandDef>;

export type CommandId = keyof typeof COMMANDS;
export type PinnedEntry = CommandId | "---" | (string & {});

for (const [id, def] of Object.entries(COMMANDS)) {
	registerCommand({ id, ...def });
}

import { Store } from "@/store/store";
import { Mutation } from "@/store/mutation";
import { Editor } from "@/store/editor";
import { Autosave } from "@/store/autosave";
import { Commit } from "@/store/commit";
import { Edit } from "./edit";
import { Tag } from "./tag";
import { bboxTupleToBounds } from "@/types";
import type { EditorImportPreview } from "@/bindings.gen";
import { cmd } from "@/lib/commands";
import { log } from "@/lib/util/log";
import { mmaBufUrl } from "@/lib/util/util";
import { MapHost } from "@/lib/map/mapHost";
import { getSettings } from "@/store/settings";
import { Scene } from "@/lib/render/scene";
import { emit as emitEvent } from "@/lib/events";

/** Parsed-but-not-committed import shown while `workArea === "import"`. */
export interface ImportStaging {
	preview: EditorImportPreview;
}

const EMPTY_IMPORT = { staging: null, positions: new Float32Array(0) };
let importState: { staging: ImportStaging | null; positions: Float32Array } = EMPTY_IMPORT;

async function setImportStaging(preview: EditorImportPreview) {
	let positions = EMPTY_IMPORT.positions;
	try {
		const resp = await fetch(mmaBufUrl(preview.previewPositionsPath));
		if (!resp.ok) throw new Error(`preview fetch ${resp.status}: ${await resp.text()}`);
		positions = new Float32Array(await resp.arrayBuffer());
	} catch (e) {
		log.error("[import] preview positions fetch failed:", e);
	}
	importState = { staging: { preview }, positions };
	emitEvent("import-markers:changed");
	Editor.setArea("import");
	if (getSettings().panToImported)
		MapHost.fitToBounds(bboxTupleToBounds(preview.bounds), 100, getSettings().pastePadding);
}

/** Stage, preview, and confirm an import into the open map. @api @unstable */
export const Import = {
	/** The preview marker positions for the staged import. */
	previewPositions: () => {
		return importState.positions;
	},
	/** The current staged import, or null if none. */
	staging: () => {
		return importState.staging;
	},
	/** Discard the staged import and its pending layer. */
	reset: () => {
		importState = EMPTY_IMPORT;
		void cmd.storeImportCancel().catch((e: unknown) => log.error("[import] cancel failed:", e));
	},
	/** Import from a file path. */
	fromPath: async (path: string) => {
		await setImportStaging(await cmd.storeImportPreview({ path }));
	},
	/** Stage pasted text for preview. Throws if no locations are found. */
	paste: async (text: string) => {
		await setImportStaging(await cmd.storeImportPreview({ text }));
	},
	/** Import the staged file, dropping chosen fields and tags and applying bulk tags. */
	confirm: async (droppedFields: string[], tagNames: string[] = [], droppedTags: string[] = []) => {
		if (!importState.staging) return null;
		await Autosave.waitForInflight();

		const { settings, willAutoCommit, tags } = importState.staging.preview;
		const bulk = tagNames.map((n) => n.trim()).filter(Boolean);
		if (Tag.defaultColor()) {
			const fromFile = droppedFields.includes("tags")
				? []
				: tags.flatMap((tag) =>
						typeof tag.name === "string" &&
						typeof tag.color !== "string" &&
						!droppedTags.includes(tag.name)
							? [tag.name]
							: [],
					);
			await Tag.create([...fromFile, ...bulk].map((name) => ({ name })));
		}
		const r = await cmd.storeImportFile(droppedFields, bulk, droppedTags);
		Import.cancel();
		await Mutation.settle(r.mutation);

		if (Object.keys(settings).length) await Edit.meta({ settings });

		if (willAutoCommit) {
			const mapId = Store.get().mapId;
			if (mapId) {
				await Scene.settled();
				Commit.background(mapId, `Import ${r.importedCount} locations`);
			}
		}
		return r;
	},
	/** Discard the staged import without committing. */
	cancel: () => {
		Import.reset();
		emitEvent("import-markers:changed");
		if (Editor.get().open?.origin === "import" || Editor.get().workArea === "import")
			Editor.setArea("overview");
	},
};

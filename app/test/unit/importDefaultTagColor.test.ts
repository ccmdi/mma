// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	defaultColor: undefined as string | undefined,
	create: vi.fn(async (_records: { name: string }[]) => []),
	importFile: vi.fn(async (..._args: unknown[]) => ({
		mutation: { version: 0, keys: [] },
		importedCount: 3,
	})),
	calls: [] as string[],
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/tag", () => ({
	Tag: {
		defaultColor: () => h.defaultColor,
		create: (records: { name: string }[]) => {
			h.calls.push("create");
			return h.create(records);
		},
	},
}));
vi.mock("@/lib/commands", () => ({
	cmd: {
		storeImportPreview: async () => ({
			locationCount: 3,
			tags: [{ name: "Plain" }, { name: "Colored", color: "#111111" }, { name: "Dropped" }],
			fields: [],
			warnings: [],
			previewPositionsPath: "",
			bounds: null,
			willAutoCommit: false,
			settings: {},
		}),
		storeImportFile: (...args: unknown[]) => {
			h.calls.push("import");
			return h.importFile(...args);
		},
		storeImportCancel: async () => null,
	},
}));
vi.mock("@/store/editor", () => ({
	Editor: { setArea: () => {}, get: () => ({ open: null, workArea: "import" }) },
}));
vi.mock("@/lib/map/mapHost", () => ({ MapHost: { fitToBounds: () => {} } }));
vi.mock("@/store/autosave", () => ({ Autosave: { waitForInflight: async () => {} } }));
vi.mock("@/store/commit", () => ({ Commit: { background: () => {} } }));
vi.mock("@/lib/render/scene", () => ({ Scene: { settled: async () => {} } }));

import { Import } from "@/store/import";

beforeEach(async () => {
	h.create.mockClear();
	h.importFile.mockClear();
	h.calls = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) })),
	);
	await Import.paste("anything");
});

describe("importing with a default tag color", () => {
	it("creates the file's colorless tags and the bulk tags first, so they take the color", async () => {
		h.defaultColor = "#102030";
		await Import.confirm([], [" Bulk "], ["Dropped"]);

		expect(h.create).toHaveBeenCalledExactlyOnceWith([{ name: "Plain" }, { name: "Bulk" }]);
		expect(h.calls).toEqual(["create", "import"]);
	});

	it("creates nothing ahead of the import while tags take their name's color", async () => {
		h.defaultColor = undefined;
		await Import.confirm([], ["Bulk"]);

		expect(h.create).not.toHaveBeenCalled();
		expect(h.importFile).toHaveBeenCalledOnce();
	});
});

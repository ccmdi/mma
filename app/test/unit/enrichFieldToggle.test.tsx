// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

// The Enrich tab writes the map's `enrichFields`, which decides what enrichment actually
// fetches. Its rule is not obvious: null means "the defaults", so a selection that happens
// to equal the defaults must collapse back to null rather than freeze today's default set
// into the map. Nothing mounted this tab, so none of that was covered.
const h = vi.hoisted(() => ({ locationCount: 0 }));

vi.mock("@/lib/commands", async () => (await import("./fixtures/mocks")).cmdProxy({}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/store", () => ({
	Store: {
		get: () => ({ locationCount: h.locationCount }),
		use: (sel: (s: unknown) => unknown) => sel({ locationCount: h.locationCount }),
	},
}));

import { EnrichTab, EnrichmentButton } from "@/components/editor/map/EnrichmentDialog";
import { openDialog } from "@/store/dialogBus";
import { getDefaultEnrichKeys, getEnrichFieldOptions } from "@/lib/data/fieldDefs";
import { Provider } from "@/lib/data/provider";
import { createFieldDef } from "@/types";
import { mount } from "./fixtures/harness";

function renderTab(enrichFields: string[] | null, enrichMetadata = true) {
	const setEnrichFields = vi.fn();
	const m = mount(
		<EnrichTab
			enrichMetadata={enrichMetadata}
			setEnrichMetadata={() => {}}
			enrichFields={enrichFields}
			setEnrichFields={setEnrichFields}
			onOpenManual={() => {}}
		/>,
	);
	const rows = [...m.container.querySelectorAll<HTMLElement>(".enrich-field")];
	const boxes = rows.map((r) => r.querySelector<HTMLElement>('[role="switch"]')!);
	return { m, rows, boxes, setEnrichFields };
}

const click = async (el: HTMLElement) => {
	await act(async () => {
		el.click();
	});
};

beforeEach(() => {
	h.locationCount = 0;
});

describe("the Enrich tab writes enrichFields", () => {
	it("offers a row per enrichable field", () => {
		const { rows, m } = renderTab(null);
		expect(rows).toHaveLength(getEnrichFieldOptions().length);
		m.unmount();
	});

	it("a null value shows the default set as on, and defaultOff fields as off", () => {
		const { boxes, m } = renderTab(null);
		const defaults = new Set(getDefaultEnrichKeys());
		getEnrichFieldOptions().forEach((f, i) => {
			expect(boxes[i].getAttribute("aria-checked")).toBe(String(defaults.has(f.key)));
		});
		m.unmount();
	});

	it("the master switch off leaves every field switch live", async () => {
		const { boxes, setEnrichFields, m } = renderTab(null, false);
		expect(
			boxes.every((b) => b.getAttribute("aria-disabled") !== "true" && !b.hasAttribute("disabled")),
		).toBe(true);
		await click(boxes[0]);
		expect(setEnrichFields).toHaveBeenCalledTimes(1);
		m.unmount();
	});

	it("turning a default field off writes the remaining set, not null", async () => {
		const { boxes, setEnrichFields, m } = renderTab(null);
		const defaults = getDefaultEnrichKeys();
		const firstDefault = getEnrichFieldOptions().findIndex((f) => f.key === defaults[0]);

		await click(boxes[firstDefault]);

		expect(setEnrichFields).toHaveBeenCalledTimes(1);
		const written = setEnrichFields.mock.calls[0][0] as string[] | null;
		expect(written).not.toBeNull();
		expect(written).not.toContain(defaults[0]);
		expect(written).toHaveLength(defaults.length - 1);
		m.unmount();
	});

	it("returning to exactly the default set collapses back to null", async () => {
		const defaults = getDefaultEnrichKeys();
		// One short of the defaults; switching the missing one back on restores them.
		const { boxes, setEnrichFields, m } = renderTab(defaults.slice(1));
		const missing = getEnrichFieldOptions().findIndex((f) => f.key === defaults[0]);

		await click(boxes[missing]);

		expect(setEnrichFields).toHaveBeenCalledWith(null);
		m.unmount();
	});

	it("adding a defaultOff field writes a set, since it is not the default", async () => {
		const off = getEnrichFieldOptions().findIndex((f) => f.defaultOff);
		if (off < 0) return;
		const { boxes, setEnrichFields, m } = renderTab(null);

		await click(boxes[off]);

		const written = setEnrichFields.mock.calls[0][0] as string[] | null;
		expect(written).not.toBeNull();
		expect(written).toContain(getEnrichFieldOptions()[off].key);
		m.unmount();
	});
});

describe("the Enrich tab shows what a field reads", () => {
	const provide = (key: string, requires: string[]) =>
		void Provider.register({
			id: "tab-" + key,
			label: key,
			procedure: { entry: "res://procedures/test.js", batch: { mode: "perRow" } },
			fieldDefs: { [key]: createFieldDef("number", { label: key }) },
			defaultOff: true,
			requires,
		});
	provide("tabDate", []);
	provide("tabSun", ["tabDate"]);
	const index = (key: string) => getEnrichFieldOptions().findIndex((f) => f.key === key);
	const relation = (row: HTMLElement) =>
		row.querySelector(".enrich-field__relation")?.getAttribute("data-tooltip");

	it("holds a field on while a chosen field reads it, and the reader says what it uses", async () => {
		const { rows, boxes, setEnrichFields, m } = renderTab(["tabSun"]);
		const date = rows[index("tabDate")];
		expect(boxes[index("tabDate")].getAttribute("aria-checked")).toBe("true");
		expect(date.getAttribute("aria-disabled")).toBe("true");
		expect(relation(date)).toBeUndefined();
		expect(relation(rows[index("tabSun")])).toBe("Uses tabDate");

		await click(date);
		expect(setEnrichFields).not.toHaveBeenCalled();
		m.unmount();
	});

	it("releases the field once nothing chosen reads it", () => {
		const { rows, boxes, m } = renderTab([]);
		expect(boxes[index("tabDate")].getAttribute("aria-checked")).toBe("false");
		expect(rows[index("tabDate")].getAttribute("aria-disabled")).toBeNull();
		expect(relation(rows[index("tabDate")])).toBeUndefined();
		m.unmount();
	});
});

describe("the Enrichment modal", () => {
	it("opens from anywhere that asks for it, as if its header button were clicked", async () => {
		const m = mount(<EnrichmentButton />);
		expect(document.querySelector(".enrichment-modal")).toBeNull();
		await act(async () => openDialog("enrichment"));
		expect(document.querySelector(".enrichment-modal")).not.toBeNull();
		m.unmount();
	});
});

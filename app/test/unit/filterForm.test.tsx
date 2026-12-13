// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { createFieldDef } from "@/types";
import type { Checked } from "@/bindings.gen";

const h = vi.hoisted(() => ({
	fieldDefs: {} as Record<string, unknown>,
	problems: {} as Record<string, unknown>,
}));

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/store/store", () => {
	const state = () => ({ fieldDefs: h.fieldDefs });
	return { Store: { get: state, use: (sel: (s: unknown) => unknown) => sel(state()) } };
});
vi.mock("@/store/query", () => ({
	Query: {
		read: async (_selector: unknown, ask: { kind: string }) =>
			ask.kind === "coverage" ? [["altitude", 1]] : [],
	},
}));
vi.mock("@/store/selectionList", () => ({ SelectionList: { update: async () => {} } }));
vi.mock("@/lib/commands", async () =>
	(await import("./fixtures/mocks")).cmdProxy({
		exprError: async (src) => h.problems[src as string] ?? { error: null, unknownField: null },
	}),
);

import { FilterForm } from "@/components/editor/map/FilterBuilder";
import { mount, typeInto } from "./fixtures/harness";

function choose(select: HTMLSelectElement, value: string) {
	act(() => {
		select.value = value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

async function form() {
	h.fieldDefs = { altitude: createFieldDef("number") };
	const submitted: unknown[] = [];
	const m = mount(
		<FilterForm submitLabel="Add" onSubmit={(selector) => submitted.push(selector)} />,
	);
	await act(async () => {});
	const selects = () => [...m.container.querySelectorAll("select")];
	const inputs = () => [...m.container.querySelectorAll("input")];
	const submit = async () => {
		await act(async () => {});
		act(() => m.container.querySelector("form")!.requestSubmit());
	};
	return { submitted, selects, inputs, submit };
}

async function between(field: string, lo: string, hi: string) {
	const f = await form();
	choose(f.selects()[0], field);
	choose(f.selects()[1], "between");
	const [from, to] = f.inputs();
	typeInto(from, lo);
	typeInto(to, hi);
	await f.submit();
	return f.submitted;
}

async function expression(expr: string, found: Partial<Checked>) {
	h.problems = { [expr]: { error: null, unknownField: null, ...found } };
	const f = await form();
	choose(f.selects()[0], "__expression__");
	expect(f.selects()).toHaveLength(1);
	typeInto(f.inputs()[0], expr);
	await f.submit();
	return f.submitted;
}

describe("FilterForm", () => {
	it("keeps the order of a range on a circular field", async () => {
		expect(await between("heading", "330", "30")).toEqual([
			{
				type: "Filter",
				field: "heading",
				test: { op: "between", lo: 330, hi: 30, tzLocal: false },
			},
		]);
	});

	it("orders the bounds of a range on a linear field", async () => {
		expect(await between("altitude", "300", "30")).toEqual([
			{
				type: "Filter",
				field: "altitude",
				test: { op: "between", lo: 30, hi: 300, tzLocal: false },
			},
		]);
	});

	it("submits a typed expression as a Where", async () => {
		expect(await expression("heading == 0 || has(panoId)", {})).toEqual([
			{ type: "Where", expr: "heading == 0 || has(panoId)" },
		]);
	});

	it("submits an expression that reads an unknown field", async () => {
		expect(await expression("sunAzimuth > 90", { unknownField: "sunAzimuth" })).toEqual([
			{ type: "Where", expr: "sunAzimuth > 90" },
		]);
	});

	it("holds back an expression that does not parse", async () => {
		expect(await expression("heading >", { error: { kind: "unexpectedEnd" } })).toEqual([]);
	});
});

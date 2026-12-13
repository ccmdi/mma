// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { act, useState } from "react";
import type { Checked } from "@/bindings.gen";

const h = vi.hoisted(() => ({ problems: {} as Record<string, Partial<Checked>> }));

vi.mock("@/lib/commands", async () =>
	(await import("./fixtures/mocks")).cmdProxy({
		exprError: async (src) => ({ error: null, unknownField: null, ...h.problems[src as string] }),
	}),
);

import { ExprInput, useExprProblem } from "@/components/primitives/ExprInput";
import { mount, typeInto } from "./fixtures/harness";

h.problems = {
	"heading >": { error: { kind: "unexpectedEnd" } },
	"heading +": { error: { kind: "unexpectedEnd" } },
	"sunAzimuth > 90": { unknownField: "sunAzimuth" },
};

function Typed() {
	const [src, setSrc] = useState("");
	return <ExprInput value={src} onChange={setSrc} problem={useExprProblem(src)} />;
}

function render() {
	const m = mount(<Typed />);
	const input = m.container.querySelector("input")!;
	const type = async (text: string) => {
		typeInto(input, text);
		await act(async () => {});
	};
	const hover = (on: boolean) =>
		act(() => {
			input.dispatchEvent(new PointerEvent(on ? "pointerover" : "pointerout", { bubbles: true }));
		});
	return { ...m, input, type, hover };
}

const box = () => document.body.querySelector('[role="tooltip"]')?.textContent ?? null;

afterEach(() => {
	vi.useRealTimers();
});

describe("an expression input says what is wrong without moving anything", () => {
	it("colours an invalid expression and puts no text beside the input", async () => {
		const m = render();
		await m.type("heading >");
		expect(m.input.classList.contains("is-error")).toBe(true);
		expect(m.input.getAttribute("aria-invalid")).toBe("true");
		expect(m.container.textContent).toBe("");
		expect(m.container.querySelector(".expr-input")!.children).toHaveLength(1);
		expect(box()).toBeNull();
	});

	it("shows what is wrong in a box while hovered, and drops it once the expression is valid", async () => {
		const m = render();
		await m.type("heading >");
		m.hover(true);
		expect(box()).toContain("Invalid expression");
		expect(m.container.querySelector('[role="tooltip"]')).toBeNull();

		await m.type("heading > 90");
		expect(box()).toBeNull();
		expect(m.input.classList.contains("is-error")).toBe(false);
		expect(m.input.hasAttribute("aria-invalid")).toBe(false);
	});

	it("hides the box when the pointer leaves", async () => {
		const m = render();
		await m.type("heading >");
		m.hover(true);
		expect(box()).not.toBeNull();
		m.hover(false);
		expect(box()).toBeNull();
	});

	it("shows the box once a problem has stood for three seconds while typing", async () => {
		vi.useFakeTimers();
		const m = render();
		const wait = (ms: number) =>
			act(() => {
				vi.advanceTimersByTime(ms);
			});
		await m.type("heading >");
		wait(2000);
		await m.type("heading +");
		wait(999);
		expect(box()).toBeNull();
		wait(1);
		expect(box()).toContain("Invalid expression");

		await m.type("heading + 1");
		expect(box()).toBeNull();
	});

	it("warns about an unknown field the same way", async () => {
		const m = render();
		await m.type("sunAzimuth > 90");
		expect(m.input.classList.contains("is-warning")).toBe(true);
		expect(m.input.hasAttribute("aria-invalid")).toBe(false);
		expect(m.container.textContent).toBe("");
		m.hover(true);
		expect(box()).toBe('No field is named "sunAzimuth"');
	});
});

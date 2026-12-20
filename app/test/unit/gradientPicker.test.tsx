// @vitest-environment jsdom
import { act, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "./fixtures/harness";
import { GradientPicker } from "@/components/primitives/GradientPicker";
import { Gradients } from "@/store/gradients";
import { GRADIENTS, evenStops, type Gradient } from "@/lib/util/gradient";

vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());

const carried: Gradient = {
	id: "from-a-map",
	name: "Carried",
	stops: evenStops([
		[0, 0, 0],
		[9, 9, 9],
	]),
};

function Picker({ extra, picked }: { extra?: Gradient[]; picked: (id: string) => void }) {
	const [value, setValue] = useState("turbo");
	return (
		<GradientPicker
			value={value}
			extra={extra}
			onChange={(id) => {
				picked(id);
				setValue(id);
			}}
		/>
	);
}

const button = (text: string) =>
	[...document.querySelectorAll("button")].find((b) => b.textContent === text);
const click = (el: Element | null | undefined) => act(() => (el as HTMLElement).click());

beforeEach(() => {
	for (const g of Gradients.custom()) Gradients.remove(g.id);
});

describe("GradientPicker", () => {
	it("makes an editable copy of the picked gradient, picks it, and can delete it again", () => {
		const picked = vi.fn();
		mount(<Picker picked={picked} />);
		expect(button("Edit gradient")).toBeUndefined();

		click(button("+ New"));
		const [copy] = Gradients.custom();
		expect(copy.name).toBe("Turbo copy");
		expect(copy.stops).toEqual(GRADIENTS.find((g) => g.id === "turbo")!.stops);
		expect(picked).toHaveBeenLastCalledWith(copy.id);
		expect(document.querySelector(".gradient-picker__editor")).not.toBeNull();

		click(button("Delete"));
		expect(Gradients.custom()).toEqual([]);
		expect(picked).toHaveBeenLastCalledWith(GRADIENTS[0].id);
	});

	it("lists a gradient the caller brings and keeps it read-only", () => {
		const picked = vi.fn();
		mount(<Picker picked={picked} extra={[carried]} />);

		click(document.querySelector('[aria-label="Carried"]'));
		expect(picked).toHaveBeenLastCalledWith("from-a-map");
		expect(button("Edit gradient")).toBeUndefined();
	});

	it("edits a gradient made here in place", () => {
		mount(<Picker picked={() => {}} />);
		click(button("+ New"));
		const [copy] = Gradients.custom();

		click(button("Reverse"));
		expect(Gradients.find(copy.id)!.stops[0].color).toEqual(copy.stops.at(-1)!.color);
	});
});

describe("Gradients", () => {
	it("finds built-in gradients, ones made here, then the ones a caller brings", () => {
		const mine = Gradients.add(GRADIENTS[0]);
		expect(Gradients.find("viridis")?.name).toBe("Viridis");
		expect(Gradients.find(mine.id)).toEqual(mine);
		expect(Gradients.find("from-a-map")).toBeUndefined();
		expect(Gradients.find("from-a-map", [carried])).toBe(carried);
	});
});

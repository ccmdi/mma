// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { mount, typeInto } from "./fixtures/harness";

const jump = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
vi.mock("@/lib/review/review", () => ({
	Review: {
		useSession: () => ({ order: [1, 2, 3, 4, 5], reviewed: [], cursorId: 2 }),
		useNewMatches: () => [],
		index: () => 1,
		isCurrentReviewed: () => false,
		jump,
		cancel: () => {},
	},
}));
import { ReviewBar } from "@/components/editor/location/ReviewBar";

const position = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-qa="review-position"]');
const field = (c: HTMLElement) => c.querySelector<HTMLInputElement>('[data-qa="review-jump"]');
const press = (el: HTMLElement, key: string) =>
	act(() => {
		el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	});

describe("ReviewBar position", () => {
	it("clicking the position opens a field that jumps to the typed number on Enter", () => {
		const { container } = mount(<ReviewBar />);
		expect(position(container)?.textContent).toBe("2");
		act(() => position(container)!.click());
		const input = field(container)!;
		expect(input.value).toBe("2");
		typeInto(input, "4");
		press(input, "Enter");
		expect(jump).toHaveBeenLastCalledWith(3);
		expect(field(container)).toBeNull();
		expect(position(container)?.textContent).toBe("2");
	});

	it("Escape and blur restore the position without jumping", () => {
		jump.mockClear();
		const { container } = mount(<ReviewBar />);
		act(() => position(container)!.click());
		typeInto(field(container)!, "4");
		press(field(container)!, "Escape");
		expect(field(container)).toBeNull();

		act(() => position(container)!.click());
		typeInto(field(container)!, "4");
		act(() => field(container)!.blur());
		expect(field(container)).toBeNull();
		expect(jump).not.toHaveBeenCalled();
	});
});

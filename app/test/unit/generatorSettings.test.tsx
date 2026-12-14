// @vitest-environment jsdom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/store/settings", () => ({
	getSettings: () => ({ units: "metric" }),
	useSetting: () => "metric",
}));

import { DEFAULT_SETTINGS, type GeneratorSettings } from "@/plugins/generator/engine/types";
import { SettingsPanel } from "@/plugins/generator/ui/SettingsPanel";
import { mount, typeInto } from "./fixtures/harness";

function render(
	objective: "count" | "spacing",
	running = false,
	patch: Partial<GeneratorSettings> = {},
	onChange?: (next: Partial<GeneratorSettings>) => void,
) {
	return mount(
		<SettingsPanel
			settings={{ ...DEFAULT_SETTINGS, objective, ...patch }}
			onChange={onChange ?? (() => {})}
			running={running}
		/>,
	);
}

describe("generator objective settings", () => {
	it("shows sampling allocation only for Count and distance only for Spacing", () => {
		const count = render("count");
		expect(count.container.textContent).toContain("Goal");
		expect(count.container.textContent).toContain("Sampling");
		expect(count.container.textContent).not.toContain("Spacing (");

		const spacing = render("spacing");
		expect(spacing.container.textContent).toContain("Spacing (");
		expect(spacing.container.textContent).toContain("Spacing defines the probe plan.");
		expect(spacing.container.textContent).not.toContain("Sampling");
	});

	it("freezes plan-defining controls while generation runs", () => {
		const view = render("spacing", true);
		const count = [...view.container.querySelectorAll("button")].find(
			(button) => button.textContent === "Count",
		);
		const spacing = [...view.container.querySelectorAll("input")].find((input) =>
			input.closest("label")?.textContent?.startsWith("Spacing"),
		);

		expect(count?.disabled).toBe(true);
		expect(spacing?.disabled).toBe(true);
	});

	it("shows Probe density only for Count with Coverage sampling and freezes it while running", () => {
		const random = render("count", false, { samplingMode: "random" });
		expect(random.container.textContent).not.toContain("Probe density");

		const changes: Partial<GeneratorSettings>[] = [];
		const coverage = render("count", false, { samplingMode: "blueline", probeDensity: 1 }, (next) =>
			changes.push(next),
		);
		const input = [...coverage.container.querySelectorAll("input")].find((el) =>
			el.closest("label")?.textContent?.startsWith("Probe density"),
		)!;
		expect(input.value).toBe("1");
		expect(input.min).toBe("0.25");
		expect(input.max).toBe("8");
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(changes.at(-1)).toEqual({ probeDensity: 2 });

		const running = render("count", true, { samplingMode: "blueline" });
		const frozen = [...running.container.querySelectorAll("input")].find((el) =>
			el.closest("label")?.textContent?.startsWith("Probe density"),
		)!;
		expect(frozen.disabled).toBe(true);

		const spacing = render("spacing", false, { samplingMode: "blueline" });
		expect(spacing.container.textContent).not.toContain("Probe density");
	});
});

describe("generator ranges", () => {
	function field(container: HTMLElement, label: string, nth = 0) {
		return [...container.querySelectorAll("label")]
			.filter((l) => l.textContent?.trim().startsWith(label))
			.map((l) => l.querySelector("input") as HTMLInputElement)[nth];
	}

	function leaveWith(input: HTMLInputElement, text: string) {
		act(() => input.focus());
		typeInto(input, text);
		act(() => input.blur());
	}

	function render(settings: Partial<GeneratorSettings>) {
		const changes: Partial<GeneratorSettings>[] = [];
		const view = mount(
			<SettingsPanel
				settings={{ ...DEFAULT_SETTINGS, ...settings }}
				onChange={(next) => changes.push(next)}
				running={false}
			/>,
		);
		return { container: view.container, changes };
	}

	it("keeps the link count pair from crossing", () => {
		const { container, changes } = render({ filterByLinks: true, minLinks: 1, maxLinks: 5 });
		const advanced = [...container.querySelectorAll(".plugin-section__trigger")].find(
			(trigger) => trigger.textContent === "Advanced filters",
		) as HTMLElement;
		act(() => advanced.click());
		leaveWith(field(container, "Min"), "8");
		expect(changes.at(-1)?.minLinks).toBe(5);
		leaveWith(field(container, "Max"), "0");
		expect(changes.at(-1)?.maxLinks).toBe(1);
	});

	it("stores months as two digits and keeps years in order", () => {
		const { container, changes } = render({
			selectMonths: true,
			rejectOfficial: false,
			fromYear: "2010",
			toYear: "2015",
		});
		leaveWith(field(container, "From month"), "3");
		expect(changes.at(-1)?.fromMonth).toBe("03");
		leaveWith(field(container, "Between years"), "2020");
		expect(changes.at(-1)?.fromYear).toBe("2015");
	});
});

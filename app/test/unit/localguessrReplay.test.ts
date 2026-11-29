import { describe, expect, it } from "vitest";
import type { Layer } from "@deck.gl/core";
import { replayLayers, type Pins, type ReplayPin } from "@/plugins/localguessr/gameMap";
import type { RoundResult } from "@/plugins/localguessr/game";

function round(id: number, guessed: boolean): Pick<RoundResult, "location" | "guess"> {
	return {
		location: { id, lat: id, lng: 0, heading: 0, pitch: 0, zoom: 0, panoId: null },
		guess: guessed ? { lat: id, lng: 1 } : null,
	};
}

const results = [round(10, true), round(11, false), round(12, true)];

const icon = (id: string) => ({
	id,
	url: "",
	width: 1,
	height: 1,
	anchorX: 0,
	anchorY: 0,
	size: 1,
});
const pins: Pins = {
	guess: () => icon("avatar"),
	answer: () => icon("answer"),
	round: (n) => icon(`round:${n}`),
};

function draw(highlighted: number | null, ropeZoom: number | null): Layer[] {
	return replayLayers(results, highlighted, ropeZoom, pins);
}

function layer(layers: Layer[], id: string) {
	return layers.find((l) => l.id === id);
}

function rounds(l: Layer | undefined): number[] {
	return ((l?.props.data ?? []) as ReplayPin[]).map((p) => p.round);
}

describe("replay layers", () => {
	it("draw every answer and only the rounds that were guessed", () => {
		const layers = draw(null, 3);
		expect(rounds(layer(layers, "lg-replay-truth"))).toEqual([0, 1, 2]);
		expect(rounds(layer(layers, "lg-replay-guess"))).toEqual([0, 2]);
		expect(layer(layers, "lg-replay-line")?.props.data).toHaveLength(2);
	});

	it("draw guesses with the player's pin", () => {
		expect(layer(draw(null, 3), "lg-replay-guess")?.props).toHaveProperty("getIcon", pins.guess);
	});

	it("number answers from one", () => {
		const truth = layer(draw(null, 3), "lg-replay-truth")!;
		const { getIcon } = truth.props as unknown as { getIcon: (d: ReplayPin) => { id: string } };
		expect((truth.props.data as ReplayPin[]).map((d) => getIcon(d).id)).toEqual([
			"round:1",
			"round:2",
			"round:3",
		]);
	});

	it("wait for a rope zoom before drawing lines", () => {
		expect(layer(draw(null, null), "lg-replay-line")).toBeUndefined();
	});

	it("dim every other round beneath a highlighted one", () => {
		const layers = draw(2, 3);
		const dimmed = layer(layers, "lg-replay-truth")!;
		const active = layer(layers, "lg-replay-active-truth")!;
		expect(rounds(dimmed)).toEqual([0, 1]);
		expect(rounds(active)).toEqual([2]);
		expect(dimmed.props.opacity).toBeLessThan(1);
		expect(active.props.opacity).toBe(1);
		expect(layers.indexOf(active)).toBeGreaterThan(layers.indexOf(dimmed));
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Deck } from "@deck.gl/core";
import { AnimationLoop } from "@luma.gl/engine";
import { IDLE_FRAME_MS, paceDeck } from "@/lib/render/deckPace";

/** A deck whose loop runs the way luma's does: each frame ends by asking for the next one. */
function fakeDeck() {
	const state = { frames: 0, animationFrames: 0, dirty: false };
	const loop = {
		_requestAnimationFrame() {
			state.animationFrames++;
		},
		_animationFrame(_time: number) {
			state.frames++;
			state.dirty = false;
			this._requestAnimationFrame();
		},
	};
	const deck = {
		animationLoop: loop,
		needsRedraw: (): string | false => (state.dirty ? "dirty" : false),
		setProps(_props: object) {
			state.dirty = true;
		},
		_onPointerMove(_event: unknown) {},
	};
	return { deck, loop, state, typed: deck as unknown as Deck };
}

describe("a paced deck", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("waits a slow tick for its next frame when nothing asked for one", () => {
		const { typed, loop, state } = fakeDeck();
		paceDeck(typed);
		loop._animationFrame(0);
		expect(state.animationFrames).toBe(0);
		vi.advanceTimersByTime(IDLE_FRAME_MS - 1);
		expect(state.frames).toBe(1);
		vi.advanceTimersByTime(1);
		expect(state.frames).toBe(2);
	});

	it("keeps to animation frames while the deck still has something to draw", () => {
		const { typed, deck, loop, state } = fakeDeck();
		paceDeck(typed);
		deck.needsRedraw = () => "animating";
		loop._animationFrame(0);
		loop._animationFrame(0);
		expect(state.animationFrames).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("draws on the next animation frame when props change while idle", () => {
		const { typed, deck, loop, state } = fakeDeck();
		paceDeck(typed);
		loop._animationFrame(0);
		deck.setProps({ layers: [] });
		expect(state.animationFrames).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("draws on the next animation frame when the pointer moves while idle", () => {
		const { typed, deck, loop, state } = fakeDeck();
		paceDeck(typed);
		loop._animationFrame(0);
		deck._onPointerMove({});
		expect(state.animationFrames).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("goes back to the slow tick once a woken frame has drawn", () => {
		const { typed, deck, loop, state } = fakeDeck();
		paceDeck(typed);
		loop._animationFrame(0);
		deck.setProps({ layers: [] });
		loop._animationFrame(0);
		expect(state.animationFrames).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("never leaves two frames pending at once", () => {
		const { typed, deck, loop, state } = fakeDeck();
		paceDeck(typed);
		loop._animationFrame(0);
		deck.setProps({ layers: [] });
		deck.setProps({ layers: [] });
		deck._onPointerMove({});
		expect(state.animationFrames).toBe(1);
		vi.advanceTimersByTime(IDLE_FRAME_MS * 4);
		expect(state.frames).toBe(1);
	});

	it("rides on the loop members luma still has", () => {
		const loop = AnimationLoop.prototype as unknown as Record<string, unknown>;
		expect(typeof loop._requestAnimationFrame).toBe("function");
		expect(typeof loop._animationFrame).toBe("function");
	});
});

import type { Deck } from "@deck.gl/core";

/** How long an idle deck waits for its next frame; a change nothing announced shows within this. */
export const IDLE_FRAME_MS = 250;

type PacedDeck = {
	needsRedraw(): string | false;
	setProps(props: object): void;
	_onPointerMove(event: unknown): void;
	animationLoop: {
		_requestAnimationFrame(): void;
		_animationFrame(time: number): void;
	} | null;
};

/** Holds a deck's frame loop to display rate only while something asks it for frames. deck.gl
 *  otherwise runs a frame every refresh for as long as the deck exists, drawn or not. */
export function paceDeck(deck: Deck): void {
	const paced = deck as unknown as PacedDeck;
	const loop = paced.animationLoop;
	if (!loop) return;

	const animationFrame = loop._requestAnimationFrame.bind(loop);
	let idle: ReturnType<typeof setTimeout> | undefined;
	let asked = false;

	loop._requestAnimationFrame = () => {
		clearTimeout(idle);
		idle = undefined;
		if (asked || paced.needsRedraw()) {
			asked = false;
			animationFrame();
			return;
		}
		idle = setTimeout(() => {
			idle = undefined;
			loop._animationFrame(performance.now());
		}, IDLE_FRAME_MS);
	};

	const ask = () => {
		asked = true;
		if (idle !== undefined) loop._requestAnimationFrame();
	};
	const setProps = paced.setProps.bind(paced);
	paced.setProps = (props) => {
		setProps(props);
		ask();
	};
	const onPointerMove = paced._onPointerMove.bind(paced);
	paced._onPointerMove = (event) => {
		onPointerMove(event);
		ask();
	};
}

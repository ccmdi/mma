const modes = Object.freeze({
	moving: Object.freeze({ move: true, look: true, zoom: true }),
	"no-move": Object.freeze({ move: false, look: true, zoom: true }),
	nmpz: Object.freeze({ move: false, look: false, zoom: false }),
});

/** The movement restrictions applied to a panorama. */
export type MovementMode = keyof typeof modes;

/** Movement permissions shared by panorama controls and input handlers. @api @unstable */
export const Movement = Object.freeze({
	/** Read the permissions for a saved movement mode. */
	get: (mode: MovementMode | "noMove") => modes[mode === "noMove" ? "no-move" : mode],
	/** The native navigation options for a saved movement mode. */
	options(mode: MovementMode | "noMove") {
		const { move, zoom } = this.get(mode);
		return { linksControl: move, clickToGo: move, scrollwheel: zoom };
	},
});

const modes = {
	moving: { move: true, look: true, zoom: true },
	"no-move": { move: false, look: true, zoom: true },
	nmpz: { move: false, look: false, zoom: false },
} as const;

/** The movement restrictions applied to a panorama. */
export type MovementMode = keyof typeof modes;

/** Movement permissions shared by panorama controls and input handlers. @api @unstable */
export const Movement = {
	/** Read the permissions for a movement mode. */
	get: (mode: MovementMode) => modes[mode],
	/** The native navigation options for a movement mode. */
	options(mode: MovementMode) {
		const { move, zoom } = this.get(mode);
		return { linksControl: move, clickToGo: move, scrollwheel: zoom };
	},
} as const;

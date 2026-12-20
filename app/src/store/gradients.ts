import type { RGB } from "@/bindings.gen";
import { GRADIENTS, type Gradient } from "@/lib/util/gradient";
import {
	getLocal,
	persisted,
	reloadLocal,
	setLocal,
	useLocalStorage,
} from "@/lib/hooks/useLocalStorage";
import { bridgeAcrossWindows, emit } from "@/lib/events";
import { t } from "@/lib/i18n";

const CUSTOM = persisted<Gradient[]>("gradients", []);

bridgeAcrossWindows("gradients:changed", () => void reloadLocal(CUSTOM));

function save(gradients: Gradient[]) {
	setLocal(CUSTOM, gradients);
	emit("gradients:changed");
}

/** Color gradients: the built-in ones, and the ones made on this device. @api @unstable */
export const Gradients = {
	/** The gradients made on this device. */
	custom: (): Gradient[] => getLocal(CUSTOM),
	/** The gradients made on this device, re-rendering when they change. */
	useCustom: (): Gradient[] => useLocalStorage(CUSTOM)[0],
	/** The gradient `id` names: a built-in one, one made on this device, or one of `others`. */
	find: (id: string, others: readonly Gradient[] = []): Gradient | undefined =>
		[...GRADIENTS, ...getLocal(CUSTOM), ...others].find((g) => g.id === id),
	/** Add an editable copy of `from` and return it. */
	add: (from: Gradient): Gradient => {
		const copy: Gradient = {
			id: crypto.randomUUID(),
			name: t("{name} copy", { name: from.name }),
			stops: from.stops.map((s) => ({ color: [...s.color] as RGB, pos: s.pos })),
		};
		save([...getLocal(CUSTOM), copy]);
		return copy;
	},
	/** Change a gradient made on this device. */
	update: (id: string, patch: Partial<Omit<Gradient, "id">>): void =>
		save(getLocal(CUSTOM).map((g) => (g.id === id ? { ...g, ...patch } : g))),
	/** Delete a gradient made on this device. */
	remove: (id: string): void => save(getLocal(CUSTOM).filter((g) => g.id !== id)),
};

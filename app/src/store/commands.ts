import { emit, track } from "@/lib/events";
import { trackDisposable } from "@/plugins/scope";
import { getSettings, setSetting } from "./settings";

export type CommandGroup = "Map" | "Selections" | "Bulk Operations" | "Tags";

export interface CommandDef {
	label: string;
	/** An MDI icon path, shown in the palette and on the toolbar when pinned. */
	icon?: string;
	/** The palette section it is listed under. */
	group: CommandGroup;
	/** The key it runs on until the user rebinds it, such as `"Mod+Shift+r"`. */
	defaultBinding?: string;
	/** More words the palette search matches. */
	aliases?: string[];
	execute: () => unknown;
	/** Greys the command out while it returns false. */
	enabled?: () => boolean;
}

export interface Command extends CommandDef {
	/** Unique across the app and kept by pins and key bindings, so prefix it with your plugin's id. */
	id: string;
}

let commands: readonly Command[] = [];

export function runCommand(cmd: Command): void {
	void Promise.resolve(cmd.execute());
}

/** Add a command to the palette, where it can be pinned and bound to a key. Added from
 *  `activate`, it lasts until the plugin deactivates; the returned function removes it sooner.
 *  @api @unstable */
export function registerCommand(command: Command): () => void {
	if (getCommand(command.id)) throw new Error(`A command "${command.id}" is already registered`);
	commands = [...commands, command];
	emit("commands:changed");
	const remove = () => {
		commands = commands.filter((c) => c !== command);
		emit("commands:changed");
	};
	trackDisposable(remove);
	return remove;
}

export function getCommands(): readonly Command[] {
	track("commands:changed");
	return commands;
}

export function getCommand(id: string): Command | undefined {
	return getCommands().find((c) => c.id === id);
}

export function togglePinnedCommand(id: string): void {
	const pinned = getSettings().pinnedCommands;
	const idx = pinned.indexOf(id);
	setSetting("pinnedCommands", idx >= 0 ? pinned.toSpliced(idx, 1) : [...pinned, id]);
}

export function movePinnedCommand(index: number, direction: -1 | 1): void {
	const pinned = getSettings().pinnedCommands;
	const target = index + direction;
	if (target < 0 || target >= pinned.length) return;
	setSetting("pinnedCommands", pinned.with(index, pinned[target]).with(target, pinned[index]));
}

export function removePinnedAt(index: number): void {
	setSetting("pinnedCommands", getSettings().pinnedCommands.toSpliced(index, 1));
}

export function insertSeparator(index: number, position: "before" | "after"): void {
	const at = position === "before" ? index : index + 1;
	setSetting("pinnedCommands", getSettings().pinnedCommands.toSpliced(at, 0, "---"));
}

export function reorderPinned(fromIndex: number, toIndex: number): void {
	const pinned = getSettings().pinnedCommands;
	setSetting(
		"pinnedCommands",
		pinned.toSpliced(fromIndex, 1).toSpliced(toIndex, 0, pinned[fromIndex]),
	);
}

import { useEffect, useRef, useMemo, useCallback, useEffectEvent } from "react";
import { getCommands, runCommand } from "@/store/commands";
import { getBinding } from "@/lib/util/hotkeys";
import { isWeb } from "@/lib/util/util";
import { appWindow } from "@/lib/window";

const IS_MAC = /Mac|iPod|iPhone|iPad/i.test(navigator.platform);

interface ParsedKey {
	ctrl: boolean;
	alt: boolean;
	meta: boolean;
	shift: boolean;
	key: string;
}

function parseCombo(combo: string): ParsedKey {
	if (combo === "+") {
		return { ctrl: false, alt: false, meta: false, shift: false, key: "+" };
	}
	const parts = combo.split("+");
	const parsed: ParsedKey = { ctrl: false, alt: false, meta: false, shift: false, key: "" };
	for (const p of parts) {
		const lower = p.toLowerCase();
		if (lower === "mod" || lower === "control" || lower === "ctrl") {
			if (IS_MAC) parsed.meta = true;
			else parsed.ctrl = true;
		} else if (lower === "alt") {
			parsed.alt = true;
		} else if (lower === "meta") {
			parsed.meta = true;
		} else if (lower === "shift") {
			parsed.shift = true;
		} else if (lower === "plus") {
			parsed.key = "+";
		} else if (lower === "comma") {
			// A bare "," would read as the alternative separator in parseHotkey.
			parsed.key = ",";
		} else {
			parsed.key = lower;
		}
	}
	return parsed;
}

export function parseHotkey(hotkeyStr: string): ParsedKey[][] {
	return hotkeyStr.split(",").map((alt) =>
		alt
			.trim()
			.split(" ")
			.map((combo) => parseCombo(combo.trim())),
	);
}

const MAC_GLYPHS = new Map([
	["mod", "⌘"],
	["meta", "⌘"],
	["ctrl", "⌃"],
	["control", "⌃"],
	["alt", "⌥"],
	["shift", "⇧"],
	["arrowleft", "←"],
	["arrowright", "→"],
	["arrowup", "↑"],
	["arrowdown", "↓"],
]);
const KEY_WORDS = new Map([
	["mod", "Ctrl"],
	["ctrl", "Ctrl"],
	["control", "Ctrl"],
	["meta", "Meta"],
	["alt", "Alt"],
	["shift", "Shift"],
	["arrowleft", "Left"],
	["arrowright", "Right"],
	["arrowup", "Up"],
	["arrowdown", "Down"],
	["plus", "+"],
	["comma", ","],
	["space", "Space"],
]);

function keyLabel(part: string, mac: boolean): string {
	const lower = part.toLowerCase();
	const named = (mac && MAC_GLYPHS.get(lower)) || KEY_WORDS.get(lower);
	if (named) return named;
	return part.charAt(0).toUpperCase() + part.slice(1);
}

function comboKeys(combo: string): string[] {
	if (combo === "+") return ["+"];
	return combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
}

/** Display form of a stored binding: glyphs on Mac ("Mod+Shift+k" -> "⌘⇧K"), words
 *  elsewhere ("Ctrl+Shift+K"). */
export function formatBinding(binding: string, mac = IS_MAC): string {
	return binding
		.split(",")
		.map((alt) =>
			alt
				.trim()
				.split(" ")
				.map((combo) =>
					comboKeys(combo.trim())
						.map((key) => keyLabel(key, mac))
						.join(mac ? "" : "+"),
				)
				.join(" "),
		)
		.join(", ");
}

// Number-row physical key. e.key here is shift-dependent (Shift+0 -> ")"), so we key
// off e.code to speak in base digits and keep Shift explicit in the combo.
const DIGIT_CODE = /^Digit([0-9])$/;
const LETTER_CODE = /^Key([A-Z])$/;
const US_PUNCTUATION_BY_CODE = new Map([
	["Backquote", "`"],
	["Minus", "-"],
	["Equal", "="],
	["BracketLeft", "["],
	["BracketRight", "]"],
	["Backslash", "\\"],
	["Semicolon", ";"],
	["Quote", "'"],
	["Comma", ","],
	["Period", "."],
	["Slash", "/"],
]);
const LETTER = /^\p{L}$/u;
const LATIN = /\p{Script=Latin}/u;

// A non-Latin layout (Cyrillic, Greek, ...) types letters no binding can name, so those
// keys fall back to where they sit on a US layout.
function positionalKey(e: KeyboardEvent): string | undefined {
	const digit = e.code?.match(DIGIT_CODE);
	if (digit) return digit[1];
	if (!LETTER.test(e.key) || LATIN.test(e.key)) return undefined;
	const letter = e.code?.match(LETTER_CODE);
	if (letter) return letter[1].toLowerCase();
	return US_PUNCTUATION_BY_CODE.get(e.code);
}

/** The key name a binding uses for this event, before lowercasing. */
export function eventKey(e: KeyboardEvent): string {
	const key = positionalKey(e) ?? e.key;
	if (key === " ") return "space";
	if (key === "=") return "+";
	return key;
}

/** Canonical combo string for a captured keydown, or null for a bare modifier. */
export function buildComboString(e: KeyboardEvent): string | null {
	if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return null;

	const parts: string[] = [];
	if (e.ctrlKey && !IS_MAC) parts.push("Mod");
	if (e.metaKey && IS_MAC) parts.push("Mod");
	if (e.ctrlKey && IS_MAC) parts.push("Ctrl");
	if (e.metaKey && !IS_MAC) parts.push("Meta");
	if (e.altKey) parts.push("Alt");
	if (e.shiftKey) parts.push("Shift");

	let keyName = eventKey(e);
	if (keyName === ",") keyName = "comma";
	else if (keyName === "+") keyName = "plus";
	else if (keyName.length === 1) keyName = keyName.toLowerCase();

	parts.push(keyName);
	return parts.join("+");
}

const SHIFTED_CHARS = new Set('?!@#$%^&*()_+{}|:"<>~');

// ignoreAlt: Alt is the global "slow" navigation modifier, so nav handlers match
// bindings regardless of whether Alt is held. Single source of truth for that rule.
export function matchesKey(
	e: KeyboardEvent,
	pk: ParsedKey,
	opts?: { ignoreAlt?: boolean; ignoreShift?: boolean },
): boolean {
	const ctrl = e.ctrlKey;
	const alt = e.altKey;
	const meta = e.metaKey;
	const shift = e.shiftKey;
	const key = eventKey(e).toLowerCase();

	// Digit row keeps Shift explicit (key is normalized via e.code), so the implied-shift
	// relaxation must not apply or Shift+1 would also match a bare "1" binding.
	const digit = DIGIT_CODE.test(e.code ?? "");
	const shiftImplied = !digit && (SHIFTED_CHARS.has(pk.key) || SHIFTED_CHARS.has(e.key));

	return (
		ctrl === pk.ctrl &&
		(opts?.ignoreAlt || alt === pk.alt) &&
		meta === pk.meta &&
		(opts?.ignoreShift || shiftImplied || shift === pk.shift) &&
		key === pk.key
	);
}

const FUNCTION_KEY = /^f\d+$/;

// Function keys only. Modifier combos are not safe to claim: the text editing layer owns
// Mod+A/C/V/X/Z/Y everywhere, and macOS adds Ctrl+A/E/K/D/F/B/N/P on top. Bindings that
// genuinely want to run inside a field opt in with `enableInInputs`.
/** Whether a binding may fire while a text field has focus. */
export function firesInEditable(pk: ParsedKey): boolean {
	return FUNCTION_KEY.test(pk.key);
}

// Modifiers on their own, an IME composing ("Process") and accent dead keys: never shortcuts.
const NON_SHORTCUT_KEYS = new Set([
	"Control",
	"Alt",
	"Shift",
	"Meta",
	"AltGraph",
	"OS",
	"Process",
	"Dead",
]);
const TEXT_EDITING_KEYS = new Set([
	"a",
	"c",
	"v",
	"x",
	"z",
	"y",
	"arrowleft",
	"arrowright",
	"arrowup",
	"arrowdown",
	"home",
	"end",
	"backspace",
	"delete",
	"insert",
]);
const OS_COMBOS = (IS_MAC ? ["Mod+q", "Mod+h", "Mod+Alt+h", "Mod+m", "Mod+w"] : ["Alt+f4"]).map(
	parseCombo,
);
const DEV_COMBOS = [
	"F12",
	"Mod+Shift+i",
	"Mod+Shift+j",
	"Mod+Shift+c",
	"F5",
	"Mod+r",
	"Mod+Shift+r",
].map(parseCombo);

/** Whether a key the app left unclaimed may still do what the webview or OS does with it:
 *  typing and caret movement, copy and select-all, the OS's window keys, and devtools in dev. */
function webviewKeepsKey(e: KeyboardEvent): boolean {
	if (NON_SHORTCUT_KEYS.has(e.key)) return true;
	if (OS_COMBOS.some((pk) => matchesKey(e, pk))) return true;
	if (import.meta.env.DEV && DEV_COMBOS.some((pk) => matchesKey(e, pk))) return true;
	const key = eventKey(e).toLowerCase();
	if (FUNCTION_KEY.test(key)) return false;
	const mod = e.ctrlKey || e.metaKey;
	if (!mod && !e.altKey) return true;
	if (isEditableElement(e.target)) {
		if (!mod || e.getModifierState("AltGraph")) return true;
		if (IS_MAC && !e.metaKey) return true;
		return TEXT_EDITING_KEYS.has(key);
	}
	return mod && !e.altKey && (key === "c" || key === "a" || key === "v");
}

/** In the desktop app, keys no binding claims, the context menu and mouse back/forward do nothing; F11 toggles the window's fullscreen. */
export function ownWebviewInput(): void {
	if (isWeb()) return;
	document.addEventListener("keydown", (e) => {
		if (e.key === "F11") void appWindow.isFullscreen().then((fs) => appWindow.setFullscreen(!fs));
	});
	window.addEventListener("keydown", (e) => {
		if (!e.defaultPrevented && !webviewKeepsKey(e)) e.preventDefault();
	});
	document.addEventListener("contextmenu", (e) => e.preventDefault());
	const historyStep = (e: MouseEvent) => (e.button === 3 ? -1 : e.button === 4 ? 1 : 0);
	window.addEventListener("mousedown", (e) => {
		if (historyStep(e)) e.preventDefault();
	});
	window.addEventListener("mouseup", (e) => {
		const step = historyStep(e);
		if (!step) return;
		e.preventDefault();
		history.go(step);
	});
}

/** True while a plugin overlay owns the keyboard. `data-plugin-overlay` is
 *  the same contract the CSS uses to hide the editor shell; every editor-level key handler
 *  yields on it, whatever phase or target it listens on -- per-key suppression from inside
 *  the overlay cannot reach listeners registered earlier or on window capture. */
export function pluginOverlayOwnsInput(): boolean {
	return document.querySelector("[data-plugin-overlay]") !== null;
}

export function isEditableElement(el: EventTarget | null): boolean {
	if (!(el instanceof HTMLElement)) return false;
	const tag = el.tagName.toLowerCase();
	const type = (el.getAttribute("type") ?? "").toLowerCase();
	return (
		tag === "select" ||
		tag === "textarea" ||
		(tag === "input" &&
			type !== "submit" &&
			type !== "reset" &&
			type !== "checkbox" &&
			type !== "radio" &&
			type !== "file" &&
			type !== "range") ||
		el.isContentEditable
	);
}

/** True when the element treats Enter/Space as its own activation (buttons, links, and
 *  anything given a button role). Editor-level Enter handlers must yield to it. */
export function isActivationElement(el: EventTarget | null): boolean {
	if (!(el instanceof HTMLElement)) return false;
	const tag = el.tagName.toLowerCase();
	if (tag === "button" || tag === "summary") return true;
	if (tag === "a" && el.hasAttribute("href")) return true;
	const role = (el.getAttribute("role") ?? "").toLowerCase();
	return role === "button" || role === "link" || role === "menuitem" || role === "tab";
}

export function useHotkey(
	hotkey: string,
	callback: (e: KeyboardEvent) => void,
	options: {
		enableInInputs?: boolean;
		bubble?: boolean;
		ignoreAlt?: boolean;
		ignoreShift?: boolean;
		/** Checked before the key is claimed, so a temporarily inactive binding lets the
		 *  event fall through to lower-priority handlers. */
		enabled?: () => boolean;
	} = {},
) {
	const parsed = useMemo(() => parseHotkey(hotkey), [hotkey]);

	const onKey = useEffectEvent((e: KeyboardEvent) => {
		if (e.defaultPrevented) return;
		if (pluginOverlayOwnsInput()) return;
		const editable = !options.enableInInputs && isEditableElement(e.target);

		for (const alt of parsed) {
			if (
				alt.length === 1 &&
				matchesKey(e, alt[0], { ignoreAlt: options.ignoreAlt, ignoreShift: options.ignoreShift })
			) {
				if (options.enabled && !options.enabled()) return;
				if (editable && !firesInEditable(alt[0])) return;
				e.preventDefault();
				callback(e);
				return;
			}
		}
	});

	useEffect(() => {
		const handler = (e: KeyboardEvent) => onKey(e);
		// Default: capture phase so global hotkeys fire before focused widgets (e.g. the SV
		// pano viewer) that stopPropagation arrow/wasd keys in their own capture handler.
		// Bubble phase is for lower-priority handlers that yield to capture-phase ones.
		const useCapture = !options.bubble;
		document.addEventListener("keydown", handler, useCapture);
		return () => document.removeEventListener("keydown", handler, useCapture);
	}, [options.bubble]);
}

export function useHotkeyRef<T extends HTMLElement = HTMLButtonElement>(
	hotkey: string,
	options: { enableInInputs?: boolean } = {},
) {
	const ref = useRef<T>(null);
	useHotkey(
		hotkey,
		useCallback(() => {
			ref.current?.click();
		}, []),
		options,
	);
	return ref;
}

export function useCommandHotkeys() {
	useEffect(() => {
		function handler(e: KeyboardEvent) {
			if (e.defaultPrevented) return;
			if (pluginOverlayOwnsInput()) return;
			const editable = isEditableElement(e.target);

			for (const cmd of getCommands()) {
				const binding = getBinding(cmd.id);
				if (!binding) continue;

				const parsed = parseHotkey(binding);
				for (const alt of parsed) {
					if (alt.length === 1 && matchesKey(e, alt[0])) {
						if (editable && !firesInEditable(alt[0])) return;
						// Before the enabled check, or a disabled command leaks the key to the browser.
						e.preventDefault();
						if (cmd.enabled && !cmd.enabled()) return;
						runCommand(cmd);
						return;
					}
				}
			}
		}
		document.addEventListener("keydown", handler, true);
		return () => document.removeEventListener("keydown", handler, true);
	}, []);
}

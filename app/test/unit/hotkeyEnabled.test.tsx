// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { useEffect } from "react";
import { mount } from "./fixtures/harness";
import { useHotkey } from "@/lib/hooks/useHotkey";

/** Registers the gated hotkey first, then a later bubble listener standing in for
 *  the node-path canceller that must still see the key. */
function Harness({
	enabled,
	onHotkey,
	onLater,
}: {
	enabled: () => boolean;
	onHotkey: () => void;
	onLater: (prevented: boolean) => void;
}) {
	useHotkey("escape", onHotkey, { bubble: true, enabled });
	useEffect(() => {
		const handler = (e: KeyboardEvent) => onLater(e.defaultPrevented);
		document.addEventListener("keydown", handler);
		return () => document.removeEventListener("keydown", handler);
	}, [onLater]);
	return null;
}

const pressEscape = () =>
	document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));

describe("useHotkey enabled predicate", () => {
	it("claims the key while enabled", () => {
		const onHotkey = vi.fn();
		const onLater = vi.fn();
		mount(<Harness enabled={() => true} onHotkey={onHotkey} onLater={onLater} />);
		pressEscape();
		expect(onHotkey).toHaveBeenCalledOnce();
		expect(onLater).toHaveBeenCalledWith(true);
	});

	it("lets the key fall through to later handlers while disabled", () => {
		const onHotkey = vi.fn();
		const onLater = vi.fn();
		mount(<Harness enabled={() => false} onHotkey={onHotkey} onLater={onLater} />);
		pressEscape();
		expect(onHotkey).not.toHaveBeenCalled();
		expect(onLater).toHaveBeenCalledWith(false);
	});
});

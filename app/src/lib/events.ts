import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ChangeEvent } from "@/bindings.gen";
import { emit as tauriEmit, listen } from "@tauri-apps/api/event";
import { appWindow, hasWindowHost } from "@/lib/window";
import { log } from "@/lib/util/log";
import type { Selection } from "@/bindings.gen";
import type { MapDetails } from "@/store/store";

/** Phantom helper: captures a payload type at the value level without a real value. */
const event = <T>() => null as T;

/** Every app event and what it hands its listeners. A `<noun>:change` event carries the change
 *  itself; a `<noun>:changed` event carries nothing and means the state its noun names moved,
 *  so listeners re-read it. A noun takes one of the two forms, never both. */
const EVENT_DEFS = {
	/** A change to the open map: the version it reached, the locations it added, removed and
	 *  updated, and the derived state that moved. */
	"store:change": event<ChangeEvent>(),
	"selection:change": event<Selection[]>(),
	"open:change": event<number | null>(),
	/** @deprecated v0.12.0. Listen for `open:change`. @unstable */
	"active:change": event<number | null>(),
	"map:open": event<MapDetails>(),
	"map:close": event<void>(),
	/** @unstable */
	"map:saved": event<void>(),
	/** The open map's state, as `Store.get` and `Store.use` read it, moved. @unstable */
	"snapshot:changed": event<void>(),
	/** A plugin's store in the open map moved ahead of the map, on a write not yet saved. @unstable */
	"map-storage:changed": event<void>(),
	/** @unstable */
	"editor:changed": event<void>(),
	"map-list:changed": event<void>(),
	/** @unstable */
	"saved-selections:changed": event<void>(),
	"settings:changed": event<void>(),
	/** @unstable */
	"fullscreen:changed": event<void>(),
	"plugins:changed": event<void>(),
	/** @unstable */
	"commands:changed": event<void>(),
	/** @unstable */
	"sync-links:changed": event<void>(),
	/** @unstable */
	"map-badges:changed": event<void>(),
	/** @unstable */
	"hotkeys:changed": event<void>(),
	/** @unstable */
	"gradients:changed": event<void>(),
	/** @unstable */
	"toasts:changed": event<void>(),
	/** @unstable */
	"jobs:changed": event<void>(),
	/** @unstable */
	"bulkruns:changed": event<void>(),
	/** @unstable */
	"scene:changed": event<void>(),
	/** @unstable */
	"measure:changed": event<void>(),
	/** @unstable */
	"anchor:changed": event<void>(),
	/** @unstable */
	"viewport-lock:changed": event<void>(),
	"seen:changed": event<void>(),
	"account:changed": event<void>(),
	/** @unstable */
	"update:changed": event<void>(),
	/** @unstable */
	"review:changed": event<void>(),
	"fields:changed": event<void>(),
	/** @unstable */
	"route:changed": event<void>(),
	/** @unstable */
	"import-markers:changed": event<void>(),
	/** @unstable */
	"diff-markers:changed": event<void>(),
	/** @unstable */
};

export type EditorEventMap = typeof EVENT_DEFS;
export type EditorEvent = keyof EditorEventMap;

declare const pluginEventPayload: unique symbol;
/** One of a plugin's own events, named `plugin:<plugin id>:<name>` and carrying a `T` to whoever
 *  hears it. `definePluginEvent` makes one. @unstable */
export type PluginEvent<T = void> = `plugin:${string}:${string}` & {
	readonly [pluginEventPayload]: T;
};
type AnyEvent = EditorEvent | PluginEvent<unknown>;
/** What an event hands its handlers. */
export type EventPayload<E extends EditorEvent | PluginEvent<unknown>> = E extends EditorEvent
	? EditorEventMap[E]
	: E extends PluginEvent<infer T>
		? T
		: never;
export type EventHandler<E extends EditorEvent | PluginEvent<unknown>> = (
	payload: EventPayload<E>,
) => void;

/** Events whose payload is `void` may be emitted with no argument; all others require one. */
type EmitArgs<E extends AnyEvent> = EventPayload<E> extends void ? [] : [payload: EventPayload<E>];

const ALL_EVENTS = Object.keys(EVENT_DEFS) as EditorEvent[];

const handlers = new Map<AnyEvent, Set<(payload: never) => void>>();
const versions = new Map<AnyEvent, number>();

export function emit<E extends AnyEvent>(evt: E, ...args: EmitArgs<E>): void {
	versions.set(evt, (versions.get(evt) ?? 0) + 1);
	if (!applyingRemote && bridgedEvents.has(evt)) {
		void tauriEmit(`xwin:${evt}`, appWindow.label).catch((e) =>
			log.error(`[event] broadcast ${evt}:`, e),
		);
	}
	const set = handlers.get(evt);
	if (!set) return;
	const payload = args[0] as never;
	for (const h of set) {
		try {
			h(payload);
		} catch (e) {
			log.error(`[event] ${evt}:`, e);
		}
	}
}

/** Events with no payload; the only kind a cross-window bridge can mirror, since the
 *  receiver rereads state instead of receiving it. */
type VoidEvent = { [E in EditorEvent]: EditorEventMap[E] extends void ? E : never }[EditorEvent];

const bridgedEvents = new Set<AnyEvent>();
let applyingRemote = false;

/** Mirror `event` to every window: local emits also broadcast a Tauri event, and another
 *  window's broadcast runs `rehydrate` (reread the backing store into module state) before
 *  re-emitting locally, so all consumers update through their normal subscription. Emits
 *  during `rehydrate` don't re-broadcast, so two bridged windows can't echo. */
export function bridgeAcrossWindows(event: VoidEvent, rehydrate: () => void): void {
	if (!hasWindowHost) return;
	bridgedEvents.add(event);
	void listen<string>(`xwin:${event}`, (e) => {
		if (e.payload === appWindow.label) return;
		applyingRemote = true;
		try {
			rehydrate();
			emit(event);
		} finally {
			applyingRemote = false;
		}
	});
}

/** Normalizes event input into a stable key, event list, and subscribe callback. */
function useEventSubscription(evt: AnyEvent | readonly AnyEvent[]) {
	const key = Array.isArray(evt) ? evt.join("|") : (evt as string);
	const events = useMemo(() => key.split("|") as AnyEvent[], [key]);
	const sub = useCallback((cb: () => void) => subscribeMany(events, cb), [events]);
	return { events, sub };
}

/** Subscribe to an event and derive a reactive value from it. The value itself is the
 *  `useSyncExternalStore` snapshot, so consumers re-render only when its reference
 *  changes (`Object.is`). Two invariants follow:
 *  - `getValue` must return a cached/stable reference, never construct one per call
 *  - producers must reassign the published reference, never mutate it in place */
export function useEventValue<T>(evt: AnyEvent | readonly AnyEvent[], getValue: () => T): T {
	const { sub } = useEventSubscription(evt);
	// getValue doubles as the server snapshot: the value is module state either way.
	return useSyncExternalStore(sub, getValue, getValue);
}

let reads: Set<AnyEvent> | null = null;

/** Mark state that `evt` announces as read, so a tracked read follows it. A getter of
 *  module state calls it with the event its writes emit. @unstable */
export function track(evt: AnyEvent): void {
	reads?.add(evt);
}

interface Tracked<T> {
	value: T;
	events: AnyEvent[];
	key: string;
}

function runTracked<T>(read: () => T): Tracked<T> {
	const outer = reads;
	const seen = (reads = new Set());
	try {
		const value = read();
		const events = [...seen].sort();
		return { value, events, key: events.join("|") };
	} finally {
		reads = outer;
		seen.forEach((e) => outer?.add(e));
	}
}

/** React hook: what `read` returns, re-rendering when any state it read moves. `read` follows
 *  the `useEventValue` rule: a stable reference until that state moves. @unstable */
export function useTracked<T>(read: () => T): T {
	const last = useRef<Tracked<T> | null>(null);
	const snapshot = (): Tracked<T> => {
		const next = runTracked(read);
		const prev = last.current;
		if (prev && Object.is(prev.value, next.value) && prev.key === next.key) return prev;
		return (last.current = next);
	};
	return useEventValue(snapshot().events, snapshot).value;
}

/** React hook: re-renders when the given event(s) fire. Returns a version counter. */
export function useEvent(evt: AnyEvent | readonly AnyEvent[]): number {
	const { events, sub } = useEventSubscription(evt);
	const snap = useCallback(
		() => events.reduce((sum, e) => sum + (versions.get(e) ?? 0), 0),
		[events],
	);
	return useSyncExternalStore(sub, snap);
}

export function subscribe<E extends AnyEvent>(evt: E, handler: EventHandler<E>): () => void {
	let set = handlers.get(evt);
	if (!set) {
		set = new Set();
		handlers.set(evt, set);
	}
	const h = handler as (payload: never) => void;
	set.add(h);
	return () => {
		set!.delete(h);
	};
}

export const changedLocations = (e: ChangeEvent): boolean =>
	e.added.length + e.updated.length + e.removed.length > 0;

/** Subscribe one payload-agnostic handler to several events; returns a single combined unsubscribe. */
export function subscribeMany(events: readonly AnyEvent[], handler: () => void): () => void {
	const unsubs = events.map((e) => subscribe(e, handler));
	return () => unsubs.forEach((u) => u());
}

/** Events under a given `namespace:` prefix, derived from the event map. */
type EventsWithPrefix<P extends string> = Extract<EditorEvent, `${P}:${string}`>;
const eventsWithPrefix = <P extends string>(
	prefix: [EventsWithPrefix<P>] extends [never] ? `No events match prefix "${P}:"` : P,
): EventsWithPrefix<P>[] =>
	ALL_EVENTS.filter((e): e is EventsWithPrefix<P> => e.startsWith(`${prefix}:`));

/** Signals that change what the map overlay draws. A module whose state reaches
 *  `buildSceneLayers` belongs here; every map surface repaints on all of them, so such a
 *  module emits its own event and never calls back into the surface. Not prefix-derived:
 *  the members share a consequence, not a namespace. */
export const OVERLAY_REPAINT_EVENTS = [
	"snapshot:changed",
	"editor:changed",
	"scene:changed",
	"seen:changed",
	"anchor:changed",
	"measure:changed",
	"import-markers:changed",
	"diff-markers:changed",
] as const satisfies readonly EditorEvent[];

/** Selection-related events. */
export const SELECTION_EVENTS = eventsWithPrefix("selection");
/** Map open/close lifecycle. */
export const MAP_LIFECYCLE_EVENTS = eventsWithPrefix("map");

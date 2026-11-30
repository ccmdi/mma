import type * as bindings from "@/bindings.gen";
import type { CameraFrame, Location } from "@/bindings.gen";
import { isPinned, type LocationPOV, type PanoCapture, type PanoView } from "@/types";
import { clamp, range, type Cancelled, type Ok } from "@/types/util";
import { getSettings, panoDisplayOptions } from "@/store/settings";
import { google, loadOpenSV } from "@/lib/sv/opensv";
import { patchOpenSV, setPanoHovered } from "@/lib/sv/opensvPatch";
import { drawScaled, hasImagery, sceneCanvas } from "@/lib/sv/panoCapture";
import { nearestHeading, normalizeHeading, reverseHeading, wrapDeg } from "@/lib/geo/geo";
import { serial } from "@/lib/util/concurrent";
import { latest } from "@/lib/util/latest";
import { toast as showToast } from "@/lib/util/toast";
import { releaseWebglContexts } from "@/lib/render/webglContexts";
import { emit as emitEvent } from "@/lib/events";
import { StreetView } from "@/lib/sv/streetView";

export type Pano = bindings.Pano;
export type PanoDestination = string | google.maps.LatLngLiteral;
export type PanoViewer = Pick<Viewer, keyof Viewer>;
export type PanoFrame = CameraFrame & { zoom?: number };
export type PanoEvent =
	| "pov_changed"
	| "zoom_changed"
	| "links_changed"
	| "status_changed"
	| "pano_changed"
	| "loaded";

const REVEAL_MS = 280;
const TURN_MS = 160;
const RESOLUTION_CAP = 64;
const KEYS_KEPT_FROM_MAP = new Set([
	"arrowleft",
	"arrowright",
	"arrowup",
	"arrowdown",
	"w",
	"a",
	"s",
	"d",
	"+",
	"-",
	"=",
]);
const CROSSHAIR_REGION = '.gm-style > div[role="region"]';

const resolutions = new Map<string, Promise<string | null>>();

function destination(loc: Location): PanoDestination {
	if (isPinned(loc)) return loc.panoId;
	return { lat: loc.lat, lng: loc.lng };
}

const frames = new Map<string, CameraFrame>();
const ZOOM = range([-3, 4]);
const PITCH = range([-89, 89]);

/** Conversion between stored and display zoom, and one step in either direction. */
const zoomScale = {
	range: ZOOM,
	/** Stored zero renders fully zoomed out. */
	display: (stored: number) => (stored === 0 ? ZOOM.min : stored),
	/** Fully zoomed out is stored as zero. */
	stored: (display: number) => (display <= ZOOM.min ? 0 : display),
	in: (z: number) => (z < 0 ? 0 : Math.min(ZOOM.max, z + 1)),
	out: (z: number) => (z <= 0 ? ZOOM.min : z - 1),
};

/** An independent viewer with its own camera, requests, listeners and mounts. */
class Viewer {
	private readonly container = document.createElement("div");
	private readonly options = panoDisplayOptions(getSettings());
	private native: google.maps.StreetViewPanorama | undefined;
	private readonly moves = latest<string | null>();
	private activeTurn: { target: CameraFrame; stop: () => void } | null = null;
	private readonly jumpsAhead = serial();
	private readonly subscribers: Record<PanoEvent, Set<() => void>> = {
		pov_changed: new Set(),
		zoom_changed: new Set(),
		links_changed: new Set(),
		status_changed: new Set(),
		pano_changed: new Set(),
		loaded: new Set(),
	};
	private listeners: google.maps.MapsEventListener[] = [];
	private readonly mounts: HTMLElement[] = [];
	private containerObserver: ResizeObserver | null = null;
	private resizeFrame = 0;
	private lock: (PanoFrame & { zoom: number }) | null = null;
	private readonly initialization = latest<void>();
	private readonly loading = this.initialization.replace(async (signal) => {
		await loadOpenSV();
		if (!signal.aborted) this.build();
	});

	constructor() {
		Object.assign(this.container.style, { width: "100%", height: "100%" });
		this.container.addEventListener("pointerenter", () => setPanoHovered(true));
		this.container.addEventListener("pointerleave", () => setPanoHovered(false));
		const keepFromMap = (event: KeyboardEvent) => {
			if (KEYS_KEPT_FROM_MAP.has(event.key.toLowerCase())) event.stopPropagation();
		};
		this.container.addEventListener("keydown", keepFromMap, true);
		this.container.addEventListener("keyup", keepFromMap, true);
	}

	/** Wait for the viewer to initialize. */
	ready = async (): Promise<PanoViewer> => {
		const result = await this.loading;
		if (result.status === "error") throw result.error;
		if (result.status === "cancelled" || !this.exists())
			throw new Error("Street View has been disposed");
		return this;
	};

	exists = () => this.native !== undefined;
	isLoaded = () => this.native?.getStatus() === "OK";
	panoId = () => this.native?.getPano() || null;
	position = () => this.native?.getPosition()?.toJSON() ?? null;
	/** The camera offset held relative to each pano, or null while unlocked. */
	lockedView = () => this.lock;
	readonly zoomScale = zoomScale;

	private resolve = (loc: Location): Promise<string | null> => {
		const key = JSON.stringify([destination(loc), loc.lat, loc.lng]);
		const cached = resolutions.get(key);
		if (cached) return cached;
		const pending = StreetView.resolve(loc).then(
			(pano) => {
				if (!pano) resolutions.delete(key);
				return pano?.id ?? null;
			},
			(error: unknown) => {
				resolutions.delete(key);
				if (isPinned(loc)) return loc.panoId;
				throw error;
			},
		);
		resolutions.set(key, pending);
		if (resolutions.size > RESOLUTION_CAP) resolutions.delete(resolutions.keys().next().value!);
		return pending;
	};

	private get viewer(): google.maps.StreetViewPanorama {
		if (!this.native) throw new Error("Street View is not ready");
		return this.native;
	}

	private root = () =>
		Object.values(this.native ?? {}).find((v) => v instanceof HTMLElement) as
			| HTMLElement
			| undefined;

	private look = (frame: PanoFrame) => {
		if (!this.exists()) return false;
		this.viewer.setPov({ heading: frame.heading, pitch: frame.pitch });
		if (frame.zoom !== undefined) this.viewer.setZoom(frame.zoom);
		return true;
	};

	private move = (to: PanoDestination, frame?: PanoFrame) => {
		if (typeof to === "string") this.viewer.setPano(to);
		else this.viewer.setPosition(to);
		if (frame) this.look(frame);
	};

	private isAt = (to: PanoDestination): boolean => {
		if (!this.isLoaded()) return false;
		if (typeof to === "string") return this.panoId() === to;
		const at = this.position();
		return at?.lat === to.lat && at?.lng === to.lng;
	};

	private build() {
		this.native = new google.maps.StreetViewPanorama(this.container, {
			disableDefaultUI: true,
			...this.options,
			motionTracking: false,
			visible: false,
		});
		patchOpenSV(this.viewer);
		const root = this.root();
		if (root) root.style.backgroundColor = "#000";
		for (const event of Object.keys(this.subscribers) as PanoEvent[]) {
			if (event !== "loaded")
				this.listeners.push(this.viewer.addListener(event, () => this.emit(event)));
		}
		this.listeners.push(this.viewer.addListener("pano_changed", () => void this.applyLock()));
	}

	private emit = (event: PanoEvent) => {
		for (const fn of [...this.subscribers[event]]) fn();
		if (event === "status_changed" && this.isLoaded()) this.emit("loaded");
	};

	private clearViewer = () => {
		this.activeTurn?.stop();
		this.native?.setVisible(false);
		for (const listener of this.listeners.splice(0)) listener.remove();
		releaseWebglContexts(this.container);
		this.container.replaceChildren();
		this.native = undefined;
	};

	/** Listen across viewer rebuilds; loaded also fires when showing a pano already on screen. */
	on = (event: PanoEvent, fn: () => void): (() => void) => {
		this.subscribers[event].add(fn);
		return () => {
			this.subscribers[event].delete(fn);
		};
	};

	private conceal = () => {
		this.container.style.transition = "none";
		this.container.style.opacity = "0";
	};

	private reveal = () => {
		if (this.container.style.opacity !== "0") return;
		this.container.style.transition = `opacity ${REVEAL_MS}ms ease`;
		this.container.style.opacity = "1";
	};

	private revealWhenReady = (move: AbortSignal, to: PanoDestination) => {
		const off = this.on("status_changed", () => {
			const outgoing =
				this.viewer.getStatus() === "OK" && typeof to === "string" && this.viewer.getPano() !== to;
			if (!move.aborted && outgoing) return;
			off();
			if (!move.aborted) this.reveal();
		});
		move.addEventListener("abort", off, { once: true });
	};

	/** The viewer snapshots its container once per trigger, so a mid-layout read needs the next frame's retrigger. */
	private resize = () => {
		if (!this.exists()) return;
		google.maps.event.trigger(this.viewer, "resize");
		cancelAnimationFrame(this.resizeFrame);
		this.resizeFrame = requestAnimationFrame(() => {
			if (this.exists()) google.maps.event.trigger(this.viewer, "resize");
		});
	};

	/** Move immediately, overtaking pending shows and reserved camera moves. */
	jump = (to: PanoDestination, frame?: PanoFrame): boolean => {
		if (!this.exists()) return false;
		this.moves.cancel();
		this.move(to, frame);
		this.reveal();
		return true;
	};

	/** Resolve and show a location, returning its resolved pano id or null for coordinates; overtaken shows are cancelled. */
	show = async (
		loc: Location,
		{ concealUntilReady = false }: { concealUntilReady?: boolean } = {},
	): Promise<Ok<string | null> | Cancelled> => {
		const shown = await this.moves.replace(async (move) => {
			if (concealUntilReady) this.conceal();
			const [panoId] = await Promise.all([this.resolve(loc), this.ready()]);
			if (move.aborted) return null;
			const to = panoId ?? { lat: loc.lat, lng: loc.lng };
			const already = this.isAt(to);
			if (concealUntilReady && !already) this.revealWhenReady(move, to);
			else this.reveal();
			this.move(to, { ...loc, zoom: zoomScale.display(loc.zoom) });
			this.viewer.setVisible(true);
			this.viewer.focus();
			if (already) this.emit("loaded");
			this.resize();
			return panoId;
		});
		if (shown.status === "error") {
			this.reveal();
			throw shown.error;
		}
		return shown;
	};

	/** Warm a location while no newer show or movement has intervened. */
	preload = async (loc: Location): Promise<void> => {
		const stage = this.moves.bind((panoId: string | null) => {
			if (this.container.style.opacity === "0" || !panoId) return;
			this.move(panoId, { ...loc, zoom: zoomScale.display(loc.zoom) });
		});
		const [panoId] = await Promise.all([this.resolve(loc).catch(() => null), this.ready()]);
		stage(panoId);
	};

	/** Rebuild the viewer in place, preserving its pano and camera. */
	reload = (fallback: google.maps.LatLngLiteral) => {
		if (!this.exists()) return;
		const to = this.panoId() || fallback;
		const frame = { ...this.pov(), zoom: this.zoom() };
		this.clearViewer();
		this.build();
		this.jump(to, frame);
		this.viewer.setVisible(true);
		this.resize();
	};

	links = () => (this.native?.getLinks() ?? []).filter((link) => link != null);

	/** Walk the linked pano closest to the camera heading or its reverse. */
	step = (direction: "forward" | "backward"): boolean => {
		const available = this.links();
		if (available.length === 0) return false;
		const heading = this.viewer.getPov().heading;
		const target = heading + { forward: 0, backward: 180 }[direction];
		const distance = (link: google.maps.StreetViewLink) =>
			Math.abs(normalizeHeading((link.heading ?? 0) - target));
		const best = available.reduce((a, b) => {
			if (distance(b) < distance(a)) return b;
			return a;
		});
		if (best.pano) this.jump(best.pano);
		return true;
	};

	/** Find the nearest official pano ahead of the camera, turned by the given offset. */
	jumpAhead = (headingOffset: number): Promise<boolean> => {
		return this.jumpsAhead(async () => {
			const from = this.native?.getPosition();
			if (!from || !google.maps.geometry) return false;
			const target = google.maps.geometry.spherical.computeOffset(
				from,
				StreetView.jumpRadius,
				this.viewer.getPov().heading + headingOffset,
			);
			const go = this.moves.bind(this.jump, () => false);
			const found = await StreetView.lookup(target.lat(), target.lng(), 0, {
				onlyOfficial: true,
				radius: StreetView.jumpRadius,
			});
			if (!found?.panoId) return false;
			return go(destination(found));
		}).catch(() => false);
	};

	pov = (): CameraFrame => {
		const { heading = 0, pitch = 0 } = this.native?.getPov() ?? {};
		return { heading, pitch };
	};

	zoom = () => this.native?.getZoom() ?? ZOOM.min;

	/** Read the camera with zoom converted to the stored scale. */
	captureView = (): LocationPOV => ({ ...this.pov(), zoom: zoomScale.stored(this.zoom()) });

	/** Read the current position and stored camera, or null before a position loads. */
	capture = (): PanoCapture | null => {
		const at = this.position();
		if (!at) return null;
		return { ...this.captureView(), ...at, panoId: this.panoId() };
	};

	/** Freeze the live camera for offscreen rendering; throws before a pano is ready. */
	snapshot = (): PanoView => {
		const panoId = this.panoId();
		const { heading, pitch } = this.pov();
		const current = this.zoom();
		if (!panoId || ![heading, pitch, current].every(Number.isFinite)) {
			throw new Error("Street View is not ready");
		}
		return { panoId, heading, pitch, zoom: current };
	};

	canvas = () => sceneCanvas(this.container);

	/** Cover-crop the live imagery, returning null before real imagery renders. */
	captureImage = (width: number, height: number): HTMLCanvasElement | null => {
		const source = this.canvas();
		if (!source) return null;
		const out = drawScaled(source, width, height);
		if (out && hasImagery(out)) return out;
		return null;
	};

	/** Reserve a camera move that lands only while nothing newer has moved the pano. */
	reserveLook = () => this.moves.bind(this.look, () => false);

	private frameOf = async (panoId: string): Promise<CameraFrame | null> => {
		const cached = frames.get(panoId);
		if (cached) return cached;
		const [data] = await StreetView.metadata([panoId]).catch(() => [null]);
		if (!data) return null;
		frames.set(panoId, data.cameraFrame);
		return data.cameraFrame;
	};

	/** Apply the locked camera offset to the current pano. */
	applyLock = async () => {
		const panoId = this.panoId();
		if (!this.lock || !panoId) return;
		const look = this.reserveLook();
		const frame = await this.frameOf(panoId);
		if (!frame || !this.lock || this.panoId() !== panoId) return;
		look({
			heading: normalizeHeading(frame.heading + this.lock.heading),
			pitch: frame.pitch + this.lock.pitch,
			zoom: this.lock.zoom,
		});
	};

	toggleLock = async (): Promise<boolean> => {
		if (this.lock) {
			this.lock = null;
			emitEvent("viewport-lock:changed");
			return false;
		}
		const panoId = this.panoId();
		if (!panoId) return false;
		const { heading, pitch } = this.pov();
		const frame = await this.frameOf(panoId);
		if (!frame) return false;
		this.lock = {
			heading: normalizeHeading(heading - frame.heading),
			pitch: pitch - frame.pitch,
			zoom: this.zoom(),
		};
		emitEvent("viewport-lock:changed");
		return true;
	};

	nudge = (dHeading: number, dPitch: number) => {
		const current = this.pov();
		this.look({
			heading: wrapDeg(current.heading + dHeading, 0),
			pitch: clamp(current.pitch + dPitch, PITCH),
		});
	};

	turnTo = (target: CameraFrame) => {
		if (!this.exists()) return;
		this.activeTurn?.stop();
		const from = this.pov();
		const dh = normalizeHeading(from.heading - target.heading);
		const dp = from.pitch - target.pitch;
		const start = performance.now();
		let frame = 0;
		const turn = {
			target,
			stop: () => {
				cancelAnimationFrame(frame);
				if (this.activeTurn === turn) this.activeTurn = null;
			},
		};
		const tick = (now: number) => {
			const t = Math.min((now - start) / TURN_MS, 1);
			const eased = t * (2 - t);
			this.look({
				heading: target.heading + dh * (1 - eased),
				pitch: target.pitch + dp * (1 - eased),
			});
			if (t < 1) frame = requestAnimationFrame(tick);
			else if (this.activeTurn === turn) this.activeTurn = null;
		};
		this.activeTurn = turn;
		frame = requestAnimationFrame(tick);
	};

	/** Face north, or look straight down zoomed out when already facing north. */
	pointNorth = () => {
		const { heading, pitch } = this.activeTurn?.target ?? this.pov();
		if (Math.abs(normalizeHeading(heading)) < 2) {
			this.native?.setZoom(ZOOM.min);
			this.turnTo({ heading: 0, pitch: PITCH.min });
		} else {
			this.turnTo({ heading: 0, pitch });
		}
	};

	/** Face the linked road nearest the camera heading. */
	faceRoad = () => {
		const headings = this.links()
			.map((l) => l.heading)
			.filter((h): h is number => h != null);
		const nearest = nearestHeading(headings, this.pov().heading);
		if (nearest != null) this.turnTo({ heading: nearest, pitch: 0 });
	};

	turnAround = () => {
		const { heading, pitch } = this.pov();
		this.turnTo({ heading: reverseHeading(heading), pitch });
	};

	/** Face the next linked road clockwise from the camera. */
	turnToNextLink = () => {
		const available = this.links();
		if (this.activeTurn || available.length === 0) return;
		const heading = this.pov().heading;
		const next = available.reduce((best, cur) => {
			const bestDelta = wrapDeg((best.heading ?? 0) - heading, 0);
			const curDelta = wrapDeg((cur.heading ?? 0) - heading, 0);
			if (bestDelta <= 0.01) return cur;
			if (curDelta <= 0.01) return best;
			if (curDelta < bestDelta) return cur;
			return best;
		});
		this.turnTo({ heading: next.heading ?? 0, pitch: 0 });
	};

	zoomIn = () => this.native?.setZoom(zoomScale.in(this.zoom()));

	zoomOut = () => this.native?.setZoom(zoomScale.out(this.zoom()));

	resetZoom = () => this.native?.setZoom(ZOOM.min);

	configure = (options: google.maps.StreetViewPanoramaOptions) => {
		Object.assign(this.options, options);
		this.native?.setOptions(options);
	};

	hide = () => this.native?.setVisible(false);

	private attachToTopMount = () => {
		const top = this.mounts.at(-1);
		this.containerObserver?.disconnect();
		if (!top) {
			this.container.remove();
			return;
		}
		top.appendChild(this.container);
		this.containerObserver ??= new ResizeObserver(this.resize);
		this.containerObserver.observe(top);
		this.resize();
	};

	/** Borrow the viewer container until released; the newest mount wins. */
	mount = (target: HTMLElement): (() => void) => {
		this.mounts.push(target);
		this.attachToTopMount();
		return () => {
			const index = this.mounts.lastIndexOf(target);
			if (index !== -1) this.mounts.splice(index, 1);
			this.attachToTopMount();
		};
	};

	showCrosshair = (): (() => void) => {
		const overlay = document.createElement("canvas");
		Object.assign(overlay.style, {
			position: "absolute",
			top: "0",
			left: "0",
			pointerEvents: "none",
		});
		const draw = () => {
			const region = this.container.querySelector(CROSSHAIR_REGION);
			const ctx = overlay.getContext("2d");
			if (!region || !ctx) return;
			const { width, height } = region.getBoundingClientRect();
			overlay.width = width;
			overlay.height = height;
			const cx = Math.floor(width / 2);
			const cy = Math.floor(height / 2);
			const aspect = width / height;

			ctx.strokeStyle = "#000";
			ctx.lineWidth = 1;
			ctx.setLineDash([5, 5]);
			ctx.beginPath();
			ctx.moveTo(0, 0);
			ctx.lineTo(width, height);
			ctx.moveTo(width, 0);
			ctx.lineTo(0, height);
			ctx.stroke();

			ctx.strokeStyle = "#f33";
			ctx.lineWidth = 3;
			ctx.setLineDash([]);
			ctx.beginPath();
			ctx.moveTo(cx - 5 * aspect, cy - 5);
			ctx.lineTo(cx + 5 * aspect, cy + 5);
			ctx.moveTo(cx + 5 * aspect, cy - 5);
			ctx.lineTo(cx - 5 * aspect, cy + 5);
			ctx.stroke();
		};
		const observer = new ResizeObserver(draw);
		const attach = () => {
			const region = this.container.querySelector(CROSSHAIR_REGION);
			if (region && !this.container.contains(overlay))
				region.insertAdjacentElement("afterend", overlay);
			const scene = this.container.querySelector(".gm-style");
			if (scene) observer.observe(scene);
			draw();
		};
		const off = this.on("status_changed", attach);
		attach();
		return () => {
			off();
			observer.disconnect();
			overlay.remove();
		};
	};

	toast = (message: string, durationMs: number) => {
		showToast(message, durationMs, this.root() ?? this.container);
	};

	/** Release the viewer and every listener, making this instance unusable. */
	dispose = () => {
		cancelAnimationFrame(this.resizeFrame);
		this.moves.cancel();
		this.initialization.cancel();
		this.clearViewer();
		this.mounts.length = 0;
		this.containerObserver?.disconnect();
		this.container.remove();
		for (const listeners of Object.values(this.subscribers)) listeners.clear();
	};
}

/** Create an independent pano viewer. */
export function createPano(): PanoViewer {
	return new Viewer();
}

/** The app's default pano viewer. @api @unstable */
export const Pano = createPano();

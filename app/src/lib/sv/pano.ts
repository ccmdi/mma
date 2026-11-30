import { LocationFlag } from "@/bindings.consts";
import type * as bindings from "@/bindings.gen";
import type { CameraFrame, Location } from "@/bindings.gen";
import {
	createLocation,
	isPinned,
	type LocationPOV,
	type PanoCapture,
	type PanoView,
} from "@/types";
import { clamp, range, Update, type Cancelled, type Ok } from "@/types/util";
import { getSettings, panoDisplayOptions } from "@/store/settings";
import { google, loadOpenSV } from "@/lib/sv/opensv";
import { patchOpenSV, setPanoHovered } from "@/lib/sv/opensvPatch";
import { drawScaled, frameFingerprint } from "@/lib/util/image";
import { angularDelta, normalizeHeading, wrapDeg } from "@/lib/geo/geo";
import { bestBy } from "@/lib/util/util";
import { delay, serial } from "@/lib/util/concurrent";
import { latest } from "@/lib/util/latest";
import { toast as showToast } from "@/lib/util/toast";
import { releaseWebglContexts } from "@/lib/render/webglContexts";
import { emit as emitEvent } from "@/lib/events";
import { StreetView } from "@/lib/sv/streetView";

export type Pano = bindings.Pano;
export type PanoDestination = string | google.maps.LatLngLiteral;
export type PanoViewer = Readonly<Pick<Viewer, keyof Viewer>>;
export type PanoEvent =
	| "pov_changed"
	| "zoom_changed"
	| "links_changed"
	| "status_changed"
	| "pano_changed"
	| "loaded"
	| "trail_changed";

const REVEAL_MS = 280;
const TURN_MS = 160;
const RESOLUTION_CAP = 64;
const KEYS_KEPT_FROM_MAP = new Set(
	"arrowleft arrowright arrowup arrowdown w a s d + - =".split(" "),
);
const CROSSHAIR_REGION = '.gm-style > div[role="region"]';

const resolutions = new Map<string, Promise<string | null>>();

const frames = new Map<string, CameraFrame>();
const PITCH = range([-89, 89]);

/** An independent viewer with its own camera, requests, listeners and mounts. */
class Viewer {
	private readonly container = document.createElement("div");
	private readonly options = panoDisplayOptions(getSettings());
	private native: google.maps.StreetViewPanorama | undefined;
	private readonly moves = latest<string | null>();
	private activeTurn: { target: LocationPOV; stop: () => void } | null = null;
	private readonly jumpsAhead = serial();
	private readonly subscribers: Record<PanoEvent, Set<() => void>> = {
		pov_changed: new Set(),
		zoom_changed: new Set(),
		links_changed: new Set(),
		status_changed: new Set(),
		pano_changed: new Set(),
		loaded: new Set(),
		trail_changed: new Set(),
	};
	private listeners: google.maps.MapsEventListener[] = [];
	private readonly mounts: HTMLElement[] = [];
	private containerObserver: ResizeObserver | null = null;
	private resizeFrame = 0;
	private lock: Readonly<LocationPOV> | null = null;
	private visits: readonly Readonly<Pick<Pano, "id" | "lat" | "lng">>[] = [];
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

	/** Create an independent panorama viewer. */
	create = (): PanoViewer => new Viewer();

	/** Wait for initialization and, when given an id, for that panorama to load. */
	ready = async (panoId?: string): Promise<PanoViewer> => {
		const result = await this.loading;
		if (result.status === "error") throw result.error;
		if (result.status === "cancelled" || !this.exists)
			throw new Error("Street View has been disposed");
		if (panoId && !(this.isLoaded && this.panoId === panoId)) {
			await new Promise<void>((resolve, reject) => {
				const off = this.on("loaded", () => {
					if (this.panoId !== panoId) return;
					clearTimeout(timer);
					off();
					resolve();
				});
				const timer = setTimeout(() => {
					off();
					reject(new Error("Timed out waiting for the panorama to load"));
				}, 15_000);
			});
		}
		return this;
	};

	/** Whether the viewer is initialized and has not been disposed. */
	get exists() {
		return this.native !== undefined;
	}
	/** Whether the current panorama has loaded successfully. */
	get isLoaded() {
		return this.native?.getStatus() === "OK";
	}
	/** The current panorama id, or null before one loads. */
	get panoId() {
		return this.native?.getPano() || null;
	}
	/** The current coordinates, or null before a position loads. */
	get position(): Readonly<google.maps.LatLngLiteral> | null {
		return this.native?.getPosition()?.toJSON() ?? null;
	}
	/** The roads connected to the current panorama. */
	get links(): readonly Readonly<google.maps.StreetViewLink>[] {
		return (this.native?.getLinks() ?? [])
			.filter((link) => link != null)
			.map((link) => ({ ...link }));
	}

	/** The loaded panoramas visited in order, including the current panorama. */
	get trail() {
		return this.visits;
	}

	/** The camera's live zoom, viewport limits and stored representation. */
	readonly zoom = ((pano: Viewer) =>
		({
			/** The zoom reported by the viewer. */
			get value(): number {
				return pano.native?.getZoom() ?? this.min;
			},
			/** The widest zoom supported by the viewport, or negative infinity before it has a size. */
			get min(): number {
				const { clientWidth: width, clientHeight: height } = pano.container;
				return width > 0 && height > 0 ? 1 - Math.log2(width / height) : -Infinity;
			},
			/** The closest zoom supported by the viewer. */
			get max(): number {
				return 4;
			},
			/** Whether the camera is at its widest zoom. */
			get isMin(): boolean {
				return this.value <= this.min + 1e-6;
			},
			/** Whether the camera is at its closest zoom. */
			get isMax(): boolean {
				return this.value >= this.max;
			},
			/** The stored zoom, with zero representing the widest view. */
			get stored(): number {
				return this.isMin ? 0 : this.value;
			},
			/** Convert a stored zoom to the current viewport's zoom. */
			from: (stored: number) => (stored === 0 ? pano.zoom.min : stored),
			/** Set a real zoom or transform the current zoom to the given value. */
			set: (update: Update<number>) => pano.native?.setZoom(Update.apply(pano.zoom.value, update)),
			/** Move one zoom level closer. */
			in: () => pano.zoom.set((value) => Math.min(pano.zoom.max, value + 1)),
			/** Move one zoom level wider. */
			out: () => pano.zoom.set((value) => Math.max(pano.zoom.min, value - 1)),
			/** Open the widest view supported by this viewport. */
			reset: () => pano.zoom.set(pano.zoom.min),
		}) as const)(this);

	/** Camera values, composable directions and instant or animated movement. */
	readonly camera = ((pano: Viewer) =>
		({
			/** The current heading, pitch and real zoom. */
			get value(): Readonly<LocationPOV> {
				const { heading = 0, pitch = 0 } = pano.native?.getPov() ?? {};
				return { heading, pitch, zoom: pano.zoom.value };
			},
			/** The current heading and pitch without zoom. */
			get orientation(): Readonly<CameraFrame> {
				const { heading, pitch } = this.value;
				return { heading, pitch };
			},
			/** The current camera with its widest zoom stored as zero. */
			get stored(): Readonly<LocationPOV> {
				return { ...this.value, zoom: pano.zoom.stored };
			},
			/** Apply a partial camera or a transformation immediately. */
			look: (update: Update<LocationPOV>): boolean => {
				if (!pano.exists) return false;
				const current = pano.camera.value;
				const target = Update.apply(current, update);
				return pano.write({
					...target,
					heading: wrapDeg(target.heading, 0),
					pitch: clamp(target.pitch, PITCH),
					zoom: target.zoom === current.zoom ? undefined : target.zoom,
				});
			},
			/** Animate toward a partial camera or a transformation of the current camera. */
			turn: (update: Update<LocationPOV>): boolean => {
				if (!pano.exists) return false;
				const current = pano.camera.value;
				const target = Update.apply(current, update);
				if (target === current) return false;
				pano.animate(target);
				return true;
			},
			/** Reserve an instant camera change until newer navigation supersedes it. */
			reserve: () => pano.moves.bind(pano.write, () => false),
			/** Face north, or look down at the widest zoom when already facing north. */
			north: (current: Readonly<LocationPOV>): Partial<LocationPOV> => {
				const { heading, pitch } = pano.activeTurn?.target ?? current;
				return Math.abs(normalizeHeading(heading)) < 2
					? { heading: 0, pitch: PITCH.min, zoom: pano.zoom.min }
					: { heading: 0, pitch };
			},
			/** Face the connected road nearest the current heading. */
			road: (current: Readonly<LocationPOV>): Partial<LocationPOV> => {
				const { heading } = current;
				const link = bestBy(
					pano.links.filter((link) => link.heading != null),
					(a, b) => angularDelta(a.heading!, heading) < angularDelta(b.heading!, heading),
				);
				return link ? { heading: link.heading!, pitch: 0 } : current;
			},
			/** Face the opposite direction. */
			reverse: ({ heading }: Readonly<LocationPOV>) => ({
				heading: normalizeHeading(heading + 180),
			}),
			/** Face the next connected road clockwise while the camera is still. */
			next: (current: Readonly<LocationPOV>): Partial<LocationPOV> => {
				if (pano.activeTurn) return current;
				const { heading } = current;
				const next = bestBy(pano.links, (a, b) => {
					const da = wrapDeg((a.heading ?? 0) - heading, 0);
					const db = wrapDeg((b.heading ?? 0) - heading, 0);
					return db <= 0.01 || (da > 0.01 && da < db);
				});
				return next ? { heading: next.heading ?? 0, pitch: 0 } : current;
			},
			/** The camera offset held relative to each panorama. */
			lock: {
				/** The held camera offset, or null while unlocked. */
				get value() {
					return pano.lock;
				},
				/** Hold the current camera relative to each panorama, or release it. */
				toggle: async (): Promise<boolean> => {
					if (pano.lock) {
						pano.lock = null;
					} else {
						const id = pano.panoId;
						if (!id) return false;
						const current = pano.camera.value;
						const frame = await pano.frameOf(id);
						if (!frame) return false;
						pano.lock = {
							heading: normalizeHeading(current.heading - frame.heading),
							pitch: current.pitch - frame.pitch,
							zoom: pano.zoom.value,
						};
					}
					emitEvent("viewport-lock:changed");
					return pano.lock !== null;
				},
				/** Apply the held offset to the current panorama. */
				apply: async () => {
					const id = pano.panoId;
					if (!pano.lock || !id) return;
					const look = pano.camera.reserve();
					const frame = await pano.frameOf(id);
					if (frame && pano.lock && pano.panoId === id)
						look({
							heading: normalizeHeading(frame.heading + pano.lock.heading),
							pitch: frame.pitch + pano.lock.pitch,
							zoom: pano.lock.zoom,
						});
				},
			},
		}) as const)(this);

	private resolve = (view: PanoCapture & Partial<Location>): Promise<string | null> => {
		const loc = createLocation({
			...view,
			flags: view.flags ?? (view.panoId ? LocationFlag.LoadAsPanoId : LocationFlag.None),
		});
		const key = JSON.stringify([isPinned(loc) ? loc.panoId : null, loc.lat, loc.lng]);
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

	private write = (frame: Partial<LocationPOV>) => {
		if (!this.exists) return false;
		if (frame.heading !== undefined || frame.pitch !== undefined) {
			const { heading, pitch } = { ...this.camera.orientation, ...frame };
			this.viewer.setPov({ heading, pitch });
		}
		if (frame.zoom !== undefined) this.viewer.setZoom(frame.zoom);
		return true;
	};

	private move = (to: PanoDestination, frame?: Partial<LocationPOV>) => {
		if (typeof to === "string") this.viewer.setPano(to);
		else this.viewer.setPosition(to);
		if (frame) this.write(frame);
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
			if (event !== "loaded" && event !== "trail_changed")
				this.listeners.push(this.viewer.addListener(event, () => this.emit(event)));
		}
		this.listeners.push(
			this.viewer.addListener("pano_changed", () => void this.camera.lock.apply()),
		);
	}

	private emit = (event: PanoEvent) => {
		if (event === "loaded") {
			const id = this.panoId;
			const position = this.position;
			const last = this.visits.at(-1);
			if (
				id &&
				position &&
				(last?.id !== id || last.lat !== position.lat || last.lng !== position.lng)
			) {
				const before = last?.id === id ? this.visits.slice(0, -1) : this.visits;
				this.visits = [...before, { id, ...position }];
				this.emit("trail_changed");
			}
		}
		for (const fn of [...this.subscribers[event]]) fn();
		if (event === "status_changed" && this.isLoaded) this.emit("loaded");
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
		if (!this.exists) return;
		google.maps.event.trigger(this.viewer, "resize");
		cancelAnimationFrame(this.resizeFrame);
		this.resizeFrame = requestAnimationFrame(() => {
			if (this.exists) google.maps.event.trigger(this.viewer, "resize");
		});
	};

	/** Move immediately using live zoom, overtaking pending shows and reserved camera moves. */
	jump = (to: PanoDestination | PanoCapture, frame?: Partial<LocationPOV>): boolean => {
		if (typeof to !== "string" && "panoId" in to) {
			frame ??= to;
			to = to.panoId || { lat: to.lat, lng: to.lng };
		}
		if (!this.exists) return false;
		this.moves.cancel();
		this.move(to, frame);
		this.reveal();
		return true;
	};

	/** Resolve and show a location, returning its resolved pano id or null for coordinates; overtaken shows are cancelled. */
	show = async (
		loc: PanoCapture & Partial<Location>,
		{ concealUntilReady = false }: { concealUntilReady?: boolean } = {},
	): Promise<Ok<string | null> | Cancelled> => {
		const shown = await this.moves.replace(async (move) => {
			if (concealUntilReady)
				Object.assign(this.container.style, { transition: "none", opacity: "0" });
			const [panoId] = await Promise.all([this.resolve(loc), this.ready()]);
			if (move.aborted) return null;
			const to = panoId ?? { lat: loc.lat, lng: loc.lng };
			const already =
				this.isLoaded &&
				(typeof to === "string"
					? this.panoId === to
					: this.position?.lat === to.lat && this.position?.lng === to.lng);
			if (concealUntilReady && !already) this.revealWhenReady(move, to);
			else this.reveal();
			this.move(to, { ...loc, zoom: this.zoom.from(loc.zoom) });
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
	preload = async (loc: PanoCapture & Partial<Location>): Promise<void> => {
		const stage = this.moves.bind((panoId: string | null) => {
			if (this.container.style.opacity === "0" || !panoId) return;
			this.move(panoId, { ...loc, zoom: this.zoom.from(loc.zoom) });
		});
		const [panoId] = await Promise.all([this.resolve(loc).catch(() => null), this.ready()]);
		stage(panoId);
	};

	/** Rebuild the viewer in place, preserving its pano and camera. */
	reload = (fallback: google.maps.LatLngLiteral) => {
		if (!this.exists) return;
		const to = this.panoId || fallback;
		const frame = this.camera.value;
		this.clearViewer();
		this.build();
		this.jump(to, frame);
		this.viewer.setVisible(true);
		this.resize();
	};

	/** Walk the linked pano closest to the camera heading or its reverse. */
	step = (direction: "forward" | "backward"): boolean => {
		const target = this.camera.value.heading + { forward: 0, backward: 180 }[direction];
		const best = bestBy(
			this.links,
			(a, b) => angularDelta(a.heading ?? 0, target) < angularDelta(b.heading ?? 0, target),
		);
		if (!best) return false;
		if (best.pano) this.jump(best.pano);
		return true;
	};

	/** Forget the panoramas visited before the next navigation. */
	clearTrail = () => {
		if (this.visits.length === 0) return;
		this.visits = [];
		this.emit("trail_changed");
	};

	/** Remove the current visit and return to the previous panorama with the camera unchanged. */
	back = (): boolean => {
		const previous = this.visits.at(-2);
		if (!previous || !this.exists) return false;
		this.visits = this.visits.slice(0, -1);
		this.emit("trail_changed");
		return this.jump(previous.id, this.camera.orientation);
	};

	/** Remember this panorama and camera fields as a return operation for the current mount. */
	remember = (frame: Partial<LocationPOV> = this.camera.value): (() => boolean) | null => {
		const id = this.panoId;
		const saved = { ...frame } as const;
		const mount = this.mounts.at(-1);
		return id ? () => this.mounts.at(-1) === mount && this.jump(id, saved) : null;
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
			return go(isPinned(found) ? found.panoId : { lat: found.lat, lng: found.lng });
		}).catch(() => false);
	};

	/** Read the current position and stored camera, or null before a position loads. */
	capture = (): PanoCapture | null => {
		const at = this.position;
		if (!at) return null;
		return { ...this.camera.stored, ...at, panoId: this.panoId };
	};

	/** Copy the live camera for offscreen rendering; throws before a pano is ready. */
	snapshot = (): Readonly<PanoView> => {
		const panoId = this.panoId;
		const camera = this.camera.value;
		if (!panoId || !Object.values(camera).every(Number.isFinite)) {
			throw new Error("Street View is not ready");
		}
		return { panoId, ...camera };
	};

	/** Live imagery and exact-size rendering through independent panorama viewers. */
	readonly image = ((pano: Viewer) =>
		({
			/** The rendered panorama canvas, or null before imagery renders. */
			get canvas(): HTMLCanvasElement | null {
				const canvas = pano.container.querySelector<HTMLCanvasElement>(
					"canvas.widget-scene-canvas",
				);
				return canvas && canvas.width > 0 && canvas.height > 0 ? canvas : null;
			},
			/** Cover-crop the live imagery, returning null before real imagery renders. */
			capture: (width: number, height: number): HTMLCanvasElement | null => {
				const source = pano.image.canvas;
				if (!source) return null;
				const out = drawScaled(source, width, height);
				const pixels = out?.getContext("2d")?.getImageData(0, 0, width, height).data;
				return pixels && frameFingerprint(pixels) !== null ? out : null;
			},
			/** Wait for real imagery to stop sharpening, returning the latest frame after three seconds. */
			settled: async (): Promise<HTMLCanvasElement> => {
				const sample = document.createElement("canvas");
				sample.width = 64;
				sample.height = 36;
				const ctx = sample.getContext("2d", { willReadFrequently: true });
				if (!ctx) throw new Error("Could not inspect the OpenSV canvas");
				const deadline = Date.now() + 3_000;
				let latest: HTMLCanvasElement | null = null;
				let previous: number | null = null;
				let unchangedSince = 0;
				while (Date.now() < deadline) {
					await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
					const canvas = pano.image.canvas;
					if (canvas) {
						ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
						const fingerprint = frameFingerprint(
							ctx.getImageData(0, 0, sample.width, sample.height).data,
						);
						if (fingerprint !== null) {
							latest = canvas;
							const now = Date.now();
							if (fingerprint !== previous) {
								previous = fingerprint;
								unchangedSince = now;
							} else if (now - unchangedSince >= 400) return canvas;
						}
					}
					await delay(100);
				}
				if (latest) return latest;
				throw new Error("OpenSV did not render offscreen imagery");
			},
			/** Render a live camera snapshot at exact dimensions without labels or controls in an independent viewer. */
			render: async (view: PanoView, width: number, height: number): Promise<HTMLCanvasElement> => {
				const dpr =
					Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
						? window.devicePixelRatio
						: 1;
				const container = document.createElement("div");
				container.setAttribute("aria-hidden", "true");
				Object.assign(container.style, {
					position: "fixed",
					top: "0",
					left: "0",
					width: "1px",
					height: "1px",
					pointerEvents: "none",
					overflow: "hidden",
					zIndex: "-1",
				});
				const host = document.createElement("div");
				// Overscan keeps fractional device-pixel rounding above the requested resolution.
				Object.assign(host.style, {
					position: "absolute",
					top: "0",
					left: "0",
					width: `${(width * 1.01) / dpr}px`,
					height: `${(height * 1.01) / dpr}px`,
				});
				container.appendChild(host);
				document.body.appendChild(container);
				const viewer = pano.create();
				try {
					viewer.configure({
						linksControl: false,
						clickToGo: false,
						showRoadLabels: false,
						scrollwheel: false,
					});
					viewer.mount(host);
					await viewer.ready();
					viewer.jump(view.panoId, view);
					viewer.configure({ visible: true });
					await viewer.ready(view.panoId);
					const source = await viewer.image.settled();
					if (source.width < width || source.height < height)
						throw new Error(`WebGL drawing buffer is only ${source.width}x${source.height}`);
					const out = drawScaled(source, width, height);
					if (!out) throw new Error("Could not create output canvas");
					return out;
				} finally {
					viewer.dispose();
					container.remove();
				}
			},
		}) as const)(this);

	private frameOf = async (panoId: string): Promise<CameraFrame | null> => {
		const cached = frames.get(panoId);
		if (cached) return cached;
		const [data] = await StreetView.metadata([panoId]).catch(() => [null]);
		if (!data) return null;
		frames.set(panoId, data.cameraFrame);
		return data.cameraFrame;
	};

	private animate = (target: LocationPOV) => {
		if (!this.exists) return;
		this.activeTurn?.stop();
		const from = this.camera.value;
		const dh = normalizeHeading(from.heading - target.heading);
		const dp = from.pitch - target.pitch;
		if (target.zoom !== from.zoom) this.viewer.setZoom(target.zoom);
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
			this.write({
				heading: target.heading + dh * (1 - eased),
				pitch: target.pitch + dp * (1 - eased),
			});
			if (t < 1) frame = requestAnimationFrame(tick);
			else if (this.activeTurn === turn) this.activeTurn = null;
		};
		this.activeTurn = turn;
		frame = requestAnimationFrame(tick);
	};

	/** Change the viewer controls and display options. */
	configure = (options: google.maps.StreetViewPanoramaOptions) => {
		Object.assign(this.options, options);
		this.native?.setOptions(options);
	};

	/** Hide the viewer while retaining its panorama and camera. */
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

	/** Draw a center guide until the returned cleanup is called. */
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

			for (const [color, weight, dash, x1, y1, x2, y2] of [
				["#000", 1, [5, 5], 0, 0, width, height],
				["#f33", 3, [], cx - 5 * aspect, cy - 5, cx + 5 * aspect, cy + 5],
			] as const) {
				ctx.strokeStyle = color;
				ctx.lineWidth = weight;
				ctx.setLineDash([...dash]);
				ctx.beginPath();
				ctx.moveTo(x1, y1);
				ctx.lineTo(x2, y2);
				ctx.moveTo(x2, y1);
				ctx.lineTo(x1, y2);
				ctx.stroke();
			}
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

	/** Show a message over this viewer for the given duration in milliseconds. */
	toast = (message: string, durationMs: number) => {
		showToast(message, durationMs, this.root() ?? this.container);
	};

	/** Release the viewer and every listener, making this instance unusable. */
	dispose = () => {
		cancelAnimationFrame(this.resizeFrame);
		this.moves.cancel();
		this.initialization.cancel();
		this.clearViewer();
		this.clearTrail();
		this.mounts.length = 0;
		this.containerObserver?.disconnect();
		this.container.remove();
		for (const listeners of Object.values(this.subscribers)) listeners.clear();
	};
}

/** The app's default pano viewer. @api @unstable */
export const Pano: PanoViewer = new Viewer();

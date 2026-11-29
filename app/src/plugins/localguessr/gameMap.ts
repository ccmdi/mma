import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { IconLayer, PathLayer } from "@deck.gl/layers";
import { PathStyleExtension } from "@deck.gl/extensions";
import { MapHost, type DeckOverlayHandle } from "@/lib/map/mapHost";
import { CUSTOM_STYLES_KEY, type CustomStyle } from "@/lib/geo/mapStack";
import { getLocal, useLocalStorage } from "@/lib/hooks/useLocalStorage";
import { Account } from "@/lib/account";
import { useAsync } from "@/lib/hooks/useAsync";
import { pluginSetting } from "@/plugins/pluginStorage";
import { MAP_EMBED_PREFS, type MapEmbedPrefs } from "@/store/mapEmbedPrefs";
import { hexToRgb, resolveSvColorHex, rgbCss } from "@/lib/util/color";
import type { RGB } from "@/bindings.gen";
import type { LatLng } from "@/types";
import type { RoundResult } from "./game";

const DIMMED = 0.3;

/**
 * A map host and its deck overlay for one game surface. Recreated only when the basemap
 * engine changes, because each host burns a WebGL context; a basemap on the same engine
 * restyles in place. `prepare` runs alongside host creation and `onReady` runs before the
 * first ready render, so a surface can frame its camera without painting the default one.
 */
export function useGameMap(
	containerRef: RefObject<HTMLDivElement | null>,
	prefs: MapEmbedPrefs,
	{ prepare, onReady }: { prepare?: () => Promise<void>; onReady?: (host: MapHost) => void } = {},
) {
	const hostRef = useRef<MapHost | null>(null);
	const overlayRef = useRef<DeckOverlayHandle | null>(null);
	const [ready, setReady] = useState(false);
	const latest = useRef({ prefs, prepare, onReady });
	latest.current = { prefs, prepare, onReady };
	const kind = MapHost.kindForMapType(prefs.mapType);

	const built = useAsync(
		async () => {
			const container = containerRef.current;
			if (!container) return null;
			const div = document.createElement("div");
			div.style.cssText = "position:absolute;inset:0";
			container.appendChild(div);
			try {
				const [host] = await Promise.all([
					MapHost.create(kind, div, latest.current.prefs, {
						customStyles: getLocal<CustomStyle[]>(CUSTOM_STYLES_KEY, []),
						camera: { center: { lat: 20, lng: 0 }, zoom: 1.5 },
						scaleControl: false,
					}),
					latest.current.prepare?.(),
				]);
				return { host, div };
			} catch {
				div.remove();
				return null;
			}
		},
		[containerRef, kind],
		{
			discard: (superseded) => {
				superseded?.host.destroy();
				superseded?.div.remove();
			},
		},
	);
	const surface = built.ok();

	useLayoutEffect(() => {
		if (!surface) return;
		const { host, div } = surface;
		hostRef.current = host;
		overlayRef.current = host.createDeckOverlay();
		latest.current.onReady?.(host);
		setReady(true);
		return () => {
			overlayRef.current?.finalize();
			overlayRef.current = null;
			host.destroy();
			hostRef.current = null;
			div.remove();
			setReady(false);
		};
	}, [surface]);

	useEffect(() => {
		const host = hostRef.current;
		if (!host || !ready || MapHost.kindForMapType(prefs.mapType) !== host.kind) return;
		host.applyPrefs(latest.current.prefs, {
			customStyles: getLocal<CustomStyle[]>(CUSTOM_STYLES_KEY, []),
		});
	}, [prefs.mapType, ready]);

	return { hostRef, overlayRef, ready };
}

const ROPE_SETTLE_MS = 450;
const ROPE_MAX_STRETCH = 1;

/** The zoom a rope sized for `rope` is pulled to when the map sits at `live`: it stretches
 *  with the map up to a limit, and past it is dragged along. */
export function ropeTension(rope: number, live: number): number {
	return Math.min(live + ROPE_MAX_STRETCH, Math.max(live - ROPE_MAX_STRETCH, rope));
}

/** Overshoots slightly before resting, like a rope springing taut. */
export function ropeEase(t: number): number {
	const s = 1.4;
	return 1 + (s + 1) * (t - 1) ** 3 + s * (t - 1) ** 2;
}

/** The zoom the result line is sized for while `active`, else null. It holds through a
 *  zoom so the line stretches with the map, then springs to the resting zoom once the
 *  camera comes to rest. */
export function useRopeZoom(hostRef: RefObject<MapHost | null>, active: boolean): number | null {
	const [zoom, setZoom] = useState<number | null>(null);
	useEffect(() => {
		const host = hostRef.current;
		if (!host || !active) {
			setZoom(null);
			return;
		}
		let rope = host.getZoom();
		let frame = 0;
		const set = (value: number) => {
			rope = value;
			setZoom(value);
		};
		set(rope);
		const offZoom = host.on("zoom", () => {
			const pulled = ropeTension(rope, host.getZoom());
			if (pulled !== rope) set(pulled);
		});
		const offIdle = host.on("idle", () => {
			cancelAnimationFrame(frame);
			const from = rope;
			const to = host.getZoom();
			if (from === to) return;
			const start = performance.now();
			const step = (now: number) => {
				const t = Math.min(1, (now - start) / ROPE_SETTLE_MS);
				set(from + (to - from) * ropeEase(t));
				if (t < 1) frame = requestAnimationFrame(step);
			};
			frame = requestAnimationFrame(step);
		});
		return () => {
			offZoom();
			offIdle();
			cancelAnimationFrame(frame);
		};
	}, [hostRef, active]);
	return zoom;
}

/** A pin image, drawn centred on its point at `size` pixels. */
interface PinIcon {
	id: string;
	url: string;
	width: number;
	height: number;
	anchorX: number;
	anchorY: number;
	size: number;
}

/** Paints inside a pin's ring, around the origin, given the inner radius. */
type Face = (ctx: CanvasRenderingContext2D, radius: number) => void;

const GUESS_RADIUS = 17;
const ANSWER_RADIUS = 19;
const RING = 2.5;
const INK = "#141413";
const PAPER = "#ffffff";
const REPLAY_SCALE = 0.85;

/** A white-ringed disc with a soft shadow, so it lifts off any basemap, and the round
 *  number at its shoulder when `badge` is set. */
function pinIcon(id: string, radius: number, face: Face, badge?: number): PinIcon {
	const extent = Math.ceil(radius * 1.7);
	const size = extent * 2;
	const scale = Math.ceil((window.devicePixelRatio || 1) * 2);
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = size * scale;
	const ctx = canvas.getContext("2d")!;
	ctx.scale(scale, scale);
	ctx.translate(extent, extent);

	ctx.save();
	ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
	ctx.shadowBlur = 5;
	ctx.shadowOffsetY = 1.5;
	ctx.beginPath();
	ctx.arc(0, 0, radius, 0, 2 * Math.PI);
	ctx.fillStyle = PAPER;
	ctx.fill();
	ctx.restore();

	ctx.save();
	ctx.beginPath();
	ctx.arc(0, 0, radius - RING, 0, 2 * Math.PI);
	ctx.clip();
	face(ctx, radius - RING);
	ctx.restore();

	if (badge !== undefined) {
		const text = String(badge);
		const height = Math.round(radius * 0.95);
		ctx.font = `700 ${Math.round(height * 0.7)}px "Open Sans", sans-serif`;
		const width = Math.max(height, ctx.measureText(text).width + height * 0.6);
		const x = radius * 0.74;
		const y = -radius * 0.74;
		ctx.save();
		ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
		ctx.shadowBlur = 3;
		ctx.shadowOffsetY = 1;
		ctx.beginPath();
		ctx.roundRect(x - width / 2, y - height / 2, width, height, height / 2);
		ctx.fillStyle = "#f4f3ef";
		ctx.fill();
		ctx.restore();
		ctx.fillStyle = INK;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(text, x, y + height * 0.04);
	}

	const center = canvas.width / 2;
	return {
		id,
		url: canvas.toDataURL(),
		width: canvas.width,
		height: canvas.height,
		anchorX: center,
		anchorY: center,
		size,
	};
}

/** A flag on a black ground, its cloth in `accent`. Drawn on a 17.75-unit inner radius. */
const answerFace =
	(accent: string): Face =>
	(ctx, radius) => {
		const k = radius / 17.75;
		ctx.fillStyle = INK;
		ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
		ctx.scale(k, k);
		ctx.translate(-1.5, 1);
		const cloth = new Path2D(
			"M-5.5 -10 C-1.5 -12.5 2.5 -7.5 9 -9.5 L9 0 C2.5 2 -1.5 -3 -5.5 -0.5 Z",
		);
		const sheen = ctx.createLinearGradient(-5.5, 0, 9, 0);
		sheen.addColorStop(0, rgbCss(hexToRgb(accent).map((v) => v + (255 - v) * 0.22) as RGB));
		sheen.addColorStop(1, accent);
		ctx.fillStyle = sheen;
		ctx.fill(cloth);
		ctx.beginPath();
		ctx.moveTo(-5.5, 10);
		ctx.lineTo(-5.5, -10);
		ctx.strokeStyle = PAPER;
		ctx.lineWidth = 2.2;
		ctx.lineCap = "round";
		ctx.stroke();
	};

/** The stand-in for a player with no avatar: a figure on a warm grey ground. */
const figureFace: Face = (ctx, radius) => {
	ctx.fillStyle = "#a29e92";
	ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
	ctx.fillStyle = "#f4f3ef";
	ctx.beginPath();
	ctx.arc(0, -radius * 0.2, radius * 0.36, 0, 2 * Math.PI);
	ctx.fill();
	ctx.beginPath();
	ctx.ellipse(0, radius * 0.86, radius * 0.68, radius * 0.56, 0, 0, 2 * Math.PI);
	ctx.fill();
};

const imageFace =
	(image: HTMLImageElement): Face =>
	(ctx, radius) =>
		ctx.drawImage(image, -radius, -radius, radius * 2, radius * 2);

function lazy<T>(make: () => T): () => T {
	let value: T | undefined;
	return () => (value ??= make());
}

const FIGURE_PIN = lazy(() => pinIcon("guess", GUESS_RADIUS, figureFace));

function loadImage(url: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const image = new Image();
		image.crossOrigin = "anonymous";
		image.onload = () => resolve(image);
		image.onerror = reject;
		image.src = url;
	});
}

/** The signed-in GitHub account's avatar, or null when signed out. */
export function useGitHubAvatar(): string | null {
	return Account.use()?.avatarUrl ?? null;
}

export const avatarPinSetting = pluginSetting("localguessr", "avatarPin", true);

/** The game's pins: the player's guess, the answer, and each round's numbered answer, the
 *  answers' cloth in the app's accent. */
export interface Pins {
	guess: () => PinIcon;
	answer: () => PinIcon;
	round: (n: number) => PinIcon;
}

export function usePins(): Pins {
	const [prefs] = useLocalStorage(MAP_EMBED_PREFS);
	const accent = resolveSvColorHex(prefs.svColor);
	const [avatarPin] = avatarPinSetting.use();
	const avatarUrl = useGitHubAvatar();
	const avatar = useAsync(
		() =>
			avatarPin && avatarUrl
				? loadImage(avatarUrl).then((image) =>
						pinIcon(`avatar:${avatarUrl}`, GUESS_RADIUS, imageFace(image)),
					)
				: null,
		[avatarPin, avatarUrl],
	).ok();
	const answers = useMemo(() => {
		const face = answerFace(accent);
		const rounds = new Map<number, PinIcon>();
		return {
			answer: lazy(() => pinIcon(`answer:${accent}`, ANSWER_RADIUS, face)),
			round: (n: number) => {
				let icon = rounds.get(n);
				if (!icon) rounds.set(n, (icon = pinIcon(`round:${accent}:${n}`, ANSWER_RADIUS, face, n)));
				return icon;
			},
		};
	}, [accent]);
	return useMemo(
		() => ({ guess: avatar ? () => avatar : FIGURE_PIN, ...answers }),
		[avatar, answers],
	);
}

export function pinLayers<T extends LatLng>(
	id: string,
	pins: T[],
	icon: (pin: T) => PinIcon,
	pickable: boolean,
	{ opacity = 1, scale = 1 }: { opacity?: number; scale?: number } = {},
) {
	return new IconLayer<T>({
		id,
		data: pins,
		getPosition: (d) => [d.lng, d.lat],
		getIcon: icon,
		getSize: (d) => icon(d).size * scale,
		sizeUnits: "pixels",
		opacity,
		pickable,
		updateTriggers: { getIcon: icon, getSize: [icon, scale] },
	});
}

export interface RoundPair {
	guess: LatLng;
	truth: LatLng;
}

/** Dashed guess-to-answer lines, anchored to the map (common units + high-precision dash)
 *  so the pattern stretches with the world, and 2.5px wide at `ropeZoom`. */
export function resultLineLayer(id: string, pairs: RoundPair[], ropeZoom: number, opacity = 1) {
	// Under the maps overlay, deck's zoom sits one below the host's; one common
	// unit is 2^(zoom-1) screen px.
	const width = 2.5 / 2 ** (ropeZoom - 1);
	return new PathLayer({
		id,
		data: pairs,
		getPath: ({ guess, truth }: RoundPair) => [
			[guess.lng, guess.lat],
			[truth.lng, truth.lat],
		],
		getColor: [25, 25, 25, 240],
		getWidth: width,
		widthUnits: "common",
		capRounded: true,
		getDashArray: [4, 3],
		opacity,
		extensions: [new PathStyleExtension({ dash: true, highPrecisionDash: true })],
	});
}

export interface ReplayPin extends LatLng {
	round: number;
}

/** Every round's guess, answer and line on one map, answers numbered by round. While a
 *  round is highlighted the others dim beneath it. */
export function replayLayers(
	results: Pick<RoundResult, "location" | "guess">[],
	highlighted: number | null,
	ropeZoom: number | null,
	pins: Pins,
) {
	const group = (rounds: number[], id: string, opacity: number) => {
		const truths: ReplayPin[] = rounds.map((round) => {
			const { lat, lng } = results[round].location;
			return { lat, lng, round };
		});
		const guesses: ReplayPin[] = rounds.flatMap((round) => {
			const guess = results[round].guess;
			return guess ? [{ ...guess, round }] : [];
		});
		const pairs = guesses.map(({ round, ...guess }) => ({
			guess,
			truth: results[round].location,
		}));
		return [
			...(ropeZoom !== null && pairs.length > 0
				? [resultLineLayer(`${id}-line`, pairs, ropeZoom, opacity)]
				: []),
			pinLayers(`${id}-guess`, guesses, pins.guess, true, { opacity, scale: REPLAY_SCALE }),
			pinLayers(`${id}-truth`, truths, (d) => pins.round(d.round + 1), true, {
				opacity,
				scale: REPLAY_SCALE,
			}),
		];
	};
	const all = results.map((_, round) => round);
	if (highlighted === null || !results[highlighted]) return group(all, "lg-replay", 1);
	return [
		...group(
			all.filter((round) => round !== highlighted),
			"lg-replay",
			DIMMED,
		),
		...group([highlighted], "lg-replay-active", 1),
	];
}

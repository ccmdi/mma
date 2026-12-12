import { Movement } from "@/lib/sv/movement";
/* eslint-disable react-refresh/only-export-components */
import { memo, useEffect, useRef, useState, useCallback } from "react";
import { Tag } from "@/store/tag";
import { isPinned } from "@/types";
import { useFlashState, type FlashState } from "@/lib/hooks/useFlashState";
import { fileTimestamp, formatDistance } from "@/lib/util/format";
import { useSettings } from "@/store/settings";
import { usePanoViewer } from "./PanoViewerContext";
import { fieldLabel, fieldValueLabel, getFieldDef } from "@/lib/data/fieldDefRegistry";
import { useBinding } from "@/lib/util/hotkeys";
import { useHotkeyRef } from "@/lib/hooks/useHotkey";
import { usePano, usePanoEvent } from "@/lib/hooks/usePano";
import { open } from "@tauri-apps/plugin-shell";
import { copyImageToClipboard } from "@/lib/util/util";
import { downloadBlob } from "@/lib/util/download";
import { canvasToBlob } from "@/lib/util/image";
import { toast } from "@/lib/util/toast";
import { log } from "@/lib/util/log";
import { Tooltip } from "@/components/primitives/Tooltip";
import { Icon } from "@/components/primitives/Icon";
import { IconButton } from "@/components/primitives/IconButton";
import { Spinner } from "@/components/primitives/Spinner";
import {
	mdiCameraOutline,
	mdiFullscreenExit,
	mdiFullscreen,
	mdiChevronUp,
	mdiPlus,
	mdiImageFilterCenterFocus,
	mdiMinus,
	mdiHome,
	mdiOpenInNew,
	mdiCheck,
	mdiContentCopy,
	mdiImageFilterHdrOutline,
	mdiLock,
} from "@mdi/js";
import { t } from "@/lib/i18n";
import { useEventValue } from "@/lib/events";
import { Editor } from "@/store/editor";
import { StreetView } from "@/lib/sv/streetView";

// --- Compass ---

function FlashIcon({ state, icon }: { state: FlashState; icon: string }) {
	if (state === "busy") return <Spinner size="18px" />;
	return <Icon path={state === "done" ? mdiCheck : icon} />;
}

export function Compass() {
	const pano = usePano();
	const ref = useRef<HTMLDivElement>(null);
	usePanoEvent("pov_changed", () => {
		ref.current?.style.setProperty(
			"--heading",
			`${(-pano.camera.orientation.heading).toFixed(2)}deg`,
		);
	});
	return (
		<div ref={ref} className="compass">
			<svg className="compass__arrow" viewBox="0 0 40 100">
				<path fill="#C1272D" d="M10 50l10-32 10 32z" />
				<path fill="#D1D1D1" d="M30 50L20 82 10 50z" />
			</svg>
		</div>
	);
}

const TAPE_DIRECTIONS: [number, string][] = [
	[0, "N"],
	[45, "NE"],
	[90, "E"],
	[135, "SE"],
	[180, "S"],
	[225, "SW"],
	[270, "W"],
	[315, "NW"],
];

const TAPE_DEG_WIDTH = 180;
const TAPE_PX_PER_DEG = 1.5;
const TAPE_WIDTH_PX = TAPE_DEG_WIDTH * TAPE_PX_PER_DEG;

export function CompassTape() {
	const pano = usePano();
	const innerRef = useRef<HTMLDivElement>(null);
	usePanoEvent("pov_changed", () => {
		if (innerRef.current)
			innerRef.current.style.transform = `translateX(${(-pano.camera.orientation.heading * TAPE_PX_PER_DEG).toFixed(1)}px)`;
	});

	const ticks: { deg: number; label?: string }[] = [];
	for (let d = 0; d < 360; d += 5) {
		const dir = TAPE_DIRECTIONS.find(([a]) => a === d);
		ticks.push({ deg: d, label: dir?.[1] });
	}

	return (
		<div className="compass-tape">
			<div className="compass-tape__center-mark" />
			<div className="compass-tape__strip" style={{ width: TAPE_WIDTH_PX }}>
				<div className="compass-tape__inner" ref={innerRef}>
					{[-360, 0, 360].map((offset) =>
						ticks.map((t) => {
							const deg = t.deg + offset;
							const isCardinal = t.label && t.label.length === 1;
							return (
								<div
									key={deg}
									className="compass-tape__tick"
									style={{ left: deg * TAPE_PX_PER_DEG }}
								>
									<div
										className={`compass-tape__mark${isCardinal ? " compass-tape__mark--cardinal" : t.label ? " compass-tape__mark--inter" : ""}`}
									/>
									{t.label && (
										<span
											className={`compass-tape__label${isCardinal ? " compass-tape__label--cardinal" : ""}`}
										>
											{t.label}
										</span>
									)}
								</div>
							);
						}),
					)}
				</div>
			</div>
		</div>
	);
}

// --- Shader car toggle ---

export function sendHideCar(hide: boolean) {
	window.postMessage({
		type: "update-material",
		shaderMessage: { defines: hide ? ["NO_CAR"] : [], uniforms: [] },
	});
}

// --- Pano control subcomponents ---

function CompassControl() {
	const pano = usePano();
	const [links, setLinks] = useState(() => pano.links);
	const controlRef = useRef<HTMLDivElement>(null);

	usePanoEvent("links_changed", () => setLinks(pano.links));

	usePanoEvent(
		"pov_changed",
		() => {
			const h = pano.camera.orientation.heading;
			controlRef.current?.querySelectorAll<HTMLElement>(".compass-control__link").forEach((btn) => {
				btn.classList.toggle("is-active", Math.abs(h - Number(btn.dataset.heading ?? 0)) < 1);
			});
		},
		[links],
	);

	return (
		<div
			className="embed-controls__control"
			data-position="left-bottom"
			style={{ inset: "auto auto 248px 0px" }}
		>
			<div className="map-control map-control--transparent">
				<div className="compass-control" ref={controlRef}>
					<IconButton
						icon={<Compass />}
						label={t("Point north")}
						tooltip={t("Click to point north (N). Ctrl+click to cycle through linked panoramas.")}
						tooltipSide="right"
						className="compass-control__button"
						onClick={(e) => pano.camera.turn(e.ctrlKey ? pano.camera.next : pano.camera.north)}
					/>
					{links.map((link) => (
						<button
							key={link.pano}
							className="compass-control__link"
							data-heading={(link.heading ?? 0).toFixed(2)}
							style={{ "--heading": `${(link.heading ?? 0).toFixed(2)}deg` } as React.CSSProperties}
							onClick={() => pano.camera.turn({ heading: link.heading ?? 0, pitch: 0 })}
						>
							<Icon path={mdiChevronUp} />
						</button>
					))}
				</div>
			</div>
		</div>
	);
}

function ZoomControl() {
	const pano = usePano();
	const [atMin, setAtMin] = useState(() => pano.zoom.isMin);
	usePanoEvent("zoom_changed", () => {
		setAtMin(pano.zoom.isMin);
	});

	return (
		<div
			className="embed-controls__control"
			data-position="left-bottom"
			style={{ inset: "auto auto 112px 0px" }}
		>
			<div className="map-control map-control--button">
				<IconButton
					icon={mdiPlus}
					label={t("Zoom in")}
					tooltipSide="right"
					onClick={pano.zoom.in}
				/>
				<IconButton
					icon={mdiImageFilterCenterFocus}
					label={t("Reset zoom")}
					tooltipSide="right"
					disabled={atMin}
					onClick={pano.zoom.reset}
				/>
				<IconButton
					icon={mdiMinus}
					label={t("Zoom out")}
					tooltipSide="right"
					disabled={atMin}
					onClick={pano.zoom.out}
				/>
			</div>
		</div>
	);
}

function ReturnToSpawnControl({
	onReturnToSpawn,
}: {
	onReturnToSpawn: () => void | Promise<void>;
}) {
	const pano = usePano();
	const location = Editor.use((s) => s.open?.location ?? null);
	const [hasChanged, setHasChanged] = useState(false);
	const checkChanged = () => {
		if (!location) return;
		const { heading, pitch } = pano.camera.orientation;
		setHasChanged(
			heading !== location.heading ||
				pitch !== location.pitch ||
				(location.zoom === 0 ? !pano.zoom.isMin : pano.zoom.value !== location.zoom),
		);
	};
	usePanoEvent("pov_changed", checkChanged, [location]);
	usePanoEvent("zoom_changed", checkChanged, [location]);

	return (
		<div
			className="embed-controls__control"
			data-position="left-bottom"
			style={{ inset: "auto auto 56px 0px" }}
		>
			<div className="map-control map-control--button">
				<IconButton
					icon={mdiHome}
					label={t("Return to spawn (R)")}
					tooltipSide="right"
					disabled={!hasChanged}
					onClick={() => void Promise.resolve(onReturnToSpawn())}
				/>
			</div>
		</div>
	);
}

function LockControl() {
	const pano = usePano();
	const key = useBinding("viewportLock").toUpperCase();
	const held = useEventValue("viewport-lock:changed", () => pano.camera.lock.value);
	if (!held) return null;
	return (
		<div
			className="embed-controls__control"
			data-position="right-top"
			style={{ inset: "152px 0px auto auto" }}
		>
			<div className="map-control map-control--button">
				<IconButton
					icon={mdiLock}
					label={t("Unlock view")}
					tooltip={t("Unlock view ({key}): heading {heading}°, pitch {pitch}°, zoom {zoom}", {
						key,
						heading: held.heading.toFixed(1),
						pitch: held.pitch.toFixed(1),
						zoom: held.zoom.toFixed(1),
					})}
					tooltipSide="left"
					onClick={() => void pano.camera.lock.toggle()}
				/>
			</div>
		</div>
	);
}

function CoordinateControl() {
	const pano = usePano();
	const textRef = useRef<HTMLSpanElement>(null);
	const { onScreen } = usePanoViewer();
	const altitude = onScreen.ok()?.currentPano?.altitude ?? 0;
	// Zoom ticks every frame of a pinch, so the text is written straight to the DOM.
	const updateDisplay = useCallback(() => {
		const zoom = pano.zoom.value.toFixed(2);
		if (textRef.current)
			textRef.current.textContent =
				altitude === 0
					? " " + t("zoom {zoom}", { zoom })
					: ` ${formatDistance(altitude, 2)} · ` + t("zoom {zoom}", { zoom });
	}, [pano, altitude]);
	usePanoEvent("zoom_changed", updateDisplay);
	useEffect(updateDisplay, [updateDisplay]);

	return (
		<div
			className="embed-controls__control"
			data-position="bottom-left"
			style={{ inset: "auto auto 0px 96px" }}
		>
			<div className="map-control coordinate-control is-dark">
				<Icon path={mdiImageFilterHdrOutline} size={10} />
				<span ref={textRef} />
			</div>
		</div>
	);
}

// --- PanoControls ---

// Metadata from the open location, including pending edits.
function PanoMetadataControl() {
	const location = Editor.use((s) => s.open?.location ?? null);
	if (!location) return null;
	const fields = location.extra;
	return (
		<div
			className="embed-controls__control"
			data-position="top-left"
			style={{ inset: "0px auto auto 0px" }}
		>
			<div
				className="map-control coordinate-control is-dark"
				style={{ display: "flex", flexDirection: "column", gap: "2px" }}
			>
				<span>
					{t("Pinned pano:")} {isPinned(location) ? t("yes") : t("no")}
				</span>
				{fields &&
					Object.entries(fields).map(([key, val]) => (
						<span key={key}>
							{fieldLabel(key)}
							{t(":")} {val == null ? "null" : fieldValueLabel(getFieldDef(key), val)}
						</span>
					))}
			</div>
		</div>
	);
}

export const PanoControls = memo(function PanoControls({
	isFullscreen,
	onFullscreen,
	onReturnToSpawn,
}: {
	isFullscreen: boolean;
	onFullscreen: () => void;
	onReturnToSpawn: () => void | Promise<void>;
}) {
	const pano = usePano();
	const vis = useSettings();
	const fullscreenKey = useBinding("toggleFullscreen");
	const jumpForwardKey = useBinding("jumpForward");
	const jumpBackwardKey = useBinding("jumpBackward");
	const [copyState, flashCopy] = useFlashState();
	const [screenshotState, flashScreenshot] = useFlashState();

	// Built from the LIVE pano, not the saved location: the link shares what you're looking at.
	const buildMapsUrl = useCallback(() => {
		const panoId = pano.panoId;
		const position = pano.position;
		if (!panoId || !position) return null;
		return StreetView.mapsUrl({ ...position, ...pano.camera.value, panoId });
	}, [pano]);

	const openInMaps = useCallback(() => {
		const url = buildMapsUrl();
		if (url) void open(url.toString());
	}, [buildMapsUrl]);

	// `long` skips the StreetView.shortenLink redirect lookup and copies the raw long URL;
	// `noTags` omits the tag/loadMode params.
	const doCopy = useCallback(
		async ({ long, noTags }: { long: boolean; noTags: boolean }) => {
			const url = buildMapsUrl();
			if (!url) return;
			const location = Editor.get().open?.location;
			if (!noTags && location) StreetView.appendLinkTags(url, location, Tag.all());
			await flashCopy(() => StreetView.copyLink(url, { long }));
		},
		[buildMapsUrl, flashCopy],
	);

	const jumpForwardRef = useHotkeyRef(jumpForwardKey);
	const jumpBackwardRef = useHotkeyRef(jumpBackwardKey);
	const jumpDistance = formatDistance(StreetView.jumpRadius, 0);

	const takeScreenshot = useCallback(
		async (download: boolean) => {
			try {
				await flashScreenshot(async () => {
					const view = pano.snapshot();
					const blob = await canvasToBlob(await pano.image.render(view, 1920, 1080));
					const copied = download ? false : await copyImageToClipboard(blob);
					if (copied) {
						toast(t("Screenshot copied"));
					} else {
						const stamp = fileTimestamp();
						downloadBlob(blob, `${view.panoId}_${stamp}.png`);
					}
				});
			} catch (error) {
				log.warn("[pano-screenshot] capture failed", error);
				toast(t("Screenshot failed"));
			}
		},
		[pano, flashScreenshot],
	);

	return (
		<div className="embed-controls">
			{(vis.showScreenshotButton || vis.showFullscreenButton) && (
				<div
					className="embed-controls__control"
					data-position="top-right"
					style={{ inset: "0px 0px auto auto", display: "flex" }}
				>
					{vis.showScreenshotButton && (
						<div className="map-control map-control--button">
							<Tooltip content={t("Copy screenshot (Shift: download)")} side="bottom" align="end">
								<button
									onClick={(e) => void takeScreenshot(e.shiftKey)}
									disabled={screenshotState !== "idle"}
									aria-label={t("Copy screenshot to clipboard")}
									data-qa="pano-screenshot"
								>
									<FlashIcon state={screenshotState} icon={mdiCameraOutline} />
								</button>
							</Tooltip>
						</div>
					)}
					{vis.showFullscreenButton && (
						<div className="map-control map-control--button">
							<Tooltip
								content={t("Toggle fullscreen ({key})", { key: fullscreenKey.toUpperCase() })}
								side="bottom"
								align="end"
							>
								<button
									onClick={onFullscreen}
									aria-label={t("Toggle fullscreen ({key})", {
										key: fullscreenKey.toUpperCase(),
									})}
								>
									{isFullscreen ? <Icon path={mdiFullscreenExit} /> : <Icon path={mdiFullscreen} />}
								</button>
							</Tooltip>
						</div>
					)}
				</div>
			)}

			{vis.showJumpButtons && (
				<div
					className="embed-controls__control"
					data-position="right-top"
					style={{ inset: "56px 0px auto auto" }}
				>
					<div className="map-control map-control--button">
						<Tooltip
							content={t("Jump forward {distance} ({key})", {
								distance: jumpDistance,
								key: jumpForwardKey,
							})}
							side="left"
						>
							<button
								ref={jumpForwardRef}
								disabled={!Movement.get(vis.defaultMovementMode).move}
								onClick={() => void pano.jumpAhead(0)}
								aria-label={t("Jump forward {distance} ({key})", {
									distance: jumpDistance,
									key: jumpForwardKey,
								})}
							>
								{jumpDistance}
							</button>
						</Tooltip>
						<Tooltip
							content={t("Jump backward {distance} ({key})", {
								distance: jumpDistance,
								key: jumpBackwardKey,
							})}
							side="left"
						>
							<button
								ref={jumpBackwardRef}
								disabled={!Movement.get(vis.defaultMovementMode).move}
								onClick={() => void pano.jumpAhead(180)}
								aria-label={t("Jump backward {distance} ({key})", {
									distance: jumpDistance,
									key: jumpBackwardKey,
								})}
							>
								-{jumpDistance}
							</button>
						</Tooltip>
					</div>
				</div>
			)}

			<LockControl />

			{vis.showCompass && <CompassControl />}

			{vis.showCompassTape && <CompassTape />}

			{vis.showZoom && <ZoomControl />}

			{vis.showReturnToSpawn && <ReturnToSpawnControl onReturnToSpawn={onReturnToSpawn} />}

			<div
				className="embed-controls__control"
				data-position="bottom-left"
				style={{ inset: "auto auto 0px 0px" }}
			>
				{vis.showMapLinks && (
					<div className="map-control map-control--button map-links-control">
						<Tooltip content={t("Open in maps")} side="top" align="start">
							<button onClick={openInMaps} aria-label={t("Open in maps")}>
								<Icon path={mdiOpenInNew} />
							</button>
						</Tooltip>
						<IconButton
							icon={<FlashIcon state={copyState} icon={mdiContentCopy} />}
							label={t("Copy link")}
							tooltip={t("Copy link - Shift: without tags, Alt: long URL")}
							tooltipSide="right"
							disabled={copyState !== "idle"}
							onClick={(e) => void doCopy({ long: e.altKey, noTags: e.shiftKey })}
						/>
					</div>
				)}
			</div>

			{vis.showCoordinateDisplay && <CoordinateControl />}

			{vis.showPanoMetadata && <PanoMetadataControl />}
		</div>
	);
});

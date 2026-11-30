import { Pano } from "@/lib/sv/pano";
import { useCallback, useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { buildSceneLayers } from "@/lib/render/buildSceneLayers";
import { Scene } from "@/lib/render/scene";
import type { MapHost, DeckOverlayHandle } from "@/lib/map/mapHost";
import { useSetting, getSettings } from "@/store/settings";
import { useScoreMaxError } from "@/lib/geo/scoring";
import { handleMapClick, handleMapHover } from "@/lib/map/mapClick";
import { subscribe, subscribeMany, OVERLAY_REPAINT_EVENTS } from "@/lib/events";
import { Review } from "@/lib/review/review";
import { useHotkey } from "@/lib/hooks/useHotkey";
import { useBinding } from "@/lib/util/hotkeys";
import { useMapKeyboardNav } from "@/lib/hooks/useMapKeyboardNav";
import { layerOpacity, type MapEmbedPrefs } from "@/store/mapEmbedPrefs";
import { Editor } from "@/store/editor";
import { debounce } from "@/lib/util/concurrent";

export interface MapSurfaceOpts {
	prefs: MapEmbedPrefs;
	measuring?: boolean;
	onContextMenu?: (clientX: number, clientY: number) => void;
	// In-progress freehand selection path, read live on every rebuild (the editor map only).
	freehandPathRef?: RefObject<number[][] | null>;
	// Placed vertices of an in-progress click-vertex polygon (the editor map only).
	polygonVerticesRef?: RefObject<number[][] | null>;
	onError?: (e: unknown) => void;
	// Camera behaviors. Pan this map to the open location while reviewing.
	followOpen?: boolean;
	// Bind the panToLocation hotkey to this map.
	panToActiveHotkey?: boolean;
	// Held-key pan/zoom on this map. Keyboard-driven; opt in on one surface only.
	keyboardNav?: boolean;
	// Pre-created overlay to reuse across mounts (won't be finalized on cleanup).
	overlay?: DeckOverlayHandle;
}

// The one map surface, shared by the editor map and the minimap: creates the deck overlay
// through the host, builds layers from the single scene store, and wires click/hover through
// the shared pipeline. The only difference between consumers is the caps object + the chrome
// they compose around it. Returns `requestUpdate` for imperative rebuilds (freehand drawing).
export function useMapSurface(
	host: MapHost | null,
	opts: MapSurfaceOpts,
): { requestUpdate: () => void } {
	const overlayRef = useRef<DeckOverlayHandle | null>(null);
	const trailTip = useRef<Layer | undefined>(undefined);
	const openLocationColor = useSetting("openLocationColor");
	const importPreviewColor = useSetting("importPreviewColor");
	const svTrail = useSetting("svTrail");
	const svTrailColor = useSetting("svTrailColor");
	const svTrailPosition = useSetting("svTrailPosition");
	const panoDotColor = useSetting("panoDotColor");
	const panoDotScaled = useSetting("panoDotScaled");
	const scoreMaxError = useScoreMaxError();

	const markerOpacity = layerOpacity(opts.prefs, "marker");
	const selectedOpacity = layerOpacity(opts.prefs, "selected");
	const rebuild = useCallback(() => {
		const overlay = overlayRef.current;
		if (!overlay) return;
		const onClick = (info: PickingInfo, domEvent?: Event) =>
			void handleMapClick(info, domEvent, {
				cm: Scene.get(),
				host,
				clickMode: opts.prefs.clickMode,
				measuring: opts.measuring,
				onContextMenu: opts.onContextMenu,
			});
		const layers = buildSceneLayers(Scene.get(), {
			trail: Pano.trail,
			heading: Pano.camera.orientation.heading,
			markerStyle: opts.prefs.markerStyle,
			markerOpacity,
			selectedOpacity,
			markerSize: opts.prefs.markerSize,
			showPerfectScoreCircle: opts.prefs.showPerfectScoreCircle,
			scoreMaxError,
			svPanoramas: opts.prefs.svPanoramas,
			svTrail,
			svTrailColor,
			svTrailPosition,
			panoDotColor,
			panoDotScaled,
			openLocationColor,
			importPreviewColor,
			freehandPath: opts.freehandPathRef?.current ?? null,
			polygonVertices: opts.polygonVerticesRef?.current ?? null,
		});
		trailTip.current = layers.find((layer) => layer.id === "sv-trail-position");
		overlay.setProps({
			layers,
			onClick,
			onHover: handleMapHover,
			onError: opts.onError,
		});
	}, [
		host,
		scoreMaxError,
		openLocationColor,
		importPreviewColor,
		opts.prefs.markerStyle,
		markerOpacity,
		selectedOpacity,
		opts.prefs.markerSize,
		opts.prefs.showPerfectScoreCircle,
		opts.prefs.svPanoramas,
		svTrail,
		svTrailColor,
		svTrailPosition,
		panoDotColor,
		panoDotScaled,
		opts.prefs.clickMode,
		opts.measuring,
		opts.onContextMenu,
		opts.onError,
		opts.freehandPathRef,
		opts.polygonVerticesRef,
	]);

	// Latest rebuild, so overlay creation paints the first frame with current values.
	const rebuildLatest = useEffectEvent(() => rebuild());

	// Repaint on every visual signal without rendering the host component; same-tick bursts
	// coalesce into one rebuild.
	const rebuildQueued = useRef(0);
	const scheduleRebuild = useEffectEvent(() => {
		if (rebuildQueued.current) return;
		rebuildQueued.current = requestAnimationFrame(() => {
			rebuildQueued.current = 0;
			rebuildLatest();
		});
	});

	useEffect(() => subscribeMany(OVERLAY_REPAINT_EVENTS, scheduleRebuild), []);

	useEffect(() => {
		const settled = debounce(() => {
			if (overlayRef.current && trailTip.current) scheduleRebuild();
		}, 200);
		const offTrail = Pano.on("trail_changed", () => {
			settled.cancel();
			scheduleRebuild();
		});
		const offCamera = Pano.on("pov_changed", () => {
			if (overlayRef.current && trailTip.current) settled.schedule();
			else settled.cancel();
		});
		return () => {
			offTrail();
			offCamera();
			settled.cancel();
		};
	}, []);

	const externalOverlay = opts.overlay ?? null;

	useEffect(() => {
		if (!host) return;
		if (externalOverlay) {
			overlayRef.current = externalOverlay;
			rebuildLatest();
			return () => {
				overlayRef.current = null;
			};
		}
		const overlay = host.createDeckOverlay("base");
		overlayRef.current = overlay;
		rebuildLatest();
		return () => {
			overlayRef.current = null;
			overlay.finalize();
		};
	}, [host, externalOverlay]);

	// Rebuild when the layer inputs themselves change (settings, prefs, measuring, ...).
	useEffect(() => {
		rebuild();
	}, [rebuild]);

	// Follow the open location into view while reviewing.
	useEffect(() => {
		if (!host || !opts.followOpen) return;
		return subscribe("open:change", (id) => {
			if (id == null || !Review.session() || !getSettings().followOpenInReview) return;
			const loc = Editor.get().open?.location;
			if (loc && loc.id === id) host.panTo({ lat: loc.lat, lng: loc.lng });
		});
	}, [host, opts.followOpen]);

	useHotkey(useBinding("panToLocation"), () => {
		if (!host || !opts.panToActiveHotkey) return;
		const loc = Editor.get().open?.location;
		if (loc) host.panTo({ lat: loc.lat, lng: loc.lng });
	});

	useMapKeyboardNav(opts.keyboardNav ? host : null);

	return { requestUpdate: rebuild };
}

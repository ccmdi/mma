import { Movement, type MovementMode } from "@/lib/sv/movement";
import { bridgeAcrossWindows, emit as emitEvent, useEventValue } from "@/lib/events";
import { getLocal, setLocal, reloadLocal, persisted } from "@/lib/hooks/useLocalStorage";
import { msg } from "@/lib/i18n";
import type { TagSortMode } from "@/types";
import type { PinnedEntry } from "./commandDefs";
import type { RGB } from "@/bindings.gen";
import { DEFAULT_MARKER_COLOR } from "@/bindings.consts";

/** Supported languages, labeled in their own script. `en-XA` is a dev-only pseudolocale. @api @unstable */
export const LANGUAGES = {
	en: "English",
	de: "Deutsch",
	es: "Español",
	fr: "Français",
	ja: "日本語",
	pl: "Polski",
	ru: "Русский",
	"zh-Hans": "简体中文",
	"en-XA": msg("Pseudolocale"),
} as const;

/** @api @unstable */
export const MOVEMENT_MODES = {
	moving: msg("Moving"),
	"no-move": msg("No Move"),
	nmpz: msg("NMPZ"),
} as const satisfies Record<MovementMode, string>;
/** @api @unstable */
export const SEEN_RESOLUTIONS = {
	low: msg("Low (160x90)"),
	medium: msg("Medium (320x180)"),
	high: msg("High (640x360)"),
} as const;
/** @api @unstable */
export const EXACT_DATE_FORMATS = {
	date: msg("Date only"),
	datetime: msg("Date + time"),
} as const;
/** @api @unstable */
export const DATE_TIMEZONES = {
	location: msg("Location timezone"),
	utc: "UTC",
} as const;
/** @api @unstable */
export const MAP_LIST_FIELDS = {
	locationCount: msg("Location count"),
	lastOpened: msg("Last opened"),
	created: msg("Date created"),
} as const;
/** @api @unstable */
export const DISCORD_PRESENCE_MODES = {
	off: msg("Off"),
	generic: msg("Generic (no map name)"),
	full: msg("Full (map name + count)"),
} as const;
/** @api @unstable */
export const GEOCODE_PROVIDERS = {
	local: msg("Local (offline)"),
	nominatim: "Nominatim",
	google: msg("Google (from panorama)"),
} as const;
/** @api @unstable */
export const GEOCODE_PROVIDER_LABELS: Record<keyof typeof GEOCODE_PROVIDERS, string> = {
	local: msg("Local reverse geocode"),
	nominatim: msg("OpenStreetMap (Nominatim)"),
	google: msg("Google Street View"),
};
/** Distance units. `auto` reads the system locale's region, so a US/UK machine gets miles. @api @unstable */
export const UNIT_SYSTEMS = {
	auto: msg("Automatic"),
	metric: msg("Metric (m / km)"),
	imperial: msg("Imperial (ft / mi)"),
} as const;
/** @api @unstable */
export const TAG_VIEW_MODES = {
	flat: msg("Flat"),
	tree: msg("Tree"),
} as const;
/** @api @unstable */
export const TAG_FOLDER_COLOR_MODES = {
	direct: msg("Fixed color"),
	firstChild: msg("Inherit first child"),
} as const;
/** @api @unstable */
export const TAG_COLOR_MODES = {
	name: msg("By name"),
	fixed: msg("Fixed color"),
} as const;
/** @api @unstable */
export const OPACITY_TOGGLE_MODES = {
	previous: msg("Last used opacity"),
	full: msg("Full opacity"),
} as const;
/** @api @unstable */
export const POLYGON_COLOR_MODES = {
	random: msg("Random"),
	fixed: msg("Fixed color"),
} as const;
/** @api @unstable */
export const BORDER_DETAILS = {
	light: msg("Standard (bundled)"),
	medium: msg("High ({size})"),
	heavy: msg("Ultra ({size})"),
} as const;
/** Download size of each border detail level, in bytes. @api @unstable */
export const BORDER_ARCHIVE_BYTES = {
	medium: 7_460_312,
	heavy: 21_514_464,
	adm1: 56_891_952,
} as const;
/** @api @unstable */
export const SUBDIVISION_DETAILS = {
	off: msg("Off"),
	adm1: msg("States / provinces"),
} as const;
/** Tag-suggestion list cap stops (slider indices); 0 = unlimited ("All"). @api @unstable */
export const TAG_SUGGESTION_LIMITS = [5, 10, 25, 50, 0] as const;
/** @api @unstable */
export const PREVIEW_ASPECT_RATIOS = {
	"4 / 3": "4:3",
	"16 / 10": "16:10",
	"16 / 9": "16:9",
	"21 / 9": "21:9",
	"32 / 9": "32:9",
	free: msg("Free"),
} as const;

export type Language = keyof typeof LANGUAGES;
/** @api @unstable */
export const MOVEMENT_CYCLE = Object.keys(MOVEMENT_MODES) as MovementMode[];
export type ExactDateFormat = keyof typeof EXACT_DATE_FORMATS;
export type DateTimezone = keyof typeof DATE_TIMEZONES;
export type SeenResolution = keyof typeof SEEN_RESOLUTIONS;

export type MapListField = keyof typeof MAP_LIST_FIELDS;
export type DiscordPresenceMode = keyof typeof DISCORD_PRESENCE_MODES;
export type GeocodeProvider = keyof typeof GEOCODE_PROVIDERS;
export type UnitSystem = keyof typeof UNIT_SYSTEMS;
export type TagViewMode = keyof typeof TAG_VIEW_MODES;
export type TagFolderColorMode = keyof typeof TAG_FOLDER_COLOR_MODES;
export type TagColorMode = keyof typeof TAG_COLOR_MODES;
export type OpacityToggleMode = keyof typeof OPACITY_TOGGLE_MODES;
export type PolygonColorMode = keyof typeof POLYGON_COLOR_MODES;
export type BorderDetail = keyof typeof BORDER_DETAILS;
export type SubdivisionDetail = keyof typeof SUBDIVISION_DETAILS;
export type PreviewAspectRatio = keyof typeof PREVIEW_ASPECT_RATIOS;

/** Default values for every app setting. @api @unstable */
export const DEFAULTS = {
	showCameraBadges: true,
	showLinksControl: true,
	clickToGo: true,
	showRoadLabels: false,
	defaultMovementMode: "moving" as MovementMode,
	showCar: true,
	showCrosshair: false,
	showCompass: true,
	showCompassTape: false,
	showZoom: true,
	showReturnToSpawn: true,
	showJumpButtons: true,
	showMapLinks: true,
	showCoordinateDisplay: true,
	showFullscreenButton: true,
	showScreenshotButton: true,
	showPanoMetadata: false,
	exactDateFormat: "date" as ExactDateFormat,
	dateTimezone: "location" as DateTimezone,
	showNavArrow: true,
	showGroundArrow: true,
	hidePanoUI: false,
	/** Hiding the pano UI also hides navigation: link arrows, ground arrow, click-to-go X. */
	hideNavWithUI: true,
	fullscreenMap: false,
	showFullscreenMapMeta: false,
	showFullscreenMiniLocationPreview: true,
	fullscreenMiniLocationScale: 1,
	showFullscreenMinimap: true,
	fullscreenMinimapScale: 1,
	/** Milliseconds the fullscreen minimap stays expanded after the pointer leaves it. */
	fullscreenMinimapCloseDelay: 250,
	showFullscreenTagbar: true,
	showFullscreenDatePicker: true,
	showFullscreenReviewBar: true,
	showFullscreenGeocode: true,
	customCss: "",
	enableSeen: true,
	enableSeenThumbnails: true,
	seenResolution: "medium" as SeenResolution,
	mapPanSpeed: 6,
	panoLookSpeed: 3,
	slowModifier: 4,
	showFps: false,
	mapListFields: ["locationCount"] as MapListField[],
	/** Ids of map-row badge sources that are hidden. */
	hiddenMapBadges: ["pending"] as string[],
	/** Read once at boot; changing it relaunches the app rather than re-rendering. */
	language: "en" as Language,
	/** Every distance the UI shows or accepts; stored values stay metric. */
	units: "metric" as UnitSystem,
	/** Reopen the maps that were open when the session last ended (main window closed). */
	restoreSession: true,
	/** Zoom factor of every window's UI, set by the app zoom hotkeys. */
	appZoom: 1 as number,
	/** Offer pre-release builds to the updater as well as full releases. */
	prereleaseUpdates: false,
	/** Discord Rich Presence: off, generic (no map name), or full (map name + count). */
	discordPresence: "off" as DiscordPresenceMode,
	/** Per-label color overrides (hex), keyed by lowercased label name. Shared across all maps. */
	labelColors: {} as Record<string, string>,
	geocodeProvider: "local" as GeocodeProvider,
	nominatimApiKey: "",
	panToImported: true,
	/** With no location open, Enter shows a center crosshair and opens the location under it. */
	enterOpensCenter: true,
	/** Smallest half-width, in degrees, the map frames around a single pasted or imported point. */
	pastePadding: 0.003 as number,
	followOpenInReview: true,
	markerColor: [...DEFAULT_MARKER_COLOR] as RGB,
	openLocationColor: [200, 0, 0] as RGB,
	importPreviewColor: [217, 70, 239] as RGB,
	svTrail: true,
	svTrailColor: [255, 0, 0] as RGB,
	svTrailPosition: true,
	panoDotColor: [255, 0, 0] as RGB,
	/** What the layer opacity hotkeys restore a layer to when toggling it back on. */
	opacityToggleMode: "previous" as OpacityToggleMode,
	/** Initial color mode for newly drawn polygon selections. Recoloring by hand overrides either mode. */
	polygonColorMode: "random" as PolygonColorMode,
	polygonColor: [0, 140, 255] as RGB,
	panoDotScaled: false,
	tagViewMode: "flat" as TagViewMode,
	/** Tree view only: render each tag as the shortest path suffix that's still unique. */
	truncateTagPaths: true,
	/** Tree view: how a colorless folder row gets its color. `direct` uses tagFolderColor;
	 *  `firstChild` inherits the first own-colored descendant in display order,
	 *  with tagFolderColor as the fallback for colorless subtrees. */
	tagFolderColorMode: "direct" as TagFolderColorMode,
	tagFolderColor: [136, 136, 136] as RGB,
	/** The color a new tag starts in: `name` leaves it its name's color, `fixed` gives it tagColor. */
	tagColorMode: "name" as TagColorMode,
	tagColor: [136, 136, 136] as RGB,
	tagSortMode: "default" as TagSortMode,
	/** Gap between tag pills (px), shared by flat and tree views via `--tag-gap`. */
	tagGap: 6 as number,
	borderDetail: "light" as BorderDetail,
	subdivisionDetail: "off" as SubdivisionDetail,
	previewAspectRatio: "16 / 9" as PreviewAspectRatio,
	tagSuggestionLimit: 0 as number,
	/** Local REST transport for window.MMA (Settings > Advanced). */
	remoteApi: false,
	remoteApiKey: "",
	pinnedCommands: [
		"deselectAll",
		"selection-delete-locations",
		"review-selected",
		"review-sessions",
		"---",
		"select-unpanned",
		"select-untagged",
		"---",
		"find-duplicates",
		"filter-by-metadata",
		"---",
		"bulk-enrich",
	] as PinnedEntry[],
};
export type AppSettings = typeof DEFAULTS;

/** Settings holding private information that should not be exfiltrated. */
export const PRIVATE_SETTINGS: ReadonlySet<keyof AppSettings> = new Set([
	"nominatimApiKey",
	"remoteApiKey",
]);

/** App settings exposed as CSS custom properties on `:root`. */
export const CSS_VAR_SETTINGS: ReadonlyArray<
	readonly [cssVar: string, value: (s: AppSettings) => string]
> = [["--tag-gap", (s) => `${s.tagGap}px`]];

/** localStorage descriptor for the persisted settings object. @api @unstable */
export const APP_SETTINGS = persisted("appSettings", DEFAULTS);

let settings: AppSettings = { ...getLocal(APP_SETTINGS) };

// Another window changed settings: reread the shared localStorage before re-emitting.
bridgeAcrossWindows("settings:changed", () => {
	settings = { ...reloadLocal(APP_SETTINGS) };
});

/** The current app settings snapshot. @api @unstable */
export function getSettings(): AppSettings {
	return settings;
}

/** True while the pano-UI toggle covers the navigation visuals too. @api @unstable */
export function navHiddenWithUI(s: AppSettings): boolean {
	return s.hidePanoUI && s.hideNavWithUI;
}

/** Effective StreetViewPanorama display options derived from the current settings. @api @unstable */
export function panoDisplayOptions(s: AppSettings) {
	const movement = Movement.options(s.defaultMovementMode);
	return {
		linksControl: movement.linksControl && !navHiddenWithUI(s) && s.showLinksControl,
		clickToGo: movement.clickToGo && s.clickToGo,
		showRoadLabels: s.showRoadLabels,
		scrollwheel: movement.scrollwheel,
	};
}

/** Update one setting and persist. Emits `settings:changed`. @api @unstable */
export function setSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
	settings = { ...settings, [key]: value };
	setLocal(APP_SETTINGS, settings);
	emitEvent("settings:changed");
}

/** Reset all settings to defaults. @api @unstable */
export function resetSettings(): void {
	settings = { ...DEFAULTS };
	setLocal(APP_SETTINGS, settings);
	emitEvent("settings:changed");
}

/** React hook: all settings, re-rendering on any change. @api @unstable */
export function useSettings(): AppSettings {
	return useEventValue("settings:changed", getSettings);
}

/** React hook: one setting value, re-rendering only when that key changes. @api @unstable */
export function useSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
	return useEventValue("settings:changed", () => getSettings()[key]);
}

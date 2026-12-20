import { useState, useEffect, useRef, useMemo, type ComponentProps } from "react";
import { NSelect } from "@/components/primitives/NSelect";
import { SwitchRow } from "@/components/primitives/SwitchRow";
import { Button } from "@/components/primitives/Button";
import { buildTileUrl, createRoadmapTileConfig, type MapStyle } from "@/lib/geo/tiles";
import {
	BUILTIN_STYLE_KEYS,
	builtinStyleLabel,
	VECTOR_STYLE_KEYS,
	vectorStyleLabel,
} from "@/lib/geo/mapStyles";
import {
	MAP_EMBED_PREFS,
	MAP_TYPES,
	MAP_TYPE_LABELS,
	MARKER_STYLES,
	MARKER_STYLE_LABELS,
	type ClickMode,
	type MapEmbedPrefs,
} from "@/store/mapEmbedPrefs";
import { useLocalStorage } from "@/lib/hooks/useLocalStorage";
import type { MapSettings } from "@/bindings.gen";
import { mdiCogOutline } from "@mdi/js";
import type { MapTypeKey, SvCoverageType, MarkerStyle } from "@/types";
import { ColorPicker } from "@/components/primitives/ColorPicker";
import { useClickOutside } from "@/lib/hooks/useClickOutside";
import { useStableHandler } from "@/lib/hooks/useStableHandler";
import { Slider } from "@/components/primitives/Slider";
import { hexToRgb, rgbToHex, resolveSvColorHex } from "@/lib/util/color";
import { useMapSetting } from "@/store/useMapSetting";
import { formatDistance } from "@/lib/util/format";
import { useSetting } from "@/store/settings";
import { t } from "@/lib/i18n";
import { IconButton } from "@/components/primitives/IconButton";

export interface LayerConfig {
	prefs: MapEmbedPrefs;
	setPref: <K extends keyof MapEmbedPrefs>(k: K) => (v: MapEmbedPrefs[K]) => void;
	supportsLabels: boolean;
	supportsTerrain: boolean;
	// Google styler options (borders, hide POI, styles); off for vector basemaps.
	supportsStyling: boolean;
	customStyles: { name: string; style: MapStyle[] }[];
	onManageStyles: () => void;
}

function SearchRadiusSlider({
	value,
	onChange,
}: {
	value: number | null;
	onChange: (v: number | null) => void;
}) {
	const [dragging, setDragging] = useState<number | null>(null);
	const display = dragging ?? value ?? 50;
	useSetting("units");
	return (
		<label className="settings-popup__item settings-popup__select">
			{t("Min search radius:")}{" "}
			<Slider
				min={10}
				max={500}
				step={10}
				value={display}
				onInput={(e) => setDragging(Number((e.target as HTMLInputElement).value))}
				onChange={() => {}}
				onPointerUp={() => {
					if (dragging != null) {
						onChange(dragging === 50 ? null : dragging);
						setDragging(null);
					}
				}}
				format={formatDistance}
			/>
		</label>
	);
}

type BooleanKey<T> = { [K in keyof T]-?: NonNullable<T[K]> extends boolean ? K : never }[keyof T];
type BoundSwitchProps = Omit<ComponentProps<typeof SwitchRow>, "checked" | "onChange">;

/** A switch bound to one map view preference. */
function PrefSwitch({ pref, ...row }: { pref: BooleanKey<MapEmbedPrefs> } & BoundSwitchProps) {
	const [prefs, setPrefs] = useLocalStorage(MAP_EMBED_PREFS);
	return (
		<SwitchRow
			{...row}
			checked={prefs[pref]}
			onChange={(v) => setPrefs((p) => ({ ...p, [pref]: v }))}
		/>
	);
}

/** A switch bound to one setting of the open map. */
function MapSettingSwitch({
	setting,
	...row
}: { setting: BooleanKey<MapSettings> } & BoundSwitchProps) {
	const [value, setValue] = useMapSetting(setting, false);
	return <SwitchRow {...row} checked={value} onChange={setValue} />;
}

function SettingsPopup({ layerConfig: e }: { layerConfig: LayerConfig }) {
	const { prefs: p, setPref } = e;
	return (
		<div className="layer-config">
			{/* Layers */}
			<fieldset className="layer-config__group">
				<legend className="layer-config__header">
					{t("Layers")} <span className="layer-config__divider" />
				</legend>
				<PrefSwitch
					className="layer-config__item"
					pref="showTerrain"
					disabled={!e.supportsTerrain}
					label={t("Terrain")}
				/>
				<SwitchRow
					className="layer-config__item"
					checked
					disabled
					onChange={() => {}}
					label={t("Street View")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="showLabels"
					disabled={!e.supportsLabels}
					label={t("Labels")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="svPanoramas"
					label={t("Panoramas (requires close zoom)")}
				/>
			</fieldset>
			{/* Street View */}
			<fieldset className="layer-config__group">
				<legend className="layer-config__header">
					{t("Street\u00A0View")} <span className="layer-config__divider" />
				</legend>
				<div
					className="layer-config__item"
					style={{ display: "flex", justifyContent: "space-between" }}
				>
					<span>{t("Show lines:")}</span>
					<div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
						<div className="button-group">
							{[
								{ value: "official" as SvCoverageType, name: t("Official") },
								{ value: "unofficial" as SvCoverageType, name: t("Unofficial") },
								{ value: "default" as SvCoverageType, name: t("All") },
							].map((opt) => (
								<Button
									key={opt.value}
									className="button-group__button"
									aria-checked={p.svCoverageType === opt.value}
									onClick={() => setPref("svCoverageType")(opt.value)}
								>
									{opt.name}
								</Button>
							))}
						</div>
						<ColorPicker
							color={hexToRgb(resolveSvColorHex(p.svColor))}
							onChange={(c) => setPref("svColor")(rgbToHex(c))}
							ariaLabel={t("Coverage line color")}
						/>
					</div>
				</div>
				<SwitchRow
					className="layer-config__item"
					checked={p.svThickness === "high"}
					onChange={(v) => setPref("svThickness")(v ? "high" : "default")}
					label={t("Make the lines thinner")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="svBlobby"
					label={t("Use blobby layer while zoomed out")}
				/>
			</fieldset>
			{/* Settings */}
			<fieldset className="layer-config__group">
				<legend className="layer-config__header">
					{t("Settings")} <span className="layer-config__divider" />
				</legend>
				<PrefSwitch
					className="layer-config__item"
					pref="boldCountryBorders"
					disabled={!e.supportsStyling}
					label={t("Emphasise country borders")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="boldSubdivisionBorders"
					disabled={!e.supportsStyling}
					label={t("Emphasise subdivision borders")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="hideRoadLabels"
					disabled={!e.supportsStyling}
					label={t("Hide road labels")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="hidePoi"
					disabled={!e.supportsStyling}
					label={t("Hide points of interest")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="hideTransit"
					disabled={!e.supportsStyling}
					label={t("Hide transit")}
				/>
				<PrefSwitch
					className="layer-config__item"
					pref="hideHighways"
					disabled={!e.supportsStyling}
					label={t("Hide highways")}
				/>
			</fieldset>
			{/* Map style */}
			<fieldset className="layer-config__group">
				<legend className="layer-config__header">
					{t("Map\u00A0style")} <span className="layer-config__divider" />
				</legend>
				{p.mapType === "vector" ? (
					<div
						className="layer-config__item settings-popup__select"
						style={{ display: "flex", alignItems: "center", gap: 4 }}
					>
						{t("Style:")}{" "}
						<NSelect
							limited
							value={p.vectorStyleName}
							onChange={(ev) => setPref("vectorStyleName")(ev.target.value)}
							style={{ flex: 1 }}
						>
							{VECTOR_STYLE_KEYS.map((key) => (
								<option key={key} value={key}>
									{t(vectorStyleLabel(key))}
								</option>
							))}
						</NSelect>
					</div>
				) : (
					<div
						className="layer-config__item settings-popup__select"
						style={{ display: "flex", alignItems: "center", gap: 4 }}
					>
						{t("Style:")}{" "}
						<NSelect
							limited
							value={p.mapStyleName}
							disabled={!e.supportsStyling}
							onChange={(ev) => setPref("mapStyleName")(ev.target.value)}
							style={{ flex: 1 }}
						>
							{BUILTIN_STYLE_KEYS.map((key) => (
								<option key={key} value={key}>
									{t(builtinStyleLabel(key))}
								</option>
							))}
							{e.customStyles.map((s) => (
								<option key={s.name} value={s.name}>
									{s.name}
								</option>
							))}
						</NSelect>
						<IconButton
							className="icon-button--inline"
							icon={mdiCogOutline}
							size={18}
							label={t("Manage map styles")}
							onClick={(ev) => {
								ev.preventDefault();
								e.onManageStyles();
							}}
						/>
					</div>
				)}
			</fieldset>
		</div>
	);
}

const MAP_TYPE_PREVIEW_STATIC: Partial<Record<MapTypeKey, string>> = {
	satellite: "https://mts1.googleapis.com/vt?hl=en-US&lyrs=s&x=0&y=0&z=0",
	osm: "https://tile.openstreetmap.org/0/0/0.png",
	// Carto's raster tiles are watermarked without an API key; OpenFreeMap has no
	// raster style endpoint, so its Natural Earth layer stands in for the preview.
	vector: "https://tiles.openfreemap.org/natural_earth/ne2sr/0/0/0.png",
};

function BasemapSelector({
	previewUrls,
	selected,
	onSelect,
}: {
	previewUrls: Record<MapTypeKey, string>;
	selected: MapTypeKey;
	onSelect: (type: MapTypeKey) => void;
}) {
	return (
		<div className="map-type-control__basemap settings-popup__cap">
			{MAP_TYPES.map((type) => (
				<button
					key={type}
					type="button"
					className="map-type-control__button"
					data-state={selected === type ? "on" : "off"}
					onClick={() => onSelect(type)}
				>
					<div className="map-type-control__background">
						<img src={previewUrls[type]} alt="" draggable={false} />
					</div>
					<span>{t(MAP_TYPE_LABELS[type])}</span>
				</button>
			))}
		</div>
	);
}

function useCloseOnEscape(close: () => void, enabled: boolean) {
	const handler = useStableHandler(close);
	useEffect(() => {
		if (!enabled) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") handler();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [handler, enabled]);
}

export function MapTypeDropdown({ layerConfig }: { layerConfig: LayerConfig }) {
	const [isOpen, setIsOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const mapPreviewUrl = useMemo(() => buildTileUrl(createRoadmapTileConfig(), 0, 0, 0), []);

	useClickOutside(containerRef, () => setIsOpen(false), isOpen);
	useCloseOnEscape(() => setIsOpen(false), isOpen);

	const previewUrls: Record<MapTypeKey, string> = {
		map: mapPreviewUrl,
		satellite: MAP_TYPE_PREVIEW_STATIC.satellite!,
		osm: MAP_TYPE_PREVIEW_STATIC.osm!,
		vector: MAP_TYPE_PREVIEW_STATIC.vector!,
	};

	return (
		<div
			className="map-control map-type-control"
			ref={containerRef}
			style={{ position: "relative" }}
		>
			<button type="button" className="map-control__menu-button" onClick={() => setIsOpen(!isOpen)}>
				{t("Map style")}
			</button>
			{isOpen && (
				<div
					className="settings-popup settings-popup--capped popover-surface"
					style={{
						position: "absolute",
						top: "100%",
						left: 0,
						zIndex: 3,
						maxHeight: "calc(100vh - 80px)",
						overflowY: "auto",
					}}
				>
					<BasemapSelector
						previewUrls={previewUrls}
						selected={layerConfig.prefs.mapType}
						onSelect={(type) => layerConfig.setPref("mapType")(type)}
					/>
					<SettingsPopup layerConfig={layerConfig} />
				</div>
			)}
		</div>
	);
}

export function MapSettingsDropdown({
	prefs: p,
	setPref,
}: {
	prefs: MapEmbedPrefs;
	setPref: <K extends keyof MapEmbedPrefs>(k: K) => (v: MapEmbedPrefs[K]) => void;
}) {
	const [pointAlongRoad] = useMapSetting("pointAlongRoad");
	const [preferDirection, setPreferDirection] = useMapSetting("preferDirection");
	const [searchRadius, setSearchRadius] = useMapSetting("searchRadius");
	const [isOpen, setIsOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);

	useClickOutside(containerRef, () => setIsOpen(false), isOpen);
	useCloseOnEscape(() => setIsOpen(false), isOpen);

	return (
		<div
			className="map-control map-control--menu"
			ref={containerRef}
			style={{ position: "relative" }}
		>
			<button className="map-control__menu-button" onClick={() => setIsOpen(!isOpen)}>
				{t("Map settings")}
			</button>
			{isOpen && (
				<div
					className="settings-popup popover-surface"
					style={{
						position: "absolute",
						top: "100%",
						right: 0,
						zIndex: 3,
						maxHeight: "calc(100vh - 80px)",
						overflowY: "auto",
					}}
				>
					<fieldset className="fieldset">
						<legend className="fieldset__header">
							{t("Selecting new locations")} <span className="fieldset__divider" />
						</legend>
						<MapSettingSwitch
							setting="pointAlongRoad"
							label={t("Point view along the road by default")}
						/>
						{pointAlongRoad && (
							<label className="settings-popup__item settings-popup__select">
								{t("Direction:")}{" "}
								<NSelect
									compact
									value={preferDirection ?? ""}
									onChange={(e) => setPreferDirection(e.target.value || null)}
								>
									<option value="">{t("None")}</option>
									<option value="forwards">{t("Forwards")}</option>
									<option value="backwards">{t("Backwards")}</option>
									<option value="north">{t("Most Northern")}</option>
									<option value="east">{t("Most Eastern")}</option>
									<option value="south">{t("Most Southern")}</option>
									<option value="west">{t("Most Western")}</option>
									<option value="random">{t("Random")}</option>
								</NSelect>
							</label>
						)}
						<MapSettingSwitch
							setting="preferOfficial"
							label={t("Prefer official coverage over unofficial")}
						/>
						<MapSettingSwitch
							setting="preferHigherQuality"
							label={t("Prefer higher quality over newer images")}
						/>
						<MapSettingSwitch setting="onlyOfficial" label={t("Disallow unofficial coverage")} />
						<MapSettingSwitch
							setting="defaultPanoId"
							label={t("Use Pano ID locations by default")}
						/>
						<SearchRadiusSlider value={searchRadius} onChange={setSearchRadius} />
					</fieldset>
					<fieldset className="fieldset">
						<legend className="fieldset__header">
							{t("Map behaviour")} <span className="fieldset__divider" />
						</legend>
						<PrefSwitch
							pref="showPreviews"
							label={t("Show location previews when hovering the map")}
						/>
						<label className="settings-popup__item settings-popup__select">
							{t("Click behavior:")}{" "}
							<NSelect
								compact
								value={p.clickMode}
								onChange={(e) => setPref("clickMode")(e.target.value as ClickMode)}
							>
								<option value="default">{t("Create location")}</option>
								<option value="selectOnly">{t("Select only")}</option>
								<option value="nearest">{t("Select nearest location")}</option>
							</NSelect>
						</label>
					</fieldset>
					<fieldset className="fieldset">
						<legend className="fieldset__header">
							{t("Display")} <span className="fieldset__divider" />
						</legend>
						<label className="settings-popup__item settings-popup__select">
							{t("Marker style:")}{" "}
							<NSelect
								compact
								value={p.markerStyle}
								onChange={(e) => setPref("markerStyle")(e.target.value as MarkerStyle)}
							>
								{MARKER_STYLES.map((style) => (
									<option key={style} value={style}>
										{t(MARKER_STYLE_LABELS[style])}
									</option>
								))}
							</NSelect>
						</label>
						<label className="settings-popup__item">
							{t("Marker size:")}{" "}
							<Slider
								min={0.5}
								max={3}
								step={0.25}
								value={p.markerSize}
								onChange={(e) => setPref("markerSize")(Number(e.target.value))}
							/>
						</label>
						<PrefSwitch pref="showPerfectScoreCircle" label={t("Display 5K radius")} />
						<PrefSwitch
							pref="showSearchRadiusCursor"
							label={t("Show click search radius at cursor")}
						/>
					</fieldset>
				</div>
			)}
		</div>
	);
}

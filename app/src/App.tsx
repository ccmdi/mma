import { useState, useEffect } from "react";
import type { ComponentType, CSSProperties } from "react";
import { Maps } from "@/store/maps";
import { Store } from "@/store/store";
import { appWindow, closeAndDestroy, hasWindowHost } from "@/lib/window";
import { isWeb } from "@/lib/util/util";
import {
	useTargetMapId,
	useManualChapter,
	closeManual,
	gotoManualChapter,
	leaveToList,
	openManual,
} from "@/store/router";
import { MapList, BulkActions } from "@/components/map-list/MapList";
import { SettingsPage, UnreadReplyDot } from "@/components/dialogs/SettingsPage";
import { PluginMarketplace } from "@/components/dialogs/PluginMarketplace";
import { Dialog, DialogContent, type DialogProps } from "@/components/primitives/Dialog";
import { useHotkey } from "@/lib/hooks/useHotkey";
import { useBinding } from "@/lib/util/hotkeys";
import { useSetting, useSettings, setSetting, CSS_VAR_SETTINGS } from "@/store/settings";
import { useLocalStorage, persisted } from "@/lib/hooks/useLocalStorage";
import { MAP_EMBED_PREFS } from "@/store/mapEmbedPrefs";
import { applyAccentColor, resolveSvColorHex } from "@/lib/util/color";
import { Icon, mdiDiscord } from "@/components/primitives/Icon";
import { IconButton } from "@/components/primitives/IconButton";
import { open as openExternal } from "@tauri-apps/plugin-shell";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { mdiCog, mdiPuzzle, mdiClose, mdiBookOpenPageVariantOutline, mdiMapOutline } from "@mdi/js";
import { ToastContainer } from "@/components/primitives/Toast";
import { JobTray, JobExitDialog } from "@/components/primitives/JobTray";
import { TooltipProvider } from "@/components/primitives/Tooltip";
import { ErrorScreen } from "@/components/primitives/ErrorScreen";
import { Database } from "@/lib/database";
import { useUpdateState, dismissUpdate, describeUpdate } from "@/lib/util/updateCheck";
import { PrereleasePill } from "@/components/primitives/PrereleasePill";
import { APP_NAME } from "@/lib/util/format";
import { appVersion } from "@/lib/version";
import { useDiscordPresence } from "@/lib/discord/presence";
import { initRemoteHost } from "@/lib/remote/host";
import { cmd } from "@/lib/commands";
import { log } from "@/lib/util/log";
import "@/plugins";
import { PluginButtons, PluginModal, PluginSlot } from "@/plugins/PluginPanels";
import { t } from "@/lib/i18n";
import { ReportDialog } from "@/components/dialogs/ReportDialog";
import { ReportThread } from "@/components/dialogs/ReportThread";
import { CollapseHistory } from "@/components/dialogs/CollapseHistory";
import { useDialog, useDialogState } from "@/store/dialogBus";
import { Button } from "@/components/primitives/Button";

// Dynamic import (deck.gl/luma.gl out of the initial bundle) WITHOUT React.lazy/Suspense —
// a Suspense boundary makes React 19 render the editor in a low-priority lane (~260ms/open).
// We preload the chunk in the background and render it as a plain component in the urgent lane.
const mapEditorModule = import("@/components/editor/MapEditor");

const manualModules = Promise.all([
	import("@/components/manual/Manual"),
	import("@/components/manual/ManualSearch"),
]);

const DISCORD_URL = "https://discord.gg/4wPNJTuzD8";
const BLANK_STYLE: CSSProperties = { position: "fixed", inset: 0, background: "var(--surface-0)" };
const Blank = () => <div style={BLANK_STYLE} />;

// The URL is the role authority — `targetMapId` picks editor vs list on BOTH Tauri and web.
// The window label only adds Tauri's "close my window when I back out" behavior.
export default function App() {
	const targetMapId = useTargetMapId();
	const manualOpen = useManualChapter() !== null;
	const closing = appWindow.type === "editor" && !targetMapId;

	useSelfDestruct(closing);
	useCustomCss();
	useCssVarSettings();
	useDiscordPresence();
	useRemoteApi();

	return (
		<TooltipProvider>
			{closing ? (
				<Blank />
			) : !Database.ready() ? (
				<ErrorScreen message={Database.failure() ?? ""} />
			) : targetMapId ? (
				<EditorRoot />
			) : (
				!manualOpen && (
					<div className="page-scroll">
						<MapList />
					</div>
				)
			)}
			{!closing && <AppChrome />}
			{!closing && <PluginSlot slot="layer" />}
			{!closing && <PluginModal />}
			<AccentSync />
			<ToastContainer />
		</TooltipProvider>
	);
}

/** Editor window content: the map data + the lazily-loaded editor chunk, with a blank
 *  placeholder while either is still resolving. */
function EditorRoot() {
	const map = Store.use((s) => s.map);
	const openError = Store.use((s) => s.openError);
	const [MapEditor, setMapEditor] = useState<ComponentType | null>(null);
	useEffect(() => {
		void mapEditorModule.then((m) => setMapEditor(() => m.MapEditor));
	}, []);
	if (openError) return <ErrorScreen message={openError} onBack={() => void leaveToList()} />;
	if (!map || !MapEditor) return <Blank />;
	return <MapEditor />;
}

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/** The next app zoom step above (1) or below (-1) the current factor, or the factor itself at either end. */
function zoomStep(current: number, dir: 1 | -1): number {
	const next =
		dir > 0
			? ZOOM_STEPS.find((z) => z > current + 1e-6)
			: ZOOM_STEPS.findLast((z) => z < current - 1e-6);
	return next ?? current;
}

function AppZoom() {
	const appZoom = useSetting("appZoom");
	useEffect(() => {
		if (hasWindowHost) void getCurrentWebview().setZoom(appZoom);
	}, [appZoom]);
	const zoomKeys = { enableInInputs: true };
	useHotkey(useBinding("zoomAppIn"), () => setSetting("appZoom", zoomStep(appZoom, 1)), zoomKeys);
	useHotkey(useBinding("zoomAppOut"), () => setSetting("appZoom", zoomStep(appZoom, -1)), zoomKeys);
	useHotkey(useBinding("resetAppZoom"), () => setSetting("appZoom", 1), zoomKeys);
	return null;
}

/** Floating UI shared by both window roles: settings/plugins gears, update pill, and the
 *  app-level dialogs. Hidden by App while a window is self-destructing. */
function AppChrome() {
	const map = Store.use((s) => s.map);
	const isMapList = !useTargetMapId();
	const manualChapter = useManualChapter();

	const update = useUpdateState();
	const updateView = describeUpdate(update);
	const [showStats, setShowStats] = useState(false);

	const [Stats, setStats] = useState<
		typeof import("@/components/dialogs/StatsForNerds").StatsForNerds | null
	>(null);
	useEffect(() => {
		if (!showStats || Stats) return;
		void import("@/components/dialogs/StatsForNerds").then((m) => setStats(() => m.StatsForNerds));
	}, [showStats, Stats]);
	const [showSettings, setShowSettings] = useState(false);
	const [feedbackOpen, setFeedbackOpen] = useDialogState("feedback");
	const [collapseOpen, setCollapseOpen] = useDialogState("collapse-history");
	const [reportThread, setReportThread] = useState<number | null>(null);
	useDialog("report-thread", setReportThread);
	const [showPlugins, setShowPlugins] = useState(false);
	const [manualSearchOpen, setManualSearchOpen] = useState(false);

	const [manual, setManual] = useState<{
		Manual: typeof import("@/components/manual/Manual").Manual;
		Search: typeof import("@/components/manual/ManualSearch").ManualSearch;
	} | null>(null);
	useEffect(() => {
		void manualModules.then(([m, search]) =>
			setManual({ Manual: m.Manual, Search: search.ManualSearch }),
		);
	}, []);

	useHotkey(useBinding("toggleStats"), () => setShowStats((s) => !s));
	useHotkey(useBinding("openManualSearch"), () => setManualSearchOpen((v) => !v));
	useHotkey(useBinding("toggleSettings"), () => setShowSettings((v) => !v));
	useHotkey(useBinding("togglePlugins"), () => setShowPlugins((v) => !v));
	useHotkey(useBinding("closeMap"), () => {
		if (map) void leaveToList();
	});

	const [welcomeSeen, setWelcomeSeen] = useLocalStorage(WELCOME_SEEN);
	const fullscreenMap = useSetting("fullscreenMap");

	return (
		<>
			{!isWeb() && <AppZoom />}
			{isMapList && !showSettings && !showPlugins && (
				<div className="bottom-bar bottom-bar--left popover-surface">
					<IconButton
						icon={mdiDiscord}
						size={18}
						label={t("Join the Discord")}
						onClick={() => void openExternal(DISCORD_URL)}
					/>
					<IconButton
						icon={mdiBookOpenPageVariantOutline}
						size={18}
						label={t("Manual")}
						onClick={() => openManual()}
					/>
					{Database.ready() && (
						<>
							<IconButton
								icon={mdiMapOutline}
								size={18}
								label={t("Scratch map")}
								onClick={() => void Maps.openScratch()}
							/>
							<PluginButtons mapList />
						</>
					)}
				</div>
			)}
			<WelcomeDialog
				open={isMapList && !welcomeSeen}
				onOpenChange={(open) => !open && setWelcomeSeen(true)}
			/>
			{!showSettings && !showPlugins && !(map && fullscreenMap) && (
				<div className="bottom-bar popover-surface">
					<JobTray />
					{update.version &&
						!update.dismissed &&
						(updateView.pending || update.phase === "error") && (
							<div className="update-pill popover-surface" title={updateView.status}>
								{update.phase === "downloading" ? (
									<span className="update-pill__label">
										{updateView.status} <span className="mono">{update.percent}%</span>
									</span>
								) : (
									updateView.action && (
										<button
											className="update-pill__label"
											onClick={() => void updateView.action?.run()}
										>
											v{update.version} - {updateView.action.label}
										</button>
									)
								)}
								{update.phase === "available" && update.prerelease && <PrereleasePill />}
								{(update.phase === "available" || update.phase === "error") && (
									<IconButton
										className="update-pill__dismiss"
										icon={mdiClose}
										size={14}
										label={t("Dismiss")}
										onClick={dismissUpdate}
									/>
								)}
							</div>
						)}
					{Database.ready() && isMapList && <BulkActions />}
					{Database.ready() && (
						<IconButton
							icon={mdiPuzzle}
							size={18}
							label={t("Plugins")}
							onClick={() => setShowPlugins(true)}
						/>
					)}
					<IconButton
						icon={mdiCog}
						size={18}
						label={t("Settings")}
						onClick={() => setShowSettings(true)}
					>
						<UnreadReplyDot />
					</IconButton>
				</div>
			)}
			<JobExitDialog />
			{showStats && Stats && <Stats open onOpenChange={setShowStats} />}
			<SettingsPage open={showSettings} onOpenChange={setShowSettings} />
			{feedbackOpen && <ReportDialog open onOpenChange={setFeedbackOpen} />}
			{collapseOpen && <CollapseHistory open onOpenChange={setCollapseOpen} />}
			{reportThread !== null && (
				<ReportThread
					key={reportThread}
					number={reportThread}
					open
					onOpenChange={(open) => !open && setReportThread(null)}
				/>
			)}
			<PluginMarketplace open={showPlugins} onOpenChange={setShowPlugins} />
			{manual && manualSearchOpen && (
				<manual.Search open={manualSearchOpen} onOpenChange={setManualSearchOpen} />
			)}
			{manual && manualChapter !== null && (
				<manual.Manual
					chapterId={manualChapter}
					onNavigate={gotoManualChapter}
					onClose={closeManual}
				/>
			)}
		</>
	);
}

function useSelfDestruct(closing: boolean) {
	useEffect(() => {
		if (!closing) return;
		void closeAndDestroy();
	}, [closing]);
}

/** Start/stop the local MMA REST transport with its setting, and host incoming
 *  calls in this window. Setting a key is idempotent across windows (re-keys if running). */
function useRemoteApi() {
	const enabled = useSetting("remoteApi");
	const key = useSetting("remoteApiKey");
	useEffect(() => initRemoteHost(), []);
	useEffect(() => {
		cmd.remoteApiSet(enabled && key ? key : null).catch((e) => log.warn(`[remote-api] ${e}`));
	}, [enabled, key]);
}

/** Mirror the CSS-var-backed app settings (see `CSS_VAR_SETTINGS`) onto `:root`. */
function useCssVarSettings() {
	const settings = useSettings();
	useEffect(() => {
		for (const [cssVar, value] of CSS_VAR_SETTINGS) {
			document.documentElement.style.setProperty(cssVar, value(settings));
		}
	}, [settings]);
}

/** Renders nothing. The accent follows the SV coverage line color; this isolates
 *  the mapEmbedPrefs subscription so pref churn (opacity slider drags write prefs
 *  per tick) re-renders only this component, never the App tree. */
function AccentSync() {
	const [prefs] = useLocalStorage(MAP_EMBED_PREFS);
	useEffect(() => {
		applyAccentColor(resolveSvColorHex(prefs.svColor));
	}, [prefs.svColor]);
	return null;
}

function useCustomCss() {
	const customCss = useSetting("customCss");
	useEffect(() => {
		let el = document.getElementById("mma-custom-css") as HTMLStyleElement | null;
		if (!el) {
			el = document.createElement("style");
			el.id = "mma-custom-css";
			document.head.appendChild(el);
		}
		el.textContent = customCss;
		return () => {
			el!.textContent = "";
		};
	}, [customCss]);
}

const WELCOME_SEEN = persisted("welcomeSeen", false);

function WelcomeDialog({ open, onOpenChange }: DialogProps) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={t("Welcome to {app}", { app: APP_NAME })}
				className="welcome-dialog"
				size="sm"
			>
				<div className="welcome-dialog__hero">
					<img src="/icon-1024.png" alt="" width={80} height={80} draggable={false} />
					<div className="welcome-dialog__name">{APP_NAME}</div>
					<div className="welcome-dialog__version">v{appVersion() ?? "dev"}</div>
				</div>
				<div className="welcome-dialog__links">
					<button
						type="button"
						className="welcome-dialog__link"
						onClick={() => {
							onOpenChange(false);
							openManual();
						}}
					>
						<Icon path={mdiBookOpenPageVariantOutline} />
						<span>
							<strong>{t("Read the manual")}</strong>
							<small>
								{t("Every feature, explained. A recommended read and reference point.")}
							</small>
						</span>
					</button>
					<a
						className="welcome-dialog__link"
						href={DISCORD_URL}
						target="_blank"
						rel="noopener noreferrer"
					>
						<Icon path={mdiDiscord} />
						<span>
							<strong>{t("Join the Discord")}</strong>
							<small>{t("Questions, feedback, and release news.")}</small>
						</span>
					</a>
				</div>
				<Button
					variant="primary"
					className="welcome-dialog__cta"
					onClick={() => onOpenChange(false)}
				>
					{t("Got it")}
				</Button>
			</DialogContent>
		</Dialog>
	);
}

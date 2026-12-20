import React, { useState, useMemo, useRef, useCallback, useEffect } from "react";
import { Maps, type MapBadge } from "@/store/maps";
import { NSelect } from "@/components/primitives/NSelect";
import { useItemDrag } from "@/lib/hooks/useItemDrag";
import { Checkbox } from "@/components/primitives/Checkbox";
import { Notice } from "@/components/primitives/Hint";
import { openWindow } from "@/lib/window";
import { log } from "@/lib/util/log";
import { cmpVersion } from "@/lib/util/util";
import { setInputValue } from "@/lib/util/dom";
import { appVersion } from "@/lib/version";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openDialog as openAppDialog } from "@/store/dialogBus";
import { cmd } from "@/lib/commands";
import { mmaBufUrl } from "@/lib/util/util";
import { mapDataFilters } from "@/lib/util/tauri";
import { downloadBlob } from "@/lib/util/download";
import { Collapsible } from "@base-ui-components/react/collapsible";
import {
	ConfirmDialog,
	Dialog,
	DialogActions,
	DialogContent,
	PromptDialog,
	type DialogProps,
} from "@/components/primitives/Dialog";
import { Icon } from "@/components/primitives/Icon";
import { DiffCounts } from "@/components/primitives/DiffCounts";
import { IconButton } from "@/components/primitives/IconButton";
import { DeleteMapDialog, MapSettingsForm } from "@/components/dialogs/MapSettingsForm";
import {
	mdiChevronDown,
	mdiChevronRight,
	mdiPencil,
	mdiFolder,
	mdiContentCopy,
	mdiDelete,
	mdiPlus,
	mdiTextSearch,
	mdiFolderRemove,
	mdiImport,
	mdiExport,
} from "@mdi/js";
import clsx from "clsx";
import type { SortMode } from "@/types";
import { events, type MapMeta } from "@/bindings.gen";
import { errText, fmt, relativeTime, shortDateFmt } from "@/lib/util/format";
import { useLocalStorage } from "@/lib/hooks/useLocalStorage";
import { useSetting, type MapListField } from "@/store/settings";
import { labelColor, textColorFor } from "@/lib/util/color";
import { toast } from "@/lib/util/toast";
import { registerJob } from "@/lib/jobs";
import { applyMapFilter, buildMapTree, toggleLabelInQuery, type MapFolderNode } from "./mapQuery";
import { isAtOrUnder, leafSegment, normalizePath, rebasePath } from "@/lib/util/paths";
import { t, msg } from "@/lib/i18n";
import { Trans } from "@/components/primitives/Trans";
import { UnreadReplyDot } from "@/components/dialogs/SettingsPage";
import { Pill } from "@/components/primitives/Pill";
import { PrereleasePill } from "@/components/primitives/PrereleasePill";
import { fetchReleases, type Release } from "@/lib/util/updateCheck";
import { useAsync } from "@/lib/hooks/useAsync";
import { Markdown } from "@/lib/util/markdown";
import { Button } from "@/components/primitives/Button";
import { SearchInput } from "@/components/primitives/SearchInput";

// One character cell of the version readout. When its character changes it rolls
// the old one out and the new one in, like a safe dial. Digits roll by value
// (higher rolls up, lower rolls down); other characters default to rolling up.
function RollChar({ ch }: { ch: string }) {
	const prevRef = useRef(ch);
	const [state, setState] = useState<{ cur: string; out: string | null; dir: "up" | "down" }>({
		cur: ch,
		out: null,
		dir: "up",
	});

	useEffect(() => {
		const from = prevRef.current;
		if (ch === from) return;
		prevRef.current = ch;
		const dir =
			/\d/.test(ch) && /\d/.test(from) ? (Number(ch) > Number(from) ? "up" : "down") : "up";
		setState({ cur: ch, out: from, dir });
		const t = setTimeout(() => setState((s) => ({ ...s, out: null })), 280);
		return () => clearTimeout(t);
	}, [ch]);

	const rolling = state.out !== null;
	return (
		<span className="roll-cell">
			<span
				key={`in-${state.cur}`}
				className={clsx("roll-char", rolling && `roll-enter-${state.dir}`)}
			>
				{state.cur}
			</span>
			{rolling && (
				<span
					key={`out-${state.out}`}
					className={clsx("roll-char roll-char--out", `roll-exit-${state.dir}`)}
				>
					{state.out}
				</span>
			)}
		</span>
	);
}

function WhatsNew() {
	const fetched = useAsync(() => fetchReleases(), []);
	const releases = fetched.ok();
	const failed = fetched.status !== "loading" && !releases;
	const [activeTag, setActiveTag] = useState<string | null>(null);
	const historyRef = useRef<HTMLDivElement>(null);

	// Track which release is at the top of the scroll viewport.
	const onScroll = () => {
		const container = historyRef.current;
		if (!container) return;
		const cTop = container.getBoundingClientRect().top;
		let current: string | null = null;
		for (const r of container.querySelectorAll<HTMLElement>(".updates__release")) {
			if (r.getBoundingClientRect().top - cTop <= 8) current = r.dataset.tag ?? null;
			else break;
		}
		setActiveTag(current);
	};

	if (failed) return null;

	const shown = releases?.find((r) => r.tag === activeTag) ?? releases?.[0] ?? null;
	const installed = appVersion();
	const notInstalled = (r: Release) => (installed ? cmpVersion(r.version, installed) > 0 : false);

	return (
		<li className="updates__item updates__item--new">
			<span className="updates__circle" />
			<time className="updates__time">
				{t("What's new")}
				{shown && (
					<>
						<span className="updates__version-sep">·</span>
						<span className="updates__version-roll">
							{[...shown.tag].map((c, i) => (
								<RollChar key={i} ch={c} />
							))}
						</span>
						{shown.prerelease && <PrereleasePill />}
					</>
				)}
			</time>
			<div className={clsx("updates__skeleton", releases && "updates__skeleton--hidden")}>
				<span className="skeleton" />
				<span className="skeleton" />
				<span className="skeleton" />
			</div>
			<div className={clsx("updates__notes", releases && "updates__notes--open")}>
				<div>
					<div className="updates__history" ref={historyRef} onScroll={onScroll}>
						{releases?.map((r, i) => (
							<div
								key={r.tag}
								className={clsx(
									"updates__release",
									notInstalled(r) && "updates__release--unreleased",
								)}
								data-tag={r.tag}
							>
								{i > 0 && (
									<time className="updates__release-tag">
										{r.tag}
										{r.publishedAt && ` - ${shortDateFmt.format(new Date(r.publishedAt))}`}
										{r.prerelease && <PrereleasePill />}
									</time>
								)}
								<Markdown source={r.body} />
							</div>
						))}
					</div>
				</div>
			</div>
		</li>
	);
}

// --- Drag types ---

type DragItem =
	| { kind: "map"; id: string; folder: string | null; name: string }
	| { kind: "folder"; path: string; parent: string | null; name: string };

// false = no target, null = root, string = folder path
type DropTarget = string | null | false;

function hitTestDropTarget(x: number, y: number): DropTarget {
	const els = document.elementsFromPoint(x, y);
	for (const el of els) {
		if (el instanceof HTMLElement && el.dataset.dropFolder !== undefined) {
			const raw = el.dataset.dropFolder;
			return raw === "" ? null : raw;
		}
	}
	return false;
}

function canDropItem(item: DragItem, target: DropTarget): target is string | null {
	if (target === false) return false;
	if (item.kind === "map") return target !== item.folder;
	if (target === item.parent) return false;
	return target === null || !isAtOrUnder(target, item.path);
}

// --- Subcomponents ---

function RenameFolderDialog({
	open,
	onOpenChange,
	name,
	onRename,
}: DialogProps & { name: string; onRename: (from: string, to: string) => void }) {
	const [value, setValue] = useState(name);
	const to = normalizePath(value);
	return (
		<PromptDialog
			open={open}
			onOpenChange={onOpenChange}
			title={t("Rename folder")}
			value={value}
			onChange={(v) => setValue(v.slice(0, 100))}
			canSubmit={to.length > 0}
			submitLabel={t("Save")}
			onSubmit={() => {
				if (!to || to === name) {
					onOpenChange(false);
					return;
				}
				onRename(name, to);
				void Maps.renameFolder(name, to).finally(() => onOpenChange(false));
			}}
		/>
	);
}

interface MapAction {
	type: "edit" | "delete";
	id: string;
	name: string;
}

const NO_BADGES: MapBadge[] = [];

function MapBadges({ badges }: { badges: MapBadge[] }) {
	if (badges.length === 0) return null;
	return (
		<span className="map-list__badges">
			{badges.map((b) => (
				<span key={b.key} title={b.title}>
					{"icon" in b ? <Icon path={b.icon} size={14} /> : <DiffCounts {...b.diff} hideZero />}
				</span>
			))}
		</span>
	);
}

const FIELD_RENDERERS: Record<MapListField, (meta: MapMeta) => React.ReactNode> = {
	locationCount: (meta) => (
		<>{t({ one: "{n} location", other: "{n} locations" }, { n: meta.locationCount })}</>
	),
	lastOpened: (meta) =>
		meta.lastOpenedAt ? <>{t("opened {when}", { when: relativeTime(meta.lastOpenedAt) })}</> : null,
	created: (meta) => <>{shortDateFmt.format(new Date(meta.createdAt))}</>,
};

const MapEntry = React.memo(function MapEntry({
	meta,
	isDragging,
	onDragStart,
	onAction,
	onLabelClick,
	fields,
	badges,
}: {
	meta: MapMeta;
	isDragging: boolean;
	onDragStart: (e: React.MouseEvent, item: DragItem) => void;
	onAction: (action: MapAction) => void;
	onLabelClick: (label: string) => void;
	fields: MapListField[];
	badges: MapBadge[];
}) {
	const labelColors = useSetting("labelColors");
	const draggedRef = useRef(false);
	if (isDragging) draggedRef.current = true;
	const metaParts: React.ReactNode[] = [];
	for (const f of fields) {
		const node = FIELD_RENDERERS[f](meta);
		if (node) metaParts.push(<React.Fragment key={f}>{node}</React.Fragment>);
	}

	return (
		<li
			className={isDragging ? "map-list__map is-dragging" : "map-list__map"}
			style={isDragging ? { opacity: 0.4 } : undefined}
			data-filter-name={meta.name.toLowerCase()}
			data-filter-labels={meta.labels.join("\n")}
		>
			<a
				href="#"
				className="map-link"
				onMouseDown={(e) => {
					draggedRef.current = false;
					onDragStart(e, {
						kind: "map",
						id: meta.id,
						folder: meta.folder,
						name: meta.name || "(unnamed)",
					});
				}}
				onClick={(e) => {
					e.preventDefault();
					if (draggedRef.current) {
						draggedRef.current = false;
						return;
					}
					void openWindow({ type: "editor", mapId: meta.id }, meta.name);
				}}
			>
				{meta.name || t("(unnamed)")}
			</a>
			<MapBadges badges={badges} />
			{metaParts.length > 0 && (
				<span className="map-list__meta">
					{metaParts.map((part, i) => (
						<React.Fragment key={i}>
							{i > 0 && " · "}
							{part}
						</React.Fragment>
					))}
				</span>
			)}
			{meta.labels.map((l) => {
				const hex = labelColor(l, labelColors);
				return (
					<span
						key={l}
						className="map-label map-label--inline"
						style={{ backgroundColor: hex, color: textColorFor(hex), cursor: "pointer" }}
						title={t("Filter by this label")}
						onClick={() => onLabelClick(l)}
					>
						{l}
					</span>
				);
			})}
			<IconButton
				className="map-list__edit"
				icon={mdiPencil}
				label={t("Edit map")}
				reveal
				onClick={() => onAction({ type: "edit", id: meta.id, name: meta.name })}
			/>
			<IconButton
				className="map-list__edit"
				icon={mdiContentCopy}
				label={t("Duplicate map")}
				reveal
				onClick={() =>
					void Maps.duplicate(meta.id, Maps.copyName(meta.name)).catch((e: unknown) =>
						toast(t("Could not save a copy: {error}", { error: errText(e) })),
					)
				}
			/>
			<IconButton
				className="map-list__edit"
				icon={mdiDelete}
				label={t("Delete map")}
				reveal
				onClick={() => onAction({ type: "delete", id: meta.id, name: meta.name })}
			/>
		</li>
	);
});

interface FolderAction {
	type: "rename-folder" | "delete-folder";
	name: string;
	mapCount: number;
}

const FolderEntry = React.memo(function FolderEntry({
	node,
	dragItem,
	onDragStart,
	onMapAction,
	onFolderAction,
	onLabelClick,
	fields,
	badges,
	searching,
}: {
	node: MapFolderNode;
	dragItem: DragItem | null;
	onDragStart: (e: React.MouseEvent, item: DragItem) => void;
	onMapAction: (action: MapAction) => void;
	onFolderAction: (action: FolderAction) => void;
	onLabelClick: (label: string) => void;
	fields: MapListField[];
	badges: Map<string, MapBadge[]>;
	searching: boolean;
}) {
	const { fullPath, segment, parentPath, children, maps, mapCount, locationCount } = node;
	const triggerId = `folder:${fullPath}-trig`;
	const draggedRef = useRef(false);
	const [collapsed, setCollapsed] = useLocalStorage<string[]>("collapsedFolders", []);
	// A search reaches into closed folders: the entries have to be mounted for the filter to
	// find them, and a folder with no match is hidden wholesale below.
	const open = searching || !collapsed.includes(fullPath);
	const setOpen = (v: boolean) => {
		if (searching) return;
		setCollapsed((prev) => (v ? prev.filter((f) => f !== fullPath) : [...prev, fullPath]));
	};
	const isDragging = dragItem?.kind === "folder" && dragItem.path === fullPath;
	if (isDragging) draggedRef.current = true;

	return (
		<Collapsible.Root
			open={open}
			onOpenChange={setOpen}
			render={
				<li
					className={clsx("map-folder", isDragging && "is-dragging")}
					style={isDragging ? { opacity: 0.4 } : undefined}
					data-drop-folder={fullPath}
					data-filter-folder
				/>
			}
		>
			<div
				onMouseDown={(e) => {
					draggedRef.current = false;
					if ((e.target as HTMLElement).closest("button")) return;
					onDragStart(e, {
						kind: "folder",
						path: fullPath,
						parent: parentPath || null,
						name: segment,
					});
				}}
				onClickCapture={(e) => {
					if (draggedRef.current) {
						draggedRef.current = false;
						e.preventDefault();
						e.stopPropagation();
					}
				}}
			>
				<Collapsible.Trigger
					id={triggerId}
					render={
						<IconButton
							icon={open ? mdiChevronDown : mdiChevronRight}
							label={t("Open or close folder")}
							tooltip={false}
						/>
					}
				/>
				<label htmlFor={triggerId}>
					<strong>{segment}</strong>
					<span className="map-list__folder-count">
						{" "}
						·{" "}
						{t("{maps} maps · {locations} locations", {
							maps: fmt.format(mapCount),
							locations: fmt.format(locationCount),
						})}
					</span>
				</label>
				<IconButton
					className="map-list__edit"
					icon={mdiPencil}
					label={t("Rename folder")}
					reveal
					onClick={() => onFolderAction({ type: "rename-folder", name: fullPath, mapCount })}
				/>
				<IconButton
					className="map-list__edit"
					icon={mdiFolderRemove}
					label={t("Delete folder")}
					reveal
					onClick={() => onFolderAction({ type: "delete-folder", name: fullPath, mapCount })}
				/>
			</div>
			<Collapsible.Panel render={<ul className="map-sublist" />}>
				{children.map((child) => (
					<FolderEntry
						key={child.fullPath}
						node={child}
						dragItem={dragItem}
						onDragStart={onDragStart}
						onMapAction={onMapAction}
						onFolderAction={onFolderAction}
						onLabelClick={onLabelClick}
						fields={fields}
						badges={badges}
						searching={searching}
					/>
				))}
				{maps.map((m) => (
					<MapEntry
						key={m.id}
						meta={m}
						isDragging={dragItem?.kind === "map" && dragItem.id === m.id}
						onDragStart={onDragStart}
						onAction={onMapAction}
						onLabelClick={onLabelClick}
						fields={fields}
						badges={badges.get(m.id) ?? NO_BADGES}
					/>
				))}
			</Collapsible.Panel>
		</Collapsible.Root>
	);
});

// --- Bulk import/export ---

interface ImportEntry {
	name: string;
	folder: string | null;
	locationCount: number;
	tagCount: number;
	isDuplicate: boolean;
	selected: boolean;
	srcPath: string;
	localIndex: number;
}

interface ImportPreview {
	entries: ImportEntry[];
	warnings: string[];
}

async function applyFolderFiles(paths: string[], maps: MapMeta[]) {
	const byName = new Map(maps.map((m) => [m.name, m]));
	let applied = 0;
	let skipped = 0;

	for (const path of paths) {
		let mapping: Record<string, string>;
		try {
			mapping = JSON.parse(await (await fetch(mmaBufUrl(path))).text());
		} catch (e) {
			log.error("[folder import] failed to read", path, e);
			continue;
		}
		for (const [mapName, folder] of Object.entries(mapping)) {
			const map = byName.get(mapName);
			if (!map) {
				skipped++;
				continue;
			}
			if (map.folder === folder) continue;
			await Maps.moveToFolder(map.id, folder);
			applied++;
		}
	}

	const parts = [];
	if (applied > 0)
		parts.push(
			t(
				{ one: "{n} map assigned to folders", other: "{n} maps assigned to folders" },
				{ n: applied },
			),
		);
	if (skipped > 0) parts.push(t("{n} not found locally", { n: skipped }));
	if (parts.length > 0) toast(parts.join(", "));
}

function ImportPreviewModal({
	open,
	onOpenChange,
	preview,
	onConfirm,
}: DialogProps & {
	preview: ImportPreview;
	onConfirm: (selectedIndices: number[]) => void;
}) {
	const [entries, setEntries] = useState(preview.entries);
	const selectedCount = entries.filter((e) => e.selected).length;
	const totalLocs = entries.reduce((a, e) => a + (e.selected ? e.locationCount : 0), 0);

	const toggle = (i: number) => {
		setEntries((prev) => prev.map((e, idx) => (idx === i ? { ...e, selected: !e.selected } : e)));
	};

	const selectAll = () => setEntries((prev) => prev.map((e) => ({ ...e, selected: true })));
	const selectNone = () => setEntries((prev) => prev.map((e) => ({ ...e, selected: false })));
	const selectNew = () =>
		setEntries((prev) => prev.map((e) => ({ ...e, selected: !e.isDuplicate })));

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent title={t("Import Maps")}>
				<div className="import-preview__toolbar">
					<Button onClick={selectAll}>{t("All")}</Button>
					<Button onClick={selectNone}>{t("None")}</Button>
					<Button onClick={selectNew}>{t("New only")}</Button>
					<span className="import-preview__summary">
						{t("{selected} of {total} selected ({locations} locations)", {
							selected: selectedCount,
							total: entries.length,
							locations: fmt.format(totalLocs),
						})}
					</span>
				</div>

				<ul className="import-preview__list">
					{entries.map((entry, i) => (
						<li
							key={i}
							className={clsx(
								"import-preview__item",
								entry.isDuplicate && "import-preview__item--dup",
							)}
							onClick={() => toggle(i)}
						>
							<Checkbox checked={entry.selected} readOnly />
							<span className="import-preview__name truncate">{entry.name}</span>
							<span className="import-preview__meta">
								{t({ one: "{n} loc", other: "{n} loc" }, { n: entry.locationCount })}
								{entry.tagCount > 0 &&
									t({ one: ", {n} tag", other: ", {n} tags" }, { n: entry.tagCount })}
								{entry.folder && ` [${entry.folder}]`}
							</span>
							{entry.isDuplicate && <Pill tone="warning">{t("duplicate")}</Pill>}
						</li>
					))}
				</ul>

				{preview.warnings.length > 0 && (
					<Notice tone="warning">
						<details className="import-preview__warnings">
							<summary>
								{t({ one: "{n} warning", other: "{n} warnings" }, { n: preview.warnings.length })}
							</summary>
							<ul>
								{preview.warnings.map((w, i) => (
									<li key={i}>{w}</li>
								))}
							</ul>
						</details>
					</Notice>
				)}

				<DialogActions
					cancel
					primary={{
						label: t({ one: "Import {n} map", other: "Import {n} maps" }, { n: selectedCount }),
						disabled: selectedCount === 0,
						onClick: () => onConfirm(entries.flatMap((e, i) => (e.selected ? [i] : []))),
					}}
				/>
			</DialogContent>
		</Dialog>
	);
}

export function BulkActions() {
	const maps = Maps.useList();
	const [exporting, setExporting] = useState(false);
	const [importing, setImporting] = useState(false);
	const [parseStatus, setParseStatus] = useState<string | null>(null);
	const [preview, setPreview] = useState<ImportPreview | null>(null);
	const importEntriesRef = useRef<ImportEntry[] | null>(null);

	const handleExport = useCallback(async () => {
		setExporting(true);
		const progress = registerJob(t("Exporting maps..."));
		const unlisten = await events.bulkExportProgress.listen((e) =>
			progress.update(
				e.payload.current / e.payload.total,
				`${e.payload.current} / ${e.payload.total}`,
			),
		);
		try {
			const path = await cmd.storeExportBulkZip();
			const res = await fetch(mmaBufUrl(path));
			downloadBlob(await res.blob(), `mma-backup-${new Date().toISOString().slice(0, 10)}.zip`);
			progress.finish(t("Export saved"));
		} catch {
			progress.finish();
		} finally {
			unlisten();
			setExporting(false);
		}
	}, []);

	const handleImport = useCallback(async () => {
		const selection = await openDialog({
			multiple: true,
			filters: mapDataFilters("json", "zip", "mmafolders"),
		});
		if (!selection) return;
		const paths = Array.isArray(selection) ? selection : [selection];

		const folderFiles = paths.filter((p) => p.endsWith(".mmafolders"));
		const mapFiles = paths.filter((p) => !p.endsWith(".mmafolders"));

		if (folderFiles.length > 0) {
			await applyFolderFiles(folderFiles, maps);
		}
		if (mapFiles.length === 0) return;

		setParseStatus(mapFiles.length > 1 ? t("Scanning files...") : t("Scanning file..."));
		try {
			const aggregated: ImportEntry[] = [];
			const warnings: string[] = [];
			for (const path of mapFiles) {
				const entries = await cmd.bulkImportPreview(path);
				entries.forEach((e, localIndex) => {
					const name = e.name ?? t("Untitled");
					const isDuplicate = maps.some(
						(existing) => existing.name === name && existing.locationCount === e.locationCount,
					);
					aggregated.push({
						name,
						folder: e.folder,
						locationCount: e.locationCount,
						tagCount: e.tagCount,
						isDuplicate,
						selected: !isDuplicate,
						srcPath: path,
						localIndex,
					});
					warnings.push(...e.warnings);
				});
			}

			if (aggregated.length === 0) {
				log.warn("[bulk import] no maps found");
				setParseStatus(null);
				return;
			}

			importEntriesRef.current = aggregated;
			setPreview({ entries: aggregated, warnings });
		} catch (e) {
			log.error("[bulk import] preview failed:", e);
		} finally {
			setParseStatus(null);
		}
	}, [maps]);

	const handleConfirm = useCallback(async (indices: number[]) => {
		const all = importEntriesRef.current;
		if (!all) return;

		// Map each selected aggregated index back to its source file + that file's local index.
		const byPath = new Map<string, number[]>();
		for (const i of indices) {
			const entry = all[i];
			if (!entry) continue;
			const arr = byPath.get(entry.srcPath) ?? [];
			arr.push(entry.localIndex);
			byPath.set(entry.srcPath, arr);
		}
		if (byPath.size === 0) return;

		setImporting(true);
		setPreview(null);
		const total = indices.length;
		let base = 0; // maps confirmed in prior files, for global progress across the per-file loop
		const progress = registerJob(t("Importing maps..."));
		const unlisten = await events.bulkImportProgress.listen((e) =>
			progress.update((base + e.payload.current) / total, `${base + e.payload.current} / ${total}`),
		);
		let failed = 0;
		try {
			for (const [path, localIndices] of byPath) {
				try {
					await cmd.bulkImportConfirm(path, localIndices);
				} catch (e) {
					failed += localIndices.length;
					log.error("[bulk import] confirm failed for", path, e);
				}
				base += localIndices.length;
			}
			progress.finish(
				failed
					? t("Imported {imported}, {failed} failed", { imported: total - failed, failed })
					: t("Import complete"),
			);
		} catch (e) {
			log.error("[bulk import] confirm failed:", e);
			progress.finish();
		} finally {
			unlisten();
			setImporting(false);
			importEntriesRef.current = null;
		}
	}, []);

	return (
		<>
			<IconButton
				icon={mdiExport}
				size={18}
				label={exporting ? t("Exporting...") : t("Export all maps")}
				onClick={() => void handleExport()}
				disabled={exporting}
			/>
			<IconButton
				icon={mdiImport}
				size={18}
				label={parseStatus ?? (importing ? t("Importing...") : t("Import maps"))}
				onClick={() => void handleImport()}
				disabled={importing || parseStatus !== null}
			/>
			{preview && (
				<ImportPreviewModal
					open
					onOpenChange={(open) => {
						if (open) return;
						void cmd.bulkImportCancel();
						setPreview(null);
						importEntriesRef.current = null;
					}}
					preview={preview}
					onConfirm={(indices) => void handleConfirm(indices)}
				/>
			)}
		</>
	);
}

// --- Sorting ---

const SORT_OPTIONS: { value: SortMode; label: string }[] = [
	{ value: "name", label: msg("Name") },
	{ value: "opened", label: msg("Last opened") },
	{ value: "created", label: msg("Date created") },
	{ value: "amount", label: msg("Location count") },
];

// --- Main ---

export function MapList() {
	const maps = Maps.useList();
	const [sortMode, setSortMode] = useLocalStorage<SortMode>("mapListSort", "name");
	const [syntheticFolders, setSyntheticFolders] = useState<string[]>([]);
	const [, setCollapsed] = useLocalStorage<string[]>("collapsedFolders", []);
	const [dragItem, setDragItem] = useState<DragItem | null>(null);
	const previewRef = useRef<HTMLDivElement>(null);
	const dropRef = useRef<DropTarget>(false);
	const prevHighlight = useRef<HTMLElement | null>(null);
	const listRef = useRef<HTMLUListElement>(null);
	const filterRef = useRef("");
	const filterInputRef = useRef<HTMLInputElement>(null);
	const [hasFilter, setHasFilter] = useState(false);
	const mapListFields = useSetting("mapListFields");
	const badges = Maps.useBadges();

	const toggleLabelFilter = useCallback((label: string) => {
		const input = filterInputRef.current;
		if (input) setInputValue(input, toggleLabelInQuery(input.value, label));
	}, []);

	useEffect(() => {
		if (filterRef.current) applyMapFilter(listRef.current, filterRef.current);
	}, [maps]);

	const { folders, rootMaps } = useMemo(
		() => buildMapTree(maps, syntheticFolders, sortMode),
		[maps, syntheticFolders, sortMode],
	);

	const [activeAction, setActiveAction] = useState<(MapAction | FolderAction) | null>(null);

	// The dialog edits the live row, not the snapshot the menu click carried.
	const editingMap =
		activeAction?.type === "edit" ? maps.find((m) => m.id === activeAction.id) : undefined;

	const closeAction = useCallback((open: boolean) => !open && setActiveAction(null), []);
	const handleMapAction = useCallback((action: MapAction) => setActiveAction(action), []);
	const handleFolderAction = useCallback((action: FolderAction) => setActiveAction(action), []);
	const rebaseFolders = useCallback(
		(from: string, to: string) => {
			setSyntheticFolders((prev) => [...new Set(prev.map((f) => rebasePath(f, from, to) ?? f))]);
			setCollapsed((prev) => [...new Set(prev.map((f) => rebasePath(f, from, to) ?? f))]);
		},
		[setCollapsed],
	);

	const handleDragStart = useItemDrag((_e, item: DragItem) => {
		const placePreview = (ev: MouseEvent) => {
			if (previewRef.current) {
				previewRef.current.style.left = `${ev.clientX + 12}px`;
				previewRef.current.style.top = `${ev.clientY - 12}px`;
			}
		};
		const clearHighlight = () => {
			prevHighlight.current?.classList.remove("map-list__drop");
			prevHighlight.current = null;
		};
		return {
			onStart: (ev) => {
				setDragItem(item);
				placePreview(ev);
			},
			onMove: (ev) => {
				placePreview(ev);
				const target = hitTestDropTarget(ev.clientX, ev.clientY);
				dropRef.current = target;
				clearHighlight();
				if (canDropItem(item, target)) {
					const selector =
						target === null
							? "[data-drop-folder='']"
							: `[data-drop-folder='${CSS.escape(target)}']`;
					const el = document.querySelector<HTMLElement>(selector);
					if (el) {
						el.classList.add("map-list__drop");
						prevHighlight.current = el;
					}
				}
			},
			onDrop: () => {
				const target = dropRef.current;
				if (!canDropItem(item, target)) return;
				if (item.kind === "map") {
					void Maps.moveToFolder(item.id, target);
				} else {
					const seg = leafSegment(item.path);
					const to = target === null ? seg : `${target}/${seg}`;
					rebaseFolders(item.path, to);
					void Maps.renameFolder(item.path, to);
				}
			},
			onEnd: () => {
				clearHighlight();
				dropRef.current = false;
				setDragItem(null);
			},
		};
	});

	return (
		<div className="page-map-list">
			<section>
				<h2>
					{t("Your Maps")}{" "}
					<span className="map-list__total">
						({t({ one: "{n} map", other: "{n} maps" }, { n: maps.length })},{" "}
						{t(
							{ one: "{n} location", other: "{n} locations" },
							{ n: maps.reduce((a, m) => a + m.locationCount, 0) },
						)}
						)
					</span>
				</h2>

				<p style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
					<span
						style={{
							display: "inline-block",
							width: "2rem",
							textAlign: "center",
						}}
					>
						<Icon path={mdiTextSearch} />
					</span>
					<SearchInput
						defaultValue=""
						ref={filterInputRef}
						onChange={(e) => {
							filterRef.current = e.target.value.toLowerCase();
							setHasFilter(e.target.value.length > 0);
							applyMapFilter(listRef.current, filterRef.current);
						}}
						onKeyDown={(e) => {
							if (e.key !== "Enter") return;
							e.preventDefault();
							const name = filterInputRef.current?.value.trim();
							// Nameless input, nameless map.
							if (!name) {
								void Maps.openScratch();
								return;
							}
							const entries = listRef.current?.querySelectorAll<HTMLElement>(
								"[data-filter-name]:not([hidden])",
							);
							const exact = entries
								? entries.values().find((el) => el.dataset.filterName === name.toLowerCase())
								: undefined;
							if (exact) {
								exact.querySelector<HTMLAnchorElement>(".map-link")?.click();
								return;
							}
							void Maps.create(name).then((m) =>
								openWindow({ type: "editor", mapId: m.id }, m.name),
							);
						}}
						placeholder={t("Search maps...")}
						title={t('Filter by name, or by label with label:name / label:"two words"')}
						style={{ flexGrow: 1 }}
						autoFocus
					/>
					<NSelect
						className="map-list__sort"
						value={sortMode}
						onChange={(e) => setSortMode(e.target.value as SortMode)}
					>
						{SORT_OPTIONS.map((o) => (
							<option key={o.value} value={o.value}>
								{t(o.label)}
							</option>
						))}
					</NSelect>
					<IconButton
						icon={mdiFolder}
						label={t("New folder")}
						onClick={() => {
							const name = normalizePath(filterInputRef.current?.value ?? "");
							if (!name) {
								toast(t("Type a name to create a folder"));
								return;
							}
							setSyntheticFolders((prev) => (prev.includes(name) ? prev : [...prev, name]));
						}}
					/>
					<IconButton
						icon={mdiPlus}
						label={t("New map")}
						onClick={() => {
							const name = filterInputRef.current?.value.trim();
							if (!name) {
								toast(t("Type a name to create a map"));
								return;
							}
							void Maps.create(name);
						}}
					/>
				</p>

				<ul className="map-list" data-drop-folder="" ref={listRef}>
					{folders.map((node) => (
						<FolderEntry
							key={node.fullPath}
							node={node}
							dragItem={dragItem}
							onDragStart={handleDragStart}
							onMapAction={handleMapAction}
							onFolderAction={handleFolderAction}
							onLabelClick={toggleLabelFilter}
							fields={mapListFields}
							badges={badges}
							searching={hasFilter}
						/>
					))}
					{rootMaps.map((m) => (
						<MapEntry
							key={m.id}
							meta={m}
							isDragging={dragItem?.kind === "map" && dragItem.id === m.id}
							onDragStart={handleDragStart}
							onAction={handleMapAction}
							onLabelClick={toggleLabelFilter}
							fields={mapListFields}
							badges={badges.get(m.id) ?? NO_BADGES}
						/>
					))}
					{rootMaps.length === 0 && dragItem && <li>{t("drop map here to move out of folder")}</li>}
				</ul>
			</section>
			<section className="updates">
				<ul className="updates__container">
					<li className="updates__item updates__item--warning">
						<span className="updates__circle" />
						<time className="updates__time">{t("Warning")}</time>
						<p>
							<Trans
								msg="This is a work in progress. Report bugs {here}"
								here={
									<>
										{/* The dot sits beside the link, not inside it: the link is underlined. */}
										<button
											type="button"
											className="link-button"
											onClick={() => openAppDialog("feedback")}
										>
											{t("here")}
										</button>
										<UnreadReplyDot />
									</>
								}
							/>
							.
						</p>
					</li>
					<WhatsNew />
				</ul>
			</section>

			<div ref={previewRef} className="popover-surface map-list__drag-preview" hidden={!dragItem}>
				{dragItem?.name}
			</div>
			{activeAction?.type === "edit" && editingMap && (
				<Dialog open onOpenChange={closeAction}>
					<DialogContent title={t("Edit map")} className="edit-map-modal">
						<MapSettingsForm map={editingMap} context="list" />
					</DialogContent>
				</Dialog>
			)}
			{activeAction?.type === "delete" && (
				<DeleteMapDialog
					open
					onOpenChange={closeAction}
					mapId={activeAction.id}
					name={activeAction.name}
				/>
			)}
			{activeAction?.type === "rename-folder" && (
				<RenameFolderDialog
					open
					onOpenChange={closeAction}
					name={activeAction.name}
					onRename={rebaseFolders}
				/>
			)}
			{activeAction?.type === "delete-folder" && (
				<ConfirmDialog
					open
					onOpenChange={closeAction}
					title={t("Delete folder")}
					message={t(
						{
							one: 'Delete folder "{name}"? The {n} map inside will be moved to the root.',
							other: 'Delete folder "{name}"? The {n} maps inside will be moved to the root.',
						},
						{ name: activeAction.name, n: activeAction.mapCount },
					)}
					confirmLabel={t("Delete folder")}
					tone="destructive"
					onConfirm={() => {
						const name = activeAction.name;
						setActiveAction(null);
						setSyntheticFolders((prev) => prev.filter((f) => !isAtOrUnder(f, name)));
						setCollapsed((prev) => prev.filter((f) => !isAtOrUnder(f, name)));
						void Maps.removeFolder(name);
					}}
				/>
			)}
		</div>
	);
}

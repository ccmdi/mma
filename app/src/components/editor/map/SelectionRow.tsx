import { memo, useState, useEffect, useRef } from "react";
import { Store } from "@/store/store";
import { Tag } from "@/store/tag";
import { Query } from "@/store/query";
import { Edit } from "@/store/edit";
import { useItemDrag } from "@/lib/hooks/useItemDrag";
import {
	filterIsLocalTime,
	replaceSelection,
	selectionDisplayName,
	type SelectionPath,
	tagIdOf,
} from "@/store/selections";
import { toast } from "@/lib/util/toast";
import { downloadBlob } from "@/lib/util/download";
import { polygonFeature } from "@/lib/util/geojson";
import { stepFilterWindow } from "@/lib/util/date";
import { dropZone, type DropZone } from "@/lib/util/dom";
import type { RGB, Selection } from "@/bindings.gen";
import {
	FilterForm,
	filterPropsToSeed,
	useExtraFieldKeys,
} from "@/components/editor/map/FilterBuilder";
import { Review } from "@/lib/review/review";
import { PromptDialog } from "@/components/primitives/Dialog";
import { RgbPicker } from "@/components/primitives/ColorPicker";
import {
	mdiClose,
	mdiChevronLeft,
	mdiChevronRight,
	mdiDotsVertical,
	mdiGhost,
	mdiGhostOutline,
} from "@mdi/js";
import { Menu } from "@base-ui-components/react/menu";
import { fmt } from "@/lib/util/format";
import { rgbCss } from "@/lib/util/color";
import { MapHost } from "@/lib/map/mapHost";
import { cmd } from "@/lib/commands";
import { t } from "@/lib/i18n";
import { IconButton } from "@/components/primitives/IconButton";
import { MenuPopup, MenuItem, MenuSeparator } from "@/components/primitives/Menu";
import { Swatch } from "@/components/primitives/Swatch";

async function fitSelectionBounds(host: MapHost, currentSelection: Selection) {
	const box =
		currentSelection.selector.type === "Polygon"
			? await cmd.polygonBounds(currentSelection.selector.polygon)
			: await Query.read(currentSelection.selector, { kind: "bounds" });
	if (box) host.fitBounds({ west: box[0], south: box[1], east: box[2], north: box[3] }, 100);
}

function uniqueTagName(base: string, existing: Set<string>): string {
	if (!existing.has(base)) return base;
	for (let i = 1; ; i++) {
		const candidate = `${base} (${i})`;
		if (!existing.has(candidate)) return candidate;
	}
}

function pruneDistance(currentSelection: Selection): number | null {
	if (currentSelection.selector.type === "Duplicates") return currentSelection.selector.distance;
	if (currentSelection.selector.type === "Intersection") {
		for (const child of currentSelection.selector.selections) {
			if (child.selector.type === "Duplicates") return child.selector.distance;
		}
	}
	return null;
}

// --- Mouse-based drag system (HTML5 DnD is broken in Tauri webview) ---
interface DragState {
	path: SelectionPath;
	startY: number;
	altKey: boolean;
}

let activeDrag: DragState | null = null;
let dragListeners: (() => void)[] = [];
function notifyDragListeners() {
	dragListeners.forEach((fn) => fn());
}

function useDragState() {
	const [, setTick] = useState(0);
	useEffect(() => {
		const fn = () => setTick((t) => t + 1);
		dragListeners.push(fn);
		return () => {
			dragListeners = dragListeners.filter((l) => l !== fn);
		};
	}, []);
	return activeDrag;
}

/** An Invert wraps exactly one selection; its row renders the wrapped one. */
function innerOf(currentSelection: Selection): Selection {
	return currentSelection.selector.type === "Invert"
		? currentSelection.selector.selections[0]
		: currentSelection;
}

export const SelectionRow = memo(function SelectionRow({
	selection: currentSelection,
	path,
	depth = 0,
	ghosted,
}: {
	selection: Selection;
	path: SelectionPath;
	depth?: number;
	ghosted: boolean;
}) {
	const map = Store.use((s) => s.map);
	const colorBlockCss = rgbCss(currentSelection.color);
	const count = Store.use((s) => s.selectionCounts[currentSelection.key] ?? 0);
	const isTopLevel = depth === 0;
	const onRemove = () => void Edit.selections({ kind: "removeAt", path });
	const [view, setView] = useState<"contextmenu" | "color">("contextmenu");
	const [zone, setZone] = useState<DropZone | null>(null);
	const [editingFilter, setEditingFilter] = useState(false);
	const [savingTag, setSavingTag] = useState(false);
	const [tagName, setTagName] = useState("");
	const [renaming, setRenaming] = useState(false);
	const [renameDraft, setRenameDraft] = useState("");
	const rowRef = useRef<HTMLDivElement>(null);
	const drag = useDragState();
	const isDragging = drag?.path.join() === path.join();
	const isDropTarget = drag != null && !isDragging;
	const handleColorChange = (color: RGB) => void Edit.selections({ kind: "color", path, color });

	const fieldEntries = useExtraFieldKeys();

	const handleMouseDown = useItemDrag((e) => {
		if ((e.target as HTMLElement).closest("button, [role='menu']")) return null;
		const startY = e.clientY;
		const setAlt = (altKey: boolean) => {
			if (activeDrag) activeDrag = { ...activeDrag, altKey };
			notifyDragListeners();
		};
		return {
			onStart: (ev) => {
				activeDrag = { path, startY, altKey: ev.altKey };
				notifyDragListeners();
			},
			onMove: (ev) => setAlt(ev.altKey),
			onKey: (ev) => setAlt(ev.altKey),
			onEnd: () => {
				activeDrag = null;
				notifyDragListeners();
			},
		};
	});

	if (!map) return null;
	const inner = innerOf(currentSelection);
	const stepFilter = (() => {
		const p = currentSelection.selector;
		if (p.type !== "Filter") return null;
		const def = fieldEntries.find((f) => f.key === p.field)?.def;
		const wallClock = filterIsLocalTime(p.test);
		if (stepFilterWindow(def, p.test, 1, wallClock) == null) return null;
		return (dir: 1 | -1) => {
			const next = stepFilterWindow(def, p.test, dir, wallClock);
			if (next) {
				void Edit.selections(
					replaceSelection(path, { type: "Filter", field: p.field, test: next }),
				);
			}
		};
	})();
	const showChildren = inner.selector.type === "Intersection" || inner.selector.type === "Union";
	const isPoly = currentSelection.selector.type === "Polygon";

	const handleRename = () => {
		if (currentSelection.selector.type !== "Polygon") return;
		setRenameDraft(currentSelection.selector.polygon.properties?.name ?? "");
		setRenaming(true);
	};

	const submitRename = () => {
		void Edit.selections({ kind: "polygonName", path, name: renameDraft });
		setRenaming(false);
	};

	const handleSaveAsTag = async () => {
		const name = tagName.trim();
		if (!name || count === 0) return;
		await Tag.assign(currentSelection.selector, [{ name }]);
		setSavingTag(false);
		setTagName("");
	};

	const handleDownloadGeoJSON = () => {
		if (currentSelection.selector.type !== "Polygon") return;
		const poly = currentSelection.selector.polygon;
		const name = poly.properties?.name ?? "polygon";
		downloadBlob(
			new Blob([JSON.stringify(polygonFeature(poly))], { type: "application/geo+json" }),
			`${name}.geojson`,
		);
	};

	const handleMouseMove = (e: React.MouseEvent) => {
		if (!isDropTarget || !rowRef.current) return;
		const rect = rowRef.current.getBoundingClientRect();
		setZone(dropZone((e.clientY - rect.top) / rect.height, true));
	};

	const handleMouseLeave = () => {
		if (isDropTarget) setZone(null);
	};

	const handleMouseUp = () => {
		if (!isDropTarget || !drag || !zone) return;
		if (zone === "on") {
			void Edit.selections({
				kind: "compose",
				drag: drag.path,
				drop: path,
				group: drag.altKey ? "Union" : "Intersection",
			});
		} else {
			void Edit.selections({ kind: "move", from: drag.path, to: path, place: zone });
		}
		setZone(null);
	};

	return (
		<>
			<div
				ref={rowRef}
				className={`selection-row${isDragging ? " is-dragging" : ""}${ghosted ? " is-ghosted" : ""}`}
				data-drop={isDropTarget ? (zone ?? undefined) : undefined}
				onMouseDown={handleMouseDown}
				onMouseMove={handleMouseMove}
				onMouseLeave={handleMouseLeave}
				onMouseUp={handleMouseUp}
			>
				<span
					className="selection-row__label truncate"
					style={{ paddingLeft: `${depth * 2}rem` }}
					onClick={() => {
						if (drag) return;
						const host = MapHost.get();
						if (host && map) void fitSelectionBounds(host, currentSelection);
					}}
				>
					<Swatch color={colorBlockCss} />{" "}
					<span className={currentSelection.selector.type === "Where" ? "mono" : undefined}>
						{selectionDisplayName(currentSelection)}
					</span>
				</span>
				{isDropTarget && zone === "on" && (
					<span className="selection-row__drop-hint">{drag?.altKey ? t("OR") : t("AND")}</span>
				)}
				<span className="selection-row__size mono">{fmt.format(count)}</span>
				<span className="selection-row__actions">
					{stepFilter && (
						<>
							<IconButton
								icon={mdiChevronLeft}
								size={18}
								label={t("Previous period")}
								onClick={() => stepFilter(-1)}
							/>
							<IconButton
								icon={mdiChevronRight}
								size={18}
								label={t("Next period")}
								onClick={() => stepFilter(1)}
							/>
						</>
					)}
					<Menu.Root modal={false} onOpenChange={(open) => !open && setView("contextmenu")}>
						<Menu.Trigger
							render={<IconButton icon={mdiDotsVertical} label={t("Selection options")} />}
						/>
						<MenuPopup align="end">
							{view === "color" ? (
								<div style={{ padding: "0.5rem", width: "14rem" }}>
									<RgbPicker color={currentSelection.color} onChange={handleColorChange} />
								</div>
							) : (
								<>
									<MenuItem onClick={() => void Edit.selections({ kind: "invert", path })}>
										{t("Invert selection")}
									</MenuItem>
									{(currentSelection.selector.type === "Filter" ||
										currentSelection.selector.type === "Where") && (
										<MenuItem onClick={() => setEditingFilter(true)}>{t("Edit filter")}</MenuItem>
									)}
									<MenuItem
										disabled={count === 0}
										onClick={() =>
											void (async () => {
												const ids = await Query.read(currentSelection.selector, { kind: "ids" });
												void Review.begin(ids, currentSelection);
											})()
										}
									>
										{t("Review selection")}
									</MenuItem>
									{tagIdOf(currentSelection.selector) == null && (
										<MenuItem
											disabled={count === 0}
											onClick={() => {
												const names = new Set(Tag.visible().map((t) => t.name));
												setTagName(uniqueTagName(selectionDisplayName(currentSelection), names));
												setSavingTag(true);
											}}
										>
											{t("Save as tag")}
										</MenuItem>
									)}
									{pruneDistance(currentSelection) != null && (
										<MenuItem
											disabled={count === 0}
											onClick={() =>
												void (async () => {
													const { changed: n } = await Edit.work(currentSelection.selector, {
														kind: "pruneDuplicates",
														distance: pruneDistance(currentSelection)!,
														score: Store.get().map?.settings.duplicateScore ?? null,
													});
													toast(
														t(
															{
																one: "Pruned {n} duplicate",
																other: "Pruned {n} duplicates",
															},
															{ n },
														),
													);
												})()
											}
										>
											{t("Prune duplicates")}
										</MenuItem>
									)}
									{tagIdOf(currentSelection.selector) == null && (
										<MenuItem closeOnClick={false} onClick={() => setView("color")}>
											{t("Change color")}
										</MenuItem>
									)}
									{isPoly && (
										<>
											<MenuSeparator />
											<MenuItem onClick={handleDownloadGeoJSON}>{t("Download GeoJSON")}</MenuItem>
											<MenuItem onClick={handleRename}>{t("Rename")}</MenuItem>
										</>
									)}
									<MenuSeparator />
									<MenuItem onClick={onRemove}>{t("Deselect")}</MenuItem>
								</>
							)}
						</MenuPopup>
					</Menu.Root>
					{isTopLevel && (
						<IconButton
							icon={ghosted ? mdiGhost : mdiGhostOutline}
							label={ghosted ? t("Un-ghost selection") : t("Ghost selection")}
							tooltip={t("Ghost selection (Alt-click to isolate)")}
							onClick={(e) =>
								void Edit.selections({ kind: e.altKey ? "isolate" : "ghost", index: path[0] })
							}
						/>
					)}
					<IconButton icon={mdiClose} label={t("Deselect")} onClick={onRemove} />
				</span>
			</div>
			{editingFilter &&
				(currentSelection.selector.type === "Filter" ||
					currentSelection.selector.type === "Where") && (
					<FilterForm
						initial={
							currentSelection.selector.type === "Where"
								? { expr: currentSelection.selector.expr }
								: filterPropsToSeed(currentSelection.selector)
						}
						submitLabel={t("Update filter")}
						onSubmit={(selector) => void Edit.selections(replaceSelection(path, selector))}
						onClose={() => setEditingFilter(false)}
					/>
				)}
			<PromptDialog
				open={renaming}
				onOpenChange={setRenaming}
				title={t("Polygon name")}
				value={renameDraft}
				onChange={setRenameDraft}
				selectOnFocus
				canSubmit
				submitLabel={t("Rename")}
				onSubmit={submitRename}
			/>
			<PromptDialog
				open={savingTag}
				onOpenChange={(v) => {
					setSavingTag(v);
					if (!v) setTagName("");
				}}
				title={t("Save selection as tag")}
				value={tagName}
				onChange={setTagName}
				placeholder={t("Tag name...")}
				selectOnFocus
				submitLabel={t("Create tag")}
				onSubmit={() => void handleSaveAsTag()}
			/>
			{showChildren &&
				(
					inner.selector as Extract<Selection["selector"], { type: "Intersection" | "Union" }>
				).selections.map((child, i) => (
					<SelectionRow
						key={child.key}
						selection={child}
						path={currentSelection === inner ? [...path, i] : [...path, 0, i]}
						depth={depth + 1}
						ghosted={ghosted}
					/>
				))}
		</>
	);
});

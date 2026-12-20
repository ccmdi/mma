import { useState, useMemo, useRef, useCallback, useOptimistic, startTransition } from "react";
import { SelectionList } from "@/store/selectionList";
import { Store } from "@/store/store";
import { Tag } from "@/store/tag";
import { Edit } from "@/store/edit";
import type { Patch } from "@/types";
import { HexColorInput, HexColorPicker } from "react-colorful";
import type { TagSortMode } from "@/types";
import type { Selector } from "@/types";
import type { Alias, VirtualTag } from "@/bindings.gen";
import {
	Dialog,
	DialogActions,
	DialogContent,
	DialogForm,
	PromptDialog,
	type DialogProps,
} from "@/components/primitives/Dialog";
import { Hint } from "@/components/primitives/Hint";
import { Field, SegmentedControl } from "@/components/primitives/Sidebar";
import { Checkbox } from "@/components/primitives/Checkbox";
import { GradientPicker } from "@/components/primitives/GradientPicker";
import { GRADIENTS, gradientSpread, reverseStops } from "@/lib/util/gradient";
import { Gradients } from "@/store/gradients";
import { rgbToHex } from "@/lib/util/color";
import { SuggestInput } from "@/components/primitives/SuggestInput";
import { ToolBlock } from "@/components/primitives/ToolBlock";
import { Button } from "@/components/primitives/Button";
import { IconButton } from "@/components/primitives/IconButton";
import { mdiFileTreeOutline } from "@mdi/js";
import { TextInput } from "@/components/primitives/TextInput";
import { TagPill } from "@/components/primitives/TagPill";
import { useSetting, setSetting } from "@/store/settings";
import { sortTagsByMode } from "@/lib/data/tags";
import { useMapSetting } from "@/store/useMapSetting";
import { HotkeyInput } from "@/components/primitives/HotkeyInput";
import { getConflicts } from "@/lib/util/hotkeys";
import { getTagBindingKey, withTagKeyBinding } from "@/lib/map/mapKeyBindings";
import { TagTreeView, type TagTreeHandle } from "./TagTree";
import {
	cascadeRename,
	collectOccupiedPaths,
	inDisplayOrder,
	syncAliasSegments,
	useTagTree,
	type TagTreeNode,
	type TagTreeSource,
	type TagMoveResult,
} from "./tagTreeModel";
import { t } from "@/lib/i18n";
import { matches } from "@/lib/search";
import { useDialog } from "@/store/dialogBus";
import { isAtOrUnder, leafSegment, normalizePath } from "@/lib/util/paths";
import { SearchInput } from "@/components/primitives/SearchInput";

const NO_VIRTUAL_TAGS = {};
const NO_ALIASES = {};

/** One change to the tag tree: tag patches and the map's folder and alias settings. */
interface TagTreeEdit {
	tags?: Patch<Tag>[];
	virtualTags?: Record<string, VirtualTag>;
	aliases?: Record<string, Alias>;
}

export function TagManager() {
	const map = Store.use((s) => s.map);
	const selectedTagIds = Store.use(SelectionList.tagIds);
	const tagCounts = Store.use(() => Tag.counts());
	const tagViewMode = useSetting("tagViewMode");
	const [filterText, setFilterText] = useState("");
	const sortMode = useSetting("tagSortMode");
	const [storeVirtualTags] = useMapSetting("virtualTags", NO_VIRTUAL_TAGS);
	const [storeAliases] = useMapSetting("aliases", NO_ALIASES);
	const [addingAliasFor, setAddingAliasFor] = useState<{ id: number; name: string } | null>(null);
	const [editingTag, setEditingTag] = useState<Tag | null>(null);
	const [editingVirtualPath, setEditingVirtualPath] = useState<string | null>(null);
	// Parent path for a pending new declared folder ("" = root, null = dialog closed).
	const [newFolderParent, setNewFolderParent] = useState<string | null>(null);
	const treeRef = useRef<TagTreeHandle>(null);
	const [renamingTags, setRenamingTags] = useState<{
		tagIds: number[];
		name: string;
		scope: Selector | null;
	} | null>(null);
	useDialog("rename-tags", setRenamingTags);
	const [recoloring, setRecoloring] = useState<{ tagIds: number[]; root: string | null } | null>(
		null,
	);
	useDialog("recolor-tags", setRecoloring);
	const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
	useDialog("rename-folder", setRenamingFolder);
	const [collapsed, setCollapsed] = useState(false);

	// memoOnRefs keys this on the tag view, so the array identity is stable across
	// selection toggles (which never touch tags) and fresh on any tag mutation.
	const storeTags = Store.use(Tag.visible);

	// Preview an edit to the tree immediately, then drop it once the store has applied it.
	const [{ tags, virtualTags, aliases }, preview] = useOptimistic(
		{ tags: storeTags, virtualTags: storeVirtualTags, aliases: storeAliases },
		(cur, edit: TagTreeEdit) => ({
			tags: cur.tags.map((t) => {
				const u = edit.tags?.find((x) => x.id === t.id);
				if (!u) return t;
				return {
					...t,
					...(u.name != null ? { name: u.name } : {}),
					...(u.color != null ? { color: u.color } : {}),
					...(u.order != null ? { order: u.order } : {}),
				};
			}),
			virtualTags: edit.virtualTags ?? cur.virtualTags,
			aliases: edit.aliases ?? cur.aliases,
		}),
	);
	const commit = useCallback(
		(edit: TagTreeEdit) => {
			startTransition(async () => {
				preview(edit);
				await Promise.all([
					edit.tags && Tag.update(edit.tags),
					(edit.virtualTags || edit.aliases) &&
						Edit.meta({ settings: { virtualTags: edit.virtualTags, aliases: edit.aliases } }),
				]);
			});
		},
		[preview],
	);
	const commitMove = useCallback(
		(move: TagMoveResult) => {
			// One merged patch per id -- the optimistic reducer applies the first match only.
			const patchById = new Map<number, Patch<Tag>>();
			move.orderedIds.forEach((id, i) => patchById.set(id, { id, order: i }));
			for (const r of move.tagRenames)
				patchById.set(r.id, { ...patchById.get(r.id), id: r.id, name: r.name });
			commit({
				tags: [...patchById.values()],
				virtualTags: move.virtualTags,
				aliases: move.aliases,
			});
			for (const [oldPath, newPath] of move.pathRemaps)
				treeRef.current?.remapExpanded(oldPath, newPath);
		},
		[commit],
	);

	// Stamp each tag's color, and with a `root` give every folder at or under it the color of
	// the first tag in `tagColors` that lies inside it.
	const recolor = (root: string | null, tagColors: Pick<Tag, "id" | "color">[]) => {
		if (root == null) return commit({ tags: tagColors });
		const nameOf = new Map(tags.map((t) => [t.id, t.name]));
		const nextVT = { ...virtualTags };
		const stamped = new Set<string>();
		for (const { id, color } of tagColors) {
			const parts = (nameOf.get(id) ?? "").split("/");
			for (let i = 1; i < parts.length; i++) {
				const folder = parts.slice(0, i).join("/");
				if (!isAtOrUnder(folder, root) || stamped.has(folder)) continue;
				stamped.add(folder);
				nextVT[folder] = { ...nextVT[folder], color };
			}
		}
		commit({ tags: tagColors, virtualTags: nextVT });
	};
	// Move folder `oldPath` and everything under it to `newPath`; `folder` is merged into its own entry.
	const renameFolder = (oldPath: string, newPath: string, folder?: VirtualTag) => {
		const {
			tagRenames,
			virtualTags: nextVT,
			aliases: nextAliases,
		} = cascadeRename(oldPath, newPath, tags, virtualTags, aliases);
		if (folder) nextVT[newPath] = { ...nextVT[newPath], ...folder };
		commit({
			tags: tagRenames.map((r) => ({ id: r.id, name: r.name })),
			virtualTags: nextVT,
			aliases: nextAliases,
		});
		treeRef.current?.remapExpanded(oldPath, newPath);
	};
	const siblingPath = (path: string, segment: string) => {
		const i = path.lastIndexOf("/");
		return i === -1 ? segment : `${path.slice(0, i)}/${segment}`;
	};
	const addAlias = useCallback((tag: { id: number; name: string }) => setAddingAliasFor(tag), []);
	const handleEditTreeTag = useCallback((node: TagTreeNode) => {
		if (node.tag) setEditingTag(node.tag);
	}, []);
	const removeAlias = useCallback(
		(aliasPath: string) => {
			const next = { ...(Store.get().map?.settings.aliases ?? {}) };
			delete next[aliasPath];
			commit({ aliases: next });
		},
		[commit],
	);
	// Deletes the declared subtree (only reachable when no tags live under `path`).
	const deleteFolder = useCallback(
		(path: string) => {
			const vt = Store.get().map?.settings.virtualTags ?? {};
			const next: Record<string, VirtualTag> = {};
			for (const [k, v] of Object.entries(vt)) {
				if (!isAtOrUnder(k, path)) next[k] = v;
			}
			commit({ virtualTags: next });
		},
		[commit],
	);

	// Collapsed-state pill preview only; the open list is rendered by TagTreeView.
	const sortedTags = useMemo(() => {
		const filtered = filterText ? tags.filter((t) => matches(filterText, t.name)) : tags;
		return sortTagsByMode(filtered, sortMode, tagCounts);
	}, [tags, filterText, sortMode, tagCounts]);

	if (!map) return null;

	return (
		<>
			<ToolBlock
				className="tag-manager"
				title={t("Tags")}
				isCollapsed={collapsed}
				onCollapse={setCollapsed}
				collapsedAddons={
					<ul className="tag-list is-collapsed">
						{sortedTags.slice(0, 20).map((tag) => (
							<TagPill
								as="li"
								key={tag.id}
								small
								color={tag.color}
								label={tag.name}
								count={tagCounts[tag.id] ?? 0}
							/>
						))}
					</ul>
				}
				addons={
					<>
						<SearchInput
							placeholder={t("Filter tags...")}
							value={filterText}
							onChange={(e) => setFilterText(e.target.value)}
						/>
						<IconButton
							icon={mdiFileTreeOutline}
							label={t("Tree")}
							active={tagViewMode === "tree"}
							onClick={() => setSetting("tagViewMode", tagViewMode === "tree" ? "flat" : "tree")}
						/>
						<span className="tag-manager__spacer"></span>
						{tagViewMode === "tree" && (
							<Button onClick={() => setNewFolderParent("")}>{t("New folder")}</Button>
						)}
						<span className="button-group" role="radiogroup" aria-label={t("Sort tags")}>
							{(
								[
									["default", t("default")],
									["name", t("name")],
									["amount", t("amount")],
								] as [TagSortMode, string][]
							).map(([mode, label]) => (
								<Button
									key={mode}
									className="button-group__button"
									role="radio"
									aria-checked={sortMode === mode}
									onClick={() => setSetting("tagSortMode", mode)}
								>
									{label}
								</Button>
							))}
						</span>
					</>
				}
			>
				<TagTreeView
					ref={treeRef}
					split={tagViewMode === "tree"}
					tags={tags}
					selectedTagIds={selectedTagIds}
					sortMode={sortMode}
					virtualTags={virtualTags}
					aliases={aliases}
					onEditTag={handleEditTreeTag}
					onEditVirtual={setEditingVirtualPath}
					onAddAlias={addAlias}
					onRemoveAlias={removeAlias}
					onMove={commitMove}
					onNewFolder={setNewFolderParent}
					onDeleteFolder={deleteFolder}
					filterText={filterText}
				/>
			</ToolBlock>

			{editingTag && (
				<EditTagDialog
					open
					tag={editingTag}
					commit={commit}
					aliases={aliases}
					onOpenChange={(open) => !open && setEditingTag(null)}
				/>
			)}

			{editingVirtualPath != null && (
				<VirtualTagDialog
					open
					path={editingVirtualPath}
					color={virtualTags[editingVirtualPath]?.color ?? null}
					onOpenChange={(open) => !open && setEditingVirtualPath(null)}
					onSave={(color, newSegment) => {
						renameFolder(editingVirtualPath, siblingPath(editingVirtualPath, newSegment), {
							color,
						});
						setEditingVirtualPath(null);
					}}
					onReset={() => {
						const next = { ...virtualTags };
						delete next[editingVirtualPath];
						commit({ virtualTags: next });
						setEditingVirtualPath(null);
					}}
				/>
			)}

			{renamingTags && (
				<RenameTagsDialog
					open
					{...renamingTags}
					onOpenChange={(open) => !open && setRenamingTags(null)}
				/>
			)}

			{recoloring && (
				<RecolorTagsDialog
					open
					color={tags.find((t) => t.id === recoloring.tagIds[0])?.color ?? "#888888"}
					tagIds={recoloring.tagIds}
					source={{ tags, split: tagViewMode === "tree", sortMode, virtualTags, aliases }}
					onSave={(tagColors) => {
						recolor(recoloring.root, tagColors);
						setRecoloring(null);
					}}
					onOpenChange={(open) => !open && setRecoloring(null)}
				/>
			)}

			{renamingFolder != null && (
				<RenameFolderDialog
					open
					path={renamingFolder}
					onSave={(segment) => {
						renameFolder(renamingFolder, siblingPath(renamingFolder, segment));
						setRenamingFolder(null);
					}}
					onOpenChange={(open) => !open && setRenamingFolder(null)}
				/>
			)}

			{newFolderParent != null && (
				<NewFolderDialog
					open
					parentPath={newFolderParent}
					tags={tags}
					virtualTags={virtualTags}
					aliases={aliases}
					onOpenChange={(open) => !open && setNewFolderParent(null)}
					onSave={(path) => {
						commit({ virtualTags: { ...virtualTags, [path]: {} } });
						setNewFolderParent(null);
					}}
				/>
			)}

			{addingAliasFor && (
				<AddAliasDialog
					open
					tag={addingAliasFor}
					tags={tags}
					virtualTags={virtualTags}
					aliases={aliases}
					onOpenChange={(open) => !open && setAddingAliasFor(null)}
					onSave={(aliasPath, folder) => {
						// Declared, so the folder outlives the alias like one made with New folder.
						commit({
							...(folder && !virtualTags[folder]
								? { virtualTags: { ...virtualTags, [folder]: {} } }
								: {}),
							aliases: { ...aliases, [aliasPath]: { tag: addingAliasFor.id } },
						});
						setAddingAliasFor(null);
					}}
				/>
			)}
		</>
	);
}

function RenameTagsDialog({
	open,
	onOpenChange,
	tagIds,
	name: initialName,
	scope,
}: DialogProps & { tagIds: number[]; name: string; scope: Selector | null }) {
	const [name, setName] = useState(initialName);

	const handleSubmit = () => {
		const trimmed = name.trim();
		if (trimmed) void Tag.rename(tagIds, trimmed, scope);
		onOpenChange(false);
	};

	return (
		<PromptDialog
			open={open}
			onOpenChange={onOpenChange}
			title={scope ? t("Rename in other selections") : t("Rename tags")}
			value={name}
			onChange={setName}
			submitLabel={t("Rename")}
			onSubmit={handleSubmit}
		/>
	);
}

function EditTagDialog({
	open,
	onOpenChange,
	tag,
	commit,
	aliases,
}: DialogProps & {
	tag: { id: number; name: string; color: string };
	/** Routes the edit through the optimistic overlay. */
	commit: (edit: TagTreeEdit) => void;
	aliases: Record<string, Alias>;
}) {
	const close = () => onOpenChange(false);
	const [name, setName] = useState(tag.name);
	const [color, setColor] = useState(tag.color);
	const [bindings, setBindings] = useMapSetting("keyBindings");
	const [hotkey, setHotkey] = useState(() => getTagBindingKey(bindings ?? [], tag.id) ?? "");

	const globalConflicts = hotkey ? getConflicts("", hotkey) : [];
	const sharedTags = Tag.visible().filter(
		(t) => t.id !== tag.id && hotkey && getTagBindingKey(bindings ?? [], t.id) === hotkey,
	);

	const handleSave = () => {
		const newName = name.trim() || tag.name;
		const synced =
			newName !== tag.name &&
			syncAliasSegments(aliases, [{ id: tag.id, oldName: tag.name, newName }]);
		commit({
			tags: [{ id: tag.id, name: newName, color }],
			...(synced ? { aliases: synced } : {}),
		});
		const cur = bindings ?? [];
		if ((getTagBindingKey(cur, tag.id) ?? "") !== hotkey) {
			setBindings(withTagKeyBinding(cur, tag.id, hotkey));
		}
		close();
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent title={t("Edit tag")}>
				<DialogForm onSubmit={handleSave}>
					<div>
						{t("Rename:")}{" "}
						<TextInput
							type="text"
							value={name}
							onChange={(e) => setName(e.target.value)}
							autoFocus
						/>
					</div>
					<TagColorFields color={color} onChange={setColor} />
					<div className="edit-tag-modal__hotkey">
						<span>{t("Hotkey:")}</span>
						<HotkeyInput value={hotkey} onChange={setHotkey} />
						<Button disabled={!hotkey} onClick={() => setHotkey("")}>
							{t("Clear")}
						</Button>
						{(sharedTags.length > 0 || globalConflicts.length > 0) && (
							<p className="edit-tag-modal__hotkey-note">
								{sharedTags.length > 0 &&
									t("Toggles together with: {names}. ", {
										names: sharedTags.map((tag) => tag.name).join(", "),
									})}
								{globalConflicts.length > 0 && (
									<>
										{t('Overrides "{label}" while this map is open.', {
											label: t(globalConflicts[0].label),
										})}
									</>
								)}
							</p>
						)}
					</div>
					<DialogActions
						destructive={{
							label: t("Delete"),
							onClick: () => {
								void Tag.remove([tag.id]);
								close();
							},
							"data-qa": "tag-delete",
						}}
						primary={{ label: t("Save"), "data-qa": "tag-save" }}
					/>
				</DialogForm>
			</DialogContent>
		</Dialog>
	);
}

function TagColorFields({ color, onChange }: { color: string; onChange: (color: string) => void }) {
	return (
		<div className="edit-tag-modal__color">
			<span>{t("Color:")}</span>
			<HexColorInput className="text-input hex-color" prefixed color={color} onChange={onChange} />
			<HexColorPicker
				className="edit-tag-modal__color-picker"
				style={{ width: "100%" }}
				color={color}
				onChange={onChange}
			/>
		</div>
	);
}

function RenameFolderDialog({
	open,
	onOpenChange,
	path,
	onSave,
}: DialogProps & { path: string; onSave: (segment: string) => void }) {
	const segment = leafSegment(path);
	const [name, setName] = useState(segment);

	return (
		<PromptDialog
			open={open}
			onOpenChange={onOpenChange}
			title={t('Rename folder "{name}"', { name: segment })}
			value={name}
			onChange={setName}
			submitLabel={t("Rename")}
			onSubmit={() => onSave(name.trim() || segment)}
		/>
	);
}

/** Recolor tags in one color, or spread them along a gradient in the order the tree shows them. */
function RecolorTagsDialog({
	open,
	onOpenChange,
	color,
	tagIds,
	source,
	onSave,
}: DialogProps & {
	color: string;
	tagIds: number[];
	source: TagTreeSource;
	onSave: (tagColors: Pick<Tag, "id" | "color">[]) => void;
}) {
	const [mode, setMode] = useState<"color" | "gradient">("color");
	const [picked, setPicked] = useState(color);
	const [gradient, setGradient] = useState("turbo");
	const [reversed, setReversed] = useState(false);
	const ordered = inDisplayOrder(useTagTree(source), tagIds);

	const save = () => {
		if (mode === "color") return onSave(ordered.map((id) => ({ id, color: picked })));
		const { stops } = Gradients.find(gradient) ?? GRADIENTS[0];
		const colors = gradientSpread(reversed ? reverseStops(stops) : stops, ordered.length);
		onSave(ordered.map((id, i) => ({ id, color: rgbToHex(colors[i]) })));
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={t({ one: "Recolor {n} tag", other: "Recolor {n} tags" }, { n: tagIds.length })}
			>
				<SegmentedControl
					role="tabs"
					fill
					options={[
						{ value: "color", label: t("Color") },
						{ value: "gradient", label: t("Gradient") },
					]}
					value={mode}
					onChange={setMode}
				/>
				<DialogForm onSubmit={save}>
					{mode === "color" ? (
						<TagColorFields color={picked} onChange={setPicked} />
					) : (
						<>
							<GradientPicker value={gradient} onChange={setGradient} reversed={reversed} />
							<Checkbox checked={reversed} onChange={(e) => setReversed(e.target.checked)}>
								{t("Reverse")}
							</Checkbox>
						</>
					)}
					<DialogActions cancel primary={{ label: t("Save") }} />
				</DialogForm>
			</DialogContent>
		</Dialog>
	);
}

/** Color editor for a virtual tag-tree node (a folder path with no underlying tag).
 *  Persists to `MapSettings.virtualTags`; Reset clears the override back to inherited. */
function VirtualTagDialog({
	open,
	onOpenChange,
	path,
	color,
	onSave,
	onReset,
}: DialogProps & {
	path: string;
	color: string | null;
	onSave: (color: string, newSegment: string) => void;
	onReset: () => void;
}) {
	const [picked, setPicked] = useState(color ?? "#888888");
	const segment = leafSegment(path);
	const [name, setName] = useState(segment);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent title={t('Edit folder "{name}"', { name: segment })}>
				<DialogForm onSubmit={() => onSave(picked, name.trim() || segment)}>
					<div>
						{t("Rename:")}{" "}
						<TextInput
							type="text"
							value={name}
							onChange={(e) => setName(e.target.value)}
							autoFocus
						/>
					</div>
					<TagColorFields color={picked} onChange={setPicked} />
					<DialogActions
						destructive={{ label: t("Reset"), onClick: onReset, disabled: color == null }}
						primary={{ label: t("Save") }}
					/>
				</DialogForm>
			</DialogContent>
		</Dialog>
	);
}

/** Create a declared empty folder: a `MapSettings.virtualTags` entry whose path no tag
 *  passes through. buildTagTree seeds a folder node for it, so it persists until deleted.
 *  Slashes in the name create the whole chain at once. */
function NewFolderDialog({
	open,
	onOpenChange,
	parentPath,
	tags,
	virtualTags,
	aliases,
	onSave,
}: DialogProps & {
	parentPath: string;
	tags: Tag[];
	virtualTags: Record<string, VirtualTag>;
	aliases: Record<string, Alias>;
	onSave: (path: string) => void;
}) {
	const [name, setName] = useState("");

	// A new folder must claim a free slot.
	const occupied = useMemo(
		() => collectOccupiedPaths(tags, aliases, virtualTags),
		[tags, aliases, virtualTags],
	);

	const segment = normalizePath(name);
	const path = segment ? (parentPath ? `${parentPath}/${segment}` : segment) : "";
	const collision = !!path && occupied.has(path);

	return (
		<PromptDialog
			open={open}
			onOpenChange={onOpenChange}
			title={parentPath ? t('New folder in "{parent}"', { parent: parentPath }) : t("New folder")}
			value={name}
			onChange={setName}
			placeholder={t("Folder name")}
			error={collision ? t('"{path}" already exists in the tree', { path }) : null}
			canSubmit={!!path && !collision}
			submitLabel={t("Create")}
			onSubmit={() => onSave(path)}
		/>
	);
}

/** Place an existing tag at a second tree location. The alias keeps the tag's leaf name;
 *  the user picks the target folder. Persists to `MapSettings.aliases`. */
function AddAliasDialog({
	open,
	onOpenChange,
	tag,
	tags,
	virtualTags,
	aliases,
	onSave,
}: DialogProps & {
	tag: { id: number; name: string };
	tags: Tag[];
	virtualTags: Record<string, VirtualTag>;
	aliases: Record<string, Alias>;
	onSave: (aliasPath: string, folder: string) => void;
}) {
	const [folder, setFolder] = useState("");
	const segment = leafSegment(tag.name);

	// The alias slot must be free.
	const occupied = useMemo(
		() => collectOccupiedPaths(tags, aliases, virtualTags),
		[tags, aliases, virtualTags],
	);

	// Folder paths the user can nest under: ancestors of tags + virtual/alias folder nodes.
	const folderSuggestions = useMemo(() => {
		const set = new Set<string>();
		const addAncestors = (path: string) => {
			const parts = path.split("/");
			let p = "";
			for (let i = 0; i < parts.length - 1; i++) {
				p = p ? `${p}/${parts[i]}` : parts[i];
				set.add(p);
			}
		};
		for (const t of tags) addAncestors(t.name);
		for (const k of Object.keys(virtualTags)) set.add(k);
		for (const k of Object.keys(aliases)) addAncestors(k);
		return [...set]
			.filter((p) => matches(folder, p))
			.sort()
			.slice(0, 50);
	}, [tags, virtualTags, aliases, folder]);

	const trimmed = folder.trim().replace(/^\/+|\/+$/g, "");
	const aliasPath = trimmed ? `${trimmed}/${segment}` : segment;
	const collision = occupied.has(aliasPath);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent title={t('Alias "{name}"', { name: segment })} size="sm">
				<DialogForm onSubmit={() => !collision && onSave(aliasPath, trimmed)}>
					<Field
						label={t("Target folder")}
						hint={
							collision ? (
								<Hint tone="error">
									{t('"{path}" already exists in the tree', { path: aliasPath })}
								</Hint>
							) : (
								<>
									{t("Appears as")} <strong>{aliasPath}</strong>
								</>
							)
						}
					>
						<SuggestInput
							value={folder}
							onChange={setFolder}
							suggestions={folderSuggestions}
							onPick={setFolder}
							renderItem={(p) => p}
							getKey={(p) => p}
							placeholder={t("e.g. Europe/France (blank = top level)")}
							portal
							autoFocus
							pickOnEnter={false}
						/>
					</Field>
					<DialogActions cancel primary={{ label: t("Add alias"), disabled: collision }} />
				</DialogForm>
			</DialogContent>
		</Dialog>
	);
}

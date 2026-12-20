import type { Alias, VirtualTag } from "@/bindings.gen";
import { useMemo } from "react";
import type { TagSortMode } from "@/types";
import { Store } from "@/store/store";
import { Tag } from "@/store/tag";
import { Query } from "@/store/query";
import { any, tagSelector } from "@/store/selections";
import { useSetting } from "@/store/settings";
import { useAsyncSticky } from "@/lib/hooks/useAsync";
import { rgbToHex } from "@/lib/util/color";
import type { TagFolderColorMode } from "@/store/settings";
import { getLocal, setLocal } from "@/lib/hooks/useLocalStorage";
import { dropZone } from "@/lib/util/dom";
import {
	isAtOrUnder,
	leafSegment,
	rebasePath,
	PathTree,
	type PathTreeNode,
} from "@/lib/util/paths";
import { Tree } from "@/lib/util/tree";

const EXPANDED_KEY = "tagTreeExpanded";

/** The sidebar's persisted expanded-folder set. Other tag-tree surfaces (e.g. the
 *  doclink assign dialog) read it to open matching the sidebar; only the sidebar writes. */
export function loadExpanded(): Set<string> {
	return new Set(getLocal<string[]>(EXPANDED_KEY, []));
}

export function saveExpanded(set: Set<string>) {
	setLocal(EXPANDED_KEY, [...set]);
}

export interface TagTreeNode extends PathTreeNode<TagTreeNode> {
	tag: Tag | null;
	inheritedColor: string;
	/** This node's own tag and every tag under it, aliases included. */
	subtreeTagIds: number[];
	/** Locations holding any of `subtreeTagIds`, each counted once; null while a folder's
	 *  count is unknown. */
	count: number | null;
	/** Min `order` across the subtree's tags and aliases, for "default" sort parity with flat
	 *  mode. A subtree with neither (declared empty folders) sorts by its own stored order, else
	 *  last. */
	sortOrder: number;
	/** A synthetic leaf placing a real tag at a second tree location. Reuses `tag`, and keeps a
	 *  place in the order of its own. */
	isAlias: boolean;
}

/** A terminal tag — no children — renders as a flat pill, not a folder row. A childless
 *  tagless node is a declared empty folder (a virtualTags key no tag passes through) and
 *  renders as a folder row; filtering can also leave transient tagless nodes behind. */
export const isLeafTag = (n: TagTreeNode) => n.children.length === 0 && n.tag != null;

/** Every occupied tree path (tags, aliases, declared folders + all their ancestors) --
 *  mirrors buildTagTree's occupancy, so a free slot here is a free slot in the tree. */
export function collectOccupiedPaths(
	tags: Tag[],
	aliases: Record<string, Alias>,
	virtualTags: Record<string, VirtualTag>,
): Set<string> {
	const set = new Set<string>();
	const addPrefixes = (path: string) => {
		let p = "";
		for (const s of path.split("/")) {
			p = p ? `${p}/${s}` : s;
			set.add(p);
		}
	};
	for (const t of tags) addPrefixes(t.name);
	for (const k of Object.keys(aliases)) addPrefixes(k);
	for (const k of Object.keys(virtualTags)) addPrefixes(k);
	return set;
}

/** Location counts a tree is built with: each tag's own, and each folder's by path. */
export interface TagTreeCounts {
	tags: Record<number, number>;
	folders: ReadonlyMap<string, number>;
}

/** How a colorless folder row gets its color: `direct` uses `color` as-is; `firstChild`
 *  inherits the first own-colored descendant in display order, `color` as fallback. */
export interface FolderColorOpts {
	mode: TagFolderColorMode;
	color: string;
}
const DEFAULT_FOLDER_COLOR: FolderColorOpts = { mode: "direct", color: "#888888" };

/** Walk/create the node chain for `parts`, returning the leaf node. */
function ensurePath(root: TagTreeNode[], parts: string[]): TagTreeNode {
	return PathTree.ensure(root, parts, (segment, fullPath, parentPath) => ({
		segment,
		fullPath,
		parentPath,
		tag: null,
		inheritedColor: "",
		children: [],
		subtreeTagIds: [],
		count: null,
		sortOrder: 0,
		isAlias: false,
	}));
}

/** Build the nested tag tree from `/`-delimited tag names. Within each level, leaf tags
 *  are floated above sub-branches so they render as a flat pill group above folder rows.
 *  `virtualTags` colors folder nodes that have no underlying tag (keyed by full path).
 *  `split: false` renders the flat view: each tag name is a single leaf ("/" is literal
 *  text, no folders), and aliases/virtualTags don't apply. */
export function buildTagTree(
	tags: Tag[],
	sortMode: TagSortMode,
	counts: TagTreeCounts,
	virtualTags: Record<string, VirtualTag> = {},
	aliases: Record<string, Alias> = {},
	split = true,
	folderColor: FolderColorOpts = DEFAULT_FOLDER_COLOR,
): TagTreeNode[] {
	const root: TagTreeNode[] = [];

	for (const tag of tags) {
		const leaf = ensurePath(root, split ? tag.name.split("/") : [tag.name]);
		if (!leaf.tag) leaf.tag = tag;
	}

	// Insert alias leaves: a real tag placed at a second path. Skip a dangling alias
	// (tag deleted) or one whose path is already occupied by any real node - an alias only
	// fills a free leaf slot, never clobbers (and never leaves a stray empty folder).
	if (split) {
		const tagById = new Map(tags.map((t) => [t.id, t]));
		for (const [aliasPath, alias] of Object.entries(aliases)) {
			const tag = tagById.get(alias.tag);
			if (!tag || PathTree.at(root, aliasPath)) continue;
			const leaf = ensurePath(root, aliasPath.split("/"));
			leaf.tag = tag;
			leaf.isAlias = true;
		}

		// Seed declared folders: every virtualTags key gets a folder node even when no
		// tag path passes through it, so empty folders exist without scaffolding tags.
		for (const path of Object.keys(virtualTags)) {
			ensurePath(root, path.split("/"));
		}
	}

	Tree.fold(root, (node, childOrders: number[]) => {
		node.subtreeTagIds = [
			...(node.tag ? [node.tag.id] : []),
			...node.children.flatMap((child) => child.subtreeTagIds),
		];
		node.count =
			node.children.length > 0
				? (counts.folders.get(node.fullPath) ?? null)
				: node.tag
					? (counts.tags[node.tag.id] ?? 0)
					: 0;
		const own = (node.isAlias ? aliases[node.fullPath]?.order : null) ?? node.tag?.order;
		const minOrder = Math.min(own ?? Number.POSITIVE_INFINITY, ...childOrders);
		const order =
			node.subtreeTagIds.length === 0 ? (virtualTags[node.fullPath]?.order ?? minOrder) : minOrder;
		node.sortOrder = order === Number.POSITIVE_INFINITY ? Number.MAX_SAFE_INTEGER : order;
		return node.sortOrder;
	});

	// Each level mirrors flat-mode ordering (name / amount / default), with `segment` as the
	// tiebreaker, and leaf tags float above sub-branches so they render as one pill group
	// above the folder rows (the userscript's structure).
	Tree.sortLevels(root, (a, b) => {
		const leafFirst = Number(isLeafTag(b)) - Number(isLeafTag(a));
		if (leafFirst !== 0) return leafFirst;
		if (sortMode === "amount") {
			const d = (b.count ?? 0) - (a.count ?? 0);
			if (d !== 0) return d;
		} else if (sortMode === "default") {
			const d = a.sortOrder - b.sortOrder;
			if (d !== 0) return d;
		}
		return a.segment.localeCompare(b.segment);
	});

	// After sorting, so firstChild mode sees descendants in display order. A real tag's color
	// wins, then a virtual-tag color for the path, then the derived or inherited one.
	const ownColorOf = (node: TagTreeNode) =>
		node.tag?.color ?? virtualTags[node.fullPath]?.color ?? null;
	Tree.inherit(
		root,
		(node, parentColor: string | null) => {
			const derived =
				folderColor.mode === "firstChild"
					? (Tree.walk([node])
							.map(ownColorOf)
							.find((c) => c) ?? null)
					: ownColorOf(node);
			node.inheritedColor = derived ?? parentColor ?? folderColor.color;
			return node.inheritedColor;
		},
		null,
	);

	return root;
}

/** What a tag tree is built from. */
export interface TagTreeSource {
	tags: Tag[];
	/** false = flat view: every tag name is a single leaf pill, no folders. */
	split: boolean;
	sortMode: TagSortMode;
	virtualTags: Record<string, VirtualTag>;
	aliases: Record<string, Alias>;
}

const NO_FOLDER_COUNTS: ReadonlyMap<string, number> = new Map();

/** The tag tree as the sidebar shows it, each node carrying its location count. A folder's
 *  count comes from the store, so a location holding several of its tags counts once. */
export function useTagTree({
	tags,
	split,
	sortMode,
	virtualTags,
	aliases,
}: TagTreeSource): TagTreeNode[] {
	const folderColorMode = useSetting("tagFolderColorMode");
	const folderColorRgb = useSetting("tagFolderColor");
	const tagCounts = Store.use(() => Tag.counts());
	const folderCounts =
		useAsyncSticky(async () => {
			const tree = buildTagTree(
				tags,
				"name",
				{ tags: tagCounts, folders: NO_FOLDER_COUNTS },
				virtualTags,
				aliases,
				split,
			);
			const folders = Tree.walk(tree).filter((node) => node.children.length > 0);
			const counts = await Query.read(
				folders.map((folder) => any(...folder.subtreeTagIds.map(tagSelector))),
				{ kind: "count" },
			);
			return new Map(folders.map((folder, i) => [folder.fullPath, counts[i]]));
		}, [tags, virtualTags, aliases, split, tagCounts]).ok() ?? NO_FOLDER_COUNTS;
	return useMemo(
		() =>
			buildTagTree(
				tags,
				sortMode,
				{ tags: tagCounts, folders: folderCounts },
				virtualTags,
				aliases,
				split,
				{
					mode: folderColorMode,
					color: rgbToHex(folderColorRgb),
				},
			),
		[
			tags,
			sortMode,
			tagCounts,
			folderCounts,
			virtualTags,
			aliases,
			split,
			folderColorMode,
			folderColorRgb,
		],
	);
}

/** Tag ids to toggle for a shift-click range over the tree's visible rows. Unions the
 *  subtree ids of every row in the [anchor, target] span, de-duped, but excludes the
 *  anchor's own subtree — those were selected by the anchor click, and (when the anchor
 *  is an expanded parent) its child rows sit inside the span, so toggling them would undo it. */
export function rangeToggleTagIds(
	rows: TagTreeNode[],
	anchorIdx: number,
	targetIdx: number,
): number[] {
	const lo = Math.min(anchorIdx, targetIdx);
	const hi = Math.max(anchorIdx, targetIdx);
	const exclude = new Set(rows[anchorIdx].subtreeTagIds);
	const ids = new Set<number>();
	for (let i = lo; i <= hi; i++) {
		for (const id of rows[i].subtreeTagIds) {
			if (!exclude.has(id)) ids.add(id);
		}
	}
	return [...ids];
}

/** `ids` in the order `tree` shows them, each once, collapsed folders included. */
export function inDisplayOrder(tree: TagTreeNode[], ids: readonly number[]): number[] {
	const wanted = new Set(ids);
	return [
		...new Set(Tree.walk(tree).flatMap((n) => (n.tag && wanted.has(n.tag.id) ? [n.tag.id] : []))),
	];
}

/** Tags a context menu on `node` acts on: every selected tag when the row reads as selected,
 *  otherwise just the node's subtree. A selected folder always brings its subtree. */
export function menuTargetTagIds(node: TagTreeNode, selectedTagIds: ReadonlySet<number>): number[] {
	if (!isEffectivelySelected(node, selectedTagIds)) return [...new Set(node.subtreeTagIds)];
	return [...new Set([...selectedTagIds, ...node.subtreeTagIds])];
}

export interface TagNameChange {
	id: number;
	name: string;
}

/** An alias leaf displays its path's last segment, fixed at creation from the tag's leaf
 *  name. When a tag's leaf name changes, rewrite the last segment of every alias key
 *  pointing at it so the alias keeps showing the tag's name. Returns null when no alias
 *  changed. Collisions merge last-write-wins, same as cascadeRename. */
export function syncAliasSegments(
	aliases: Record<string, Alias>,
	renames: { id: number; oldName: string; newName: string }[],
): Record<string, Alias> | null {
	const byId = new Map(
		renames.filter((r) => leafSegment(r.oldName) !== leafSegment(r.newName)).map((r) => [r.id, r]),
	);
	if (byId.size === 0) return null;
	let changed = false;
	const next: Record<string, Alias> = {};
	for (const [path, alias] of Object.entries(aliases)) {
		const r = byId.get(alias.tag);
		if (r) {
			const parts = path.split("/");
			parts[parts.length - 1] = leafSegment(r.newName);
			next[parts.join("/")] = alias;
			changed = true;
		} else {
			next[path] = alias;
		}
	}
	return changed ? next : null;
}

/** Rewrite the path prefix `oldPrefix` -> `newPrefix` across every tag and virtual-tag
 *  key whose path is `oldPrefix` itself or sits under it (`oldPrefix/...`). Used to rename
 *  a tag-tree folder and cascade to its descendants. Returns the tag renames plus the
 *  rewritten virtualTags map. Collisions (target path already exists) just merge -- last
 *  write wins -- which is the intended folder-merge behavior. */
export function cascadeRename(
	oldPrefix: string,
	newPrefix: string,
	tags: Tag[],
	virtualTags: Record<string, VirtualTag>,
	aliases: Record<string, Alias> = {},
): {
	tagRenames: TagNameChange[];
	virtualTags: Record<string, VirtualTag>;
	aliases: Record<string, Alias>;
} {
	const moved = newPrefix !== oldPrefix;
	const rewrite = (s: string) => (moved ? rebasePath(s, oldPrefix, newPrefix) : null);

	const tagRenames: TagNameChange[] = [];
	for (const t of tags) {
		const next = rewrite(t.name);
		if (next !== null && next !== t.name) tagRenames.push({ id: t.id, name: next });
	}

	const nextVirtual: Record<string, VirtualTag> = {};
	for (const [path, cfg] of Object.entries(virtualTags)) {
		nextVirtual[rewrite(path) ?? path] = cfg;
	}

	// Alias keys are tree paths too — move any sitting at or under the renamed folder.
	let nextAliases: Record<string, Alias> = {};
	for (const [path, alias] of Object.entries(aliases)) {
		nextAliases[rewrite(path) ?? path] = alias;
	}

	// Only the tag at exactly `oldPrefix` gets a new leaf segment (descendants keep
	// theirs), so aliases pointing at it need their displayed segment synced too.
	const rootTag = moved ? tags.find((t) => t.name === oldPrefix) : undefined;
	if (rootTag) {
		nextAliases =
			syncAliasSegments(nextAliases, [
				{ id: rootTag.id, oldName: oldPrefix, newName: newPrefix },
			]) ?? nextAliases;
	}

	return { tagRenames, virtualTags: nextVirtual, aliases: nextAliases };
}

/** Whether the sibling block `dragPaths` may land among the children of `targetPath`: the
 *  target is the top level or a folder (branch or declared empty folder) outside the block
 *  and its subtrees. A name already taken in the target is allowed for a tag -- the rename
 *  that follows merges the two tags, as typing the same path in the rename dialog does --
 *  but not for an alias, which has no tag of its own to merge. */
function canLandIn(tree: TagTreeNode[], dragPaths: string[], targetPath: string): boolean {
	if (targetPath !== "") {
		const target = PathTree.at(tree, targetPath);
		if (!target || isLeafTag(target) || target.isAlias) return false;
	}
	const nodes = dragPaths.map((p) => PathTree.at(tree, p));
	if (nodes.length === 0 || nodes.some((n) => !n)) return false;
	const taken = new Set(siblingsAt(tree, targetPath).map((n) => n.segment));
	if (nodes.some((n) => n!.isAlias && n!.parentPath !== targetPath && taken.has(n!.segment)))
		return false;
	return !dragPaths.some((p) => isAtOrUnder(targetPath, p));
}

/** Whether the sibling block `dragPaths` may drop INTO folder `targetPath`: it may land
 *  there, and the target isn't the block's current parent (no-op). */
export const canDropInto = (tree: TagTreeNode[], dragPaths: string[], targetPath: string) =>
	canLandIn(tree, dragPaths, targetPath) &&
	PathTree.at(tree, dragPaths[0])!.parentPath !== targetPath;

/** Into a folder, or beside a node under `parent`. */
export type DropTarget =
	| { path: string; position: "into" }
	| { path: string; position: "before" | "after"; parent: string };

/** Where a drag of the block grabbed at `src` lands when the pointer is over `node`, `at`
 *  of the way along it. The middle half of a folder row drops into it, and its edges, like
 *  either half of a pill, place the block beside it, moving it to that level when it comes
 *  from another. Null when `node` is no target. */
export function hoverDrop(
	tree: TagTreeNode[],
	block: ReadonlySet<string>,
	src: TagTreeNode,
	node: TagTreeNode,
	at: number,
	reorder: boolean,
): DropTarget | null {
	if (block.has(node.fullPath)) return null;
	const paths = [...block];
	const into = !isLeafTag(node) && canDropInto(tree, paths, node.fullPath);
	const position = dropZone(at, into);
	if (position === "on") return { path: node.fullPath, position: "into" };
	const sameKind = isLeafTag(src) === isLeafTag(node);
	if (sameKind || !isLeafTag(node)) {
		const parent = node.parentPath;
		if (parent === src.parentPath) {
			if (reorder && sameKind) return { path: node.fullPath, position, parent };
		} else if (canDropInto(tree, paths, parent)) {
			return reorder
				? { path: node.fullPath, position, parent }
				: { path: parent, position: "into" };
		}
	}
	return into ? { path: node.fullPath, position: "into" } : null;
}

/** The full tag order, and the aliases and declared empty folders re-placed among it. */
export interface FlatOrder {
	orderedIds: number[];
	virtualTags: Record<string, VirtualTag>;
	aliases: Record<string, Alias>;
}

/** A node placed among the tags by its path: an alias, or a folder with no tags. */
type PathItem = { alias: string } | { folder: string };

/** A tag or a path item, in display order. */
type FlatItem = { tagId: number } | PathItem;

/** One DFS step: a node's own place, or the node itself when its subtree holds no tags. */
function flatItem(
	n: TagTreeNode,
	path = n.fullPath,
	empty = n.subtreeTagIds.length === 0,
): FlatItem | null {
	if (n.isAlias) return { alias: path };
	if (n.tag) return { tagId: n.tag.id };
	return empty ? { folder: path } : null;
}

/** The tag ids in order, and every alias and declared empty folder among them placed on the
 *  same scale: a reorder gives the tag at position k order k, so a path item just before it
 *  sits between k-1 and k. */
function flatten(
	items: FlatItem[],
	virtualTags: Record<string, VirtualTag>,
	aliases: Record<string, Alias>,
): FlatOrder {
	const orderedIds: number[] = [];
	const next = { virtualTags: { ...virtualTags }, aliases: { ...aliases } };
	let pending: PathItem[] = [];
	const place = () => {
		const k = orderedIds.length;
		pending.forEach((item, j) => {
			const order = k - 1 + (j + 1) / (pending.length + 1);
			if ("alias" in item) next.aliases[item.alias] = { ...next.aliases[item.alias], order };
			else next.virtualTags[item.folder] = { ...next.virtualTags[item.folder], order };
		});
		pending = [];
	};
	for (const item of items) {
		if ("tagId" in item) {
			place();
			orderedIds.push(item.tagId);
		} else if ("alias" in item ? item.alias in aliases : item.folder in virtualTags) {
			pending.push(item);
		}
	}
	place();
	return { orderedIds, ...next };
}

export interface TagMoveResult extends FlatOrder {
	tagRenames: TagNameChange[];
	/** Old -> new path for each moved branch, for remapExpanded. */
	pathRemaps: [string, string][];
}

/** Move the sibling block `dragPaths` to `drop`: into a folder (`""` is the top level), or
 *  beside a node, on the block's own level or another. cascadeRename each block member to
 *  `<target>/<segment>` (tags, virtualTags, and alias keys all follow), and rebase the
 *  global order so the block lands contiguously beside the anchor, or at the end of the
 *  target's children, keeping its relative order. Returns null when the drop isn't allowed. */
export function moveBlock(
	tree: TagTreeNode[],
	dragPaths: string[],
	drop: DropTarget,
	tags: Tag[],
	virtualTags: Record<string, VirtualTag>,
	aliases: Record<string, Alias>,
): TagMoveResult | null {
	const anchor = drop.position === "into" ? null : drop;
	const targetPath = anchor ? anchor.parent : drop.path;
	const allowed = anchor
		? canLandIn(tree, dragPaths, targetPath) &&
			!dragPaths.includes(anchor.path) &&
			PathTree.at(tree, anchor.path)?.parentPath === targetPath
		: canDropInto(tree, dragPaths, targetPath);
	if (!allowed) return null;
	const nodes = dragPaths.map((p) => PathTree.at(tree, p)!);

	// Block members are siblings (disjoint prefixes), so the cascades never overlap.
	let workingTags = tags;
	let workingVT = virtualTags;
	let workingAliases = aliases;
	const renameById = new Map<number, string>();
	const pathRemaps: [string, string][] = [];
	for (const node of nodes) {
		const newPath = targetPath === "" ? node.segment : `${targetPath}/${node.segment}`;
		const res = cascadeRename(node.fullPath, newPath, workingTags, workingVT, workingAliases);
		for (const r of res.tagRenames) renameById.set(r.id, r.name);
		workingTags = workingTags.map((t) => {
			const next = res.tagRenames.find((r) => r.id === t.id);
			return next ? { ...t, name: next.name } : t;
		});
		workingVT = res.virtualTags;
		workingAliases = res.aliases;
		if (node.children.length > 0 && newPath !== node.fullPath)
			pathRemaps.push([node.fullPath, newPath]);
	}

	const dragSet = new Set(dragPaths);
	const carries = nodes.some((b) => b.subtreeTagIds.length > 0);
	const moves = (n: TagTreeNode) => dragPaths.some((p) => isAtOrUnder(n.fullPath, p));
	// Whether a node that stays put holds no tags or aliases once the block has left it and landed.
	const emptyAfterMove = (n: TagTreeNode) =>
		Tree.walk([n]).every((m) => !m.tag || moves(m)) &&
		!(carries && isAtOrUnder(targetPath, n.fullPath));
	const items: FlatItem[] = [];
	const push = (item: FlatItem | null) => item && items.push(item);
	// A moved node's folders are keyed by their new path in `workingVT`.
	const emitSubtree = (n: TagTreeNode, oldRoot: string, newRoot: string) => {
		push(flatItem(n, newRoot + n.fullPath.slice(oldRoot.length)));
		for (const c of n.children) emitSubtree(c, oldRoot, newRoot);
	};
	const emitBlock = () => {
		for (const b of nodes) {
			const newPath = targetPath === "" ? b.segment : `${targetPath}/${b.segment}`;
			emitSubtree(b, b.fullPath, newPath);
		}
	};
	const before = anchor?.position === "before" ? anchor.path : null;
	const after = anchor ? (anchor.position === "after" ? anchor.path : null) : targetPath;
	const walk = (level: TagTreeNode[]) => {
		for (const n of level) {
			if (dragSet.has(n.fullPath)) continue;
			if (n.fullPath === before) emitBlock();
			push(flatItem(n, n.fullPath, emptyAfterMove(n)));
			walk(n.children);
			if (n.fullPath === after) emitBlock();
		}
	};
	walk(tree);
	if (after === "") emitBlock();
	return {
		...flatten(items, workingVT, workingAliases),
		tagRenames: [...renameById].map(([id, name]) => ({ id, name })),
		pathRemaps,
	};
}

function siblingsAt(tree: TagTreeNode[], parent: string): TagTreeNode[] {
	return parent === "" ? tree : (PathTree.at(tree, parent)?.children ?? tree);
}

/** Whether a row reads as selected: its own tag is, or every tag in its subtree is. A subtree
 *  with no tags (an empty folder) never is. */
export const isEffectivelySelected = (n: TagTreeNode, sel: ReadonlySet<number>): boolean =>
	(n.tag != null && sel.has(n.tag.id)) ||
	(n.subtreeTagIds.length > 0 && n.subtreeTagIds.every((id) => sel.has(id)));

/** The sibling paths a ctrl+drag carries as one block: the grabbed node plus every
 *  effectively-selected sibling of the same kind (pill vs folder row), in sibling order. */
export function collectDragBlock(
	tree: TagTreeNode[],
	grabbed: TagTreeNode,
	selectedTagIds: ReadonlySet<number>,
): string[] {
	const grabbedIsLeaf = isLeafTag(grabbed);
	return siblingsAt(tree, grabbed.parentPath)
		.filter(
			(n) =>
				n.fullPath === grabbed.fullPath ||
				(isLeafTag(n) === grabbedIsLeaf && isEffectivelySelected(n, selectedTagIds)),
		)
		.map((n) => n.fullPath);
}

/** Where `node` lands moved a single slot among its siblings (-1 up, +1 down), or null at
 *  either end. Keyboard counterpart to a drag reorder. */
export function stepDrop(tree: TagTreeNode[], node: TagTreeNode, delta: -1 | 1): DropTarget | null {
	const siblings = siblingsAt(tree, node.parentPath);
	const from = siblings.findIndex((n) => n.fullPath === node.fullPath);
	const neighbour = from === -1 ? undefined : siblings[from + delta];
	if (!neighbour) return null;
	return {
		path: neighbour.fullPath,
		position: delta < 0 ? "before" : "after",
		parent: node.parentPath,
	};
}

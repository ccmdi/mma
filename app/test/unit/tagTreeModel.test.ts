import { describe, it, expect } from "vitest";
import type { Tag } from "@/types";
import {
	rangeToggleTagIds,
	menuTargetTagIds,
	inDisplayOrder,
	stepDrop,
	collectDragBlock,
	canDropInto,
	moveBlock,
	hoverDrop,
	buildTagTree,
	cascadeRename,
	syncAliasSegments,
	isLeafTag,
	type TagTreeNode,
	type TagTreeCounts,
	type FolderColorOpts,
	type FlatOrder,
	type DropTarget,
} from "@/components/editor/tags/tagTreeModel";
import type { VirtualTag } from "@/bindings.gen";
import { findNode, mkTag, segs, unplaced } from "./fixtures/tagFixtures";
import { PathTree } from "@/lib/util/paths";

const NO_COUNTS: TagTreeCounts = { tags: {}, folders: new Map() };

const abc = [mkTag(1, "a"), mkTag(2, "b"), mkTag(3, "c")];
const abcde = [...abc, mkTag(4, "d"), mkTag(5, "e")];
/** Leaves float above folders, so `q` renders (and orders) before folder `p`. */
const pxyzq = [mkTag(10, "p/x"), mkTag(11, "p/y"), mkTag(12, "p/z"), mkTag(20, "q")];
const beside = (path: string, position: "before" | "after", parent = ""): DropTarget => ({
	path,
	position,
	parent,
});
/** The order after moving `paths` to `drop` in the tree built from `tags`. */
const movedOrder = (tags: Tag[], paths: string[], drop: DropTarget) =>
	moveBlock(buildTagTree(tags, "default", NO_COUNTS), paths, drop, tags, {}, {})?.orderedIds ??
	null;

describe("PathTree.expand", () => {
	const tree = buildTagTree(
		[
			mkTag(1, "A/leaf"),
			mkTag(2, "A/B/leaf"),
			mkTag(3, "A/B/C/leaf"),
			mkTag(4, "A/X/leaf"),
			mkTag(5, "D/E/leaf"),
		],
		"default",
		NO_COUNTS,
	);

	it("toggles one folder without changing other expanded paths", () => {
		expect(PathTree.expand(tree, new Set(["D"]), { kind: "toggle", path: "A" })).toEqual(
			new Set(["D", "A"]),
		);
		expect(PathTree.expand(tree, new Set(["A", "A/B"]), { kind: "toggle", path: "A" })).toEqual(
			new Set(["A/B"]),
		);
	});

	it("expands every folder in a collapsed subtree", () => {
		expect(PathTree.expand(tree, new Set(["D"]), { kind: "toggle-subtree", path: "A" })).toEqual(
			new Set(["D", "A", "A/B", "A/B/C", "A/X"]),
		);
	});

	it("collapses every expanded path in an open subtree", () => {
		expect(
			PathTree.expand(tree, new Set(["A", "A/B", "A/B/C", "A/gone", "AB", "D"]), {
				kind: "toggle-subtree",
				path: "A",
			}),
		).toEqual(new Set(["AB", "D"]));
	});

	it("opens one folder and closes only its expanded siblings", () => {
		expect(
			PathTree.expand(tree, new Set(["A", "A/X", "A/X/deep", "D"]), {
				kind: "isolate",
				path: "A/B",
				parentPath: "A",
			}),
		).toEqual(new Set(["A", "A/X/deep", "D", "A/B"]));
	});
});

describe("rangeToggleTagIds", () => {
	const pick = (tree: TagTreeNode[], paths: string[]) => paths.map((p) => findNode(tree, p)!);
	const flat = buildTagTree(
		[mkTag(1, "a"), mkTag(2, "b"), mkTag(3, "c"), mkTag(4, "d")],
		"default",
		NO_COUNTS,
	);
	const rows = pick(flat, ["a", "b", "c", "d"]);

	it("collects rows between anchor and target, excluding the anchor", () => {
		expect(rangeToggleTagIds(rows, 0, 2)).toEqual([2, 3]);
	});

	it("is direction-agnostic (anchor below target)", () => {
		expect(rangeToggleTagIds(rows, 3, 1)).toEqual([2, 3]);
	});

	it("returns empty when anchor equals target", () => {
		expect(rangeToggleTagIds(rows, 1, 1)).toEqual([]);
	});

	it("unions and de-dupes subtree ids across rows (parent + child overlap)", () => {
		const tree = buildTagTree(
			[mkTag(10, "x"), mkTag(20, "P"), mkTag(21, "P/a"), mkTag(22, "P/b")],
			"default",
			NO_COUNTS,
			{},
			unplaced({ "Q/a": 21 }),
		);
		expect(rangeToggleTagIds(pick(tree, ["x", "P", "Q"]), 0, 2)).toEqual([20, 21, 22]);
	});

	it("does not re-toggle the anchor's descendants when it's an expanded parent", () => {
		const tree = buildTagTree(
			[mkTag(1, "P"), mkTag(2, "P/a"), mkTag(3, "P/b"), mkTag(9, "z")],
			"default",
			NO_COUNTS,
		);
		expect(rangeToggleTagIds(pick(tree, ["P", "P/a", "P/b", "z"]), 0, 3)).toEqual([9]);
	});
});

describe("menuTargetTagIds", () => {
	const tree = buildTagTree(
		[mkTag(1, "F"), mkTag(2, "F/a"), mkTag(3, "F/b"), mkTag(4, "c"), mkTag(5, "d"), mkTag(6, "e")],
		"default",
		NO_COUNTS,
	);
	const folder = findNode(tree, "F")!;
	const leaf = findNode(tree, "c")!;

	it("takes the subtree of a node outside the tag selection", () => {
		expect(menuTargetTagIds(folder, new Set([4, 5]))).toEqual([1, 2, 3]);
		expect(menuTargetTagIds(leaf, new Set([1, 2, 3]))).toEqual([4]);
	});

	it("takes every selected tag when the node is selected", () => {
		expect(menuTargetTagIds(leaf, new Set([4, 5, 6]))).toEqual([4, 5, 6]);
	});

	it("keeps a selected folder's subtree even when only its own tag is selected", () => {
		expect(menuTargetTagIds(folder, new Set([1, 5]))).toEqual([1, 5, 2, 3]);
	});

	it("names a tag once when an alias repeats it in the subtree", () => {
		const aliased = buildTagTree(
			[mkTag(1, "F"), mkTag(2, "F/a")],
			"default",
			NO_COUNTS,
			{},
			unplaced({ "F/b": 2 }),
		);
		expect(menuTargetTagIds(findNode(aliased, "F")!, new Set())).toEqual([1, 2]);
	});
});

describe("inDisplayOrder", () => {
	it("orders ids as the tree shows them, leaves above folders, collapsed folders included", () => {
		const tree = buildTagTree(pxyzq, "name", NO_COUNTS);
		expect(inDisplayOrder(tree, [12, 20, 10, 11])).toEqual([20, 10, 11, 12]);
	});

	it("follows the sort mode", () => {
		const counts = { tags: { 1: 1, 2: 9, 3: 5 }, folders: new Map() };
		expect(inDisplayOrder(buildTagTree(abc, "amount", counts), [1, 2, 3])).toEqual([2, 3, 1]);
	});

	it("names an aliased tag once, at its first place", () => {
		const aliased = buildTagTree(
			[mkTag(1, "F/a"), mkTag(2, "b")],
			"name",
			NO_COUNTS,
			{},
			unplaced({ "A/b": 2 }),
		);
		expect(inDisplayOrder(aliased, [1, 2])).toEqual([2, 1]);
	});

	it("leaves out ids the tree does not hold", () => {
		expect(inDisplayOrder(buildTagTree(abc, "name", NO_COUNTS), [3, 99, 1])).toEqual([1, 3]);
	});
});

describe("moveBlock on the block's own level", () => {
	it("moves a root sibling after another", () => {
		expect(movedOrder(abc, ["a"], beside("c", "after"))).toEqual([2, 3, 1]);
	});

	it("moves a root sibling before another", () => {
		expect(movedOrder(abc, ["c"], beside("a", "before"))).toEqual([3, 1, 2]);
	});

	it("reorders within a parent and preserves other subtrees + relative order", () => {
		expect(movedOrder(pxyzq, ["p/z"], beside("p/x", "before", "p"))).toEqual([20, 12, 10, 11]);
	});

	it("renames nothing and remaps no path", () => {
		const tags = [mkTag(1, "F/u"), mkTag(2, "G/v")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		const move = moveBlock(tree, ["G"], beside("F", "before"), tags, {}, {})!;
		expect(move.tagRenames).toEqual([]);
		expect(move.pathRemaps).toEqual([]);
		expect(move.orderedIds).toEqual([2, 1]);
	});

	it("returns null when the anchor isn't a child of the drop's parent", () => {
		expect(movedOrder(pxyzq, ["p/x"], beside("q", "after", "p"))).toBeNull();
	});

	it("returns null when the anchor is in the block", () => {
		expect(movedOrder(abc, ["a"], beside("a", "after"))).toBeNull();
		expect(movedOrder(abc, ["a", "c"], beside("c", "after"))).toBeNull();
	});

	it("does not emit an alias leaf's id (the real leaf owns it)", () => {
		const tags = [mkTag(1, "a"), mkTag(3, "c")];
		const aliases = unplaced({ b: 1 });
		const withAlias = buildTagTree(tags, "default", NO_COUNTS, {}, aliases);
		expect(findNode(withAlias, "b")!.isAlias).toBe(true);
		const move = moveBlock(withAlias, ["a"], beside("c", "after"), tags, {}, aliases);
		expect(move?.orderedIds).toEqual([3, 1]);
	});

	it("treats a root leaf whose name contains '/' as a root sibling (no-split flat view)", () => {
		const tags = [mkTag(1, "Europe"), mkTag(2, "Europe/France"), mkTag(3, "Red"), mkTag(4, "Blue")];
		const flat = buildTagTree(tags, "default", NO_COUNTS, {}, {}, false);
		const move = moveBlock(flat, ["Europe/France"], beside("Blue", "after"), tags, {}, {});
		expect(move?.tagRenames).toEqual([]);
		expect(move?.orderedIds).toEqual([1, 3, 4, 2]);
	});

	it("moves a non-contiguous block after a target, preserving relative order", () => {
		expect(movedOrder(abcde, ["b", "d"], beside("e", "after"))).toEqual([1, 3, 5, 2, 4]);
	});

	it("moves a block before the first sibling", () => {
		expect(movedOrder(abcde, ["c", "e"], beside("a", "before"))).toEqual([3, 5, 1, 2, 4]);
	});
});

describe("collectDragBlock", () => {
	it("carries the grabbed pill plus selected sibling pills, in sibling order", () => {
		const tree = buildTagTree(
			[mkTag(1, "a"), mkTag(2, "b"), mkTag(3, "c"), mkTag(4, "d")],
			"default",
			NO_COUNTS,
		);
		expect(collectDragBlock(tree, findNode(tree, "d")!, new Set([1, 3]))).toEqual(["a", "c", "d"]);
	});

	it("keeps the block single when nothing else is selected", () => {
		const tree = buildTagTree([mkTag(1, "a"), mkTag(2, "b")], "default", NO_COUNTS);
		expect(collectDragBlock(tree, findNode(tree, "a")!, new Set())).toEqual(["a"]);
	});

	it("excludes selected folder rows from a pill block (kind mismatch)", () => {
		const tags = [mkTag(1, "a"), mkTag(2, "F/u"), mkTag(3, "F/v"), mkTag(4, "b")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		// F is fully selected but is a folder row; the pill block takes only a.
		expect(collectDragBlock(tree, findNode(tree, "b")!, new Set([1, 2, 3]))).toEqual(["a", "b"]);
	});

	it("joins fully-selected sibling folder rows to a row block", () => {
		const tags = [mkTag(1, "F/u"), mkTag(2, "G/v"), mkTag(3, "H/w")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		expect(collectDragBlock(tree, findNode(tree, "G")!, new Set([1]))).toEqual(["F", "G"]);
	});

	it("joins a branch whose own tag is selected, even with unselected children", () => {
		const tags = [mkTag(1, "F"), mkTag(2, "F/u"), mkTag(3, "G/x")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		expect(collectDragBlock(tree, findNode(tree, "G")!, new Set([1]))).toEqual(["F", "G"]);
	});

	it("carries a selected alias like a tag, and never a non-sibling", () => {
		const tags = [mkTag(1, "a"), mkTag(2, "b"), mkTag(3, "F/u")];
		// Alias "c" shows selected tag 2, so it joins; F/u is not a root sibling.
		const tree = buildTagTree(tags, "default", NO_COUNTS, {}, unplaced({ c: 2 }));
		expect(collectDragBlock(tree, findNode(tree, "a")!, new Set([2, 3]))).toEqual(["a", "b", "c"]);
	});
});

describe("buildTagTree", () => {
	it("floats leaf tags above sub-branches at the root (default sort)", () => {
		// 'Europe' becomes a branch (has France); Red/Blue are plain leaves.
		const tags = [mkTag(1, "Europe/France"), mkTag(2, "Red"), mkTag(3, "Blue")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		expect(segs(tree)).toEqual(["Red", "Blue", "Europe"]);
		expect(tree[2].tag).toBeNull(); // pure folder node, no bare 'Europe' tag
		expect(segs(tree[2].children)).toEqual(["France"]);
	});

	it("floats leaf tags above sub-branches within a nested folder", () => {
		const tags = [mkTag(1, "A/m"), mkTag(2, "A/Z/q"), mkTag(3, "A/b")];
		const a = buildTagTree(tags, "default", NO_COUNTS)[0];
		expect(segs(a.children)).toEqual(["m", "b", "Z"]); // leaves m,b before branch Z
		expect(isLeafTag(a.children[0])).toBe(true);
		expect(isLeafTag(a.children[1])).toBe(true);
		expect(isLeafTag(a.children[2])).toBe(false); // Z is a branch
	});

	it("keeps leaves first under name and amount sort too", () => {
		const tags = [mkTag(1, "Europe/France"), mkTag(2, "Red"), mkTag(3, "Blue")];
		expect(segs(buildTagTree(tags, "name", NO_COUNTS))).toEqual(["Blue", "Red", "Europe"]);
		const counts = { tags: { 1: 5, 2: 10, 3: 1 }, folders: new Map() };
		expect(segs(buildTagTree(tags, "amount", counts))).toEqual(["Red", "Blue", "Europe"]);
	});

	it("every childless node carries a tag, so leaf pills are always tag-backed", () => {
		const tags = [mkTag(1, "A/B"), mkTag(2, "A/C/D"), mkTag(3, "E"), mkTag(4, "A")];
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		const walk = (nodes: TagTreeNode[]) => {
			for (const n of nodes) {
				if (n.children.length === 0) expect(n.tag).not.toBeNull();
				walk(n.children);
			}
		};
		walk(tree);
	});

	it("a tag counts its own locations and a folder takes its count by path", () => {
		const counts = { tags: { 1: 3, 2: 4 }, folders: new Map([["A", 5]]) };
		const [folder] = buildTagTree([mkTag(1, "A/B"), mkTag(2, "A/C")], "default", counts);
		expect(folder.count).toBe(5);
		expect(folder.children.map((n) => n.count)).toEqual([3, 4]);
	});

	it("a folder whose count is unknown has none and sorts as empty", () => {
		const tags = [mkTag(1, "A/x"), mkTag(2, "B/y")];
		const counts = { tags: { 1: 9, 2: 1 }, folders: new Map([["B", 1]]) };
		const tree = buildTagTree(tags, "amount", counts);
		expect(tree.map((n) => [n.segment, n.count])).toEqual([
			["B", 1],
			["A", null],
		]);
	});

	it("colors a virtual folder node from virtualTags and propagates to tagless descendants", () => {
		const tree = buildTagTree([mkTag(1, "a/b/x")], "default", NO_COUNTS, {
			a: { color: "#ff0000" },
		});
		const a = tree[0];
		expect(a.tag).toBeNull();
		expect(a.inheritedColor).toBe("#ff0000");
		const ab = a.children[0]; // 'a/b' is virtual too — inherits a's color
		expect(ab.tag).toBeNull();
		expect(ab.inheritedColor).toBe("#ff0000");
	});

	it("leaves a virtual folder node gray when unconfigured", () => {
		const tree = buildTagTree([mkTag(1, "a/b")], "default", NO_COUNTS);
		expect(tree[0].tag).toBeNull();
		expect(tree[0].inheritedColor).toBe("#888888");
	});

	it("inserts an alias leaf at a second path carrying the real tag", () => {
		const tags = [mkTag(1, "a/b/c")];
		const tree = buildTagTree(tags, "default", NO_COUNTS, {}, unplaced({ "d/e/c": 1 }));
		// 'd' folder created for the alias; its leaf reuses tag id 1 and is marked isAlias.
		const d = tree.find((n) => n.segment === "d")!;
		const e = d.children[0];
		const c = e.children[0];
		expect(c.segment).toBe("c");
		expect(c.tag?.id).toBe(1);
		expect(c.isAlias).toBe(true);
		// The real leaf is not an alias.
		const realC = tree.find((n) => n.segment === "a")!.children[0].children[0];
		expect(realC.isAlias).toBe(false);
	});

	it("drops a dangling alias whose tag no longer exists", () => {
		const tree = buildTagTree(
			[mkTag(1, "a/b")],
			"default",
			NO_COUNTS,
			{},
			unplaced({ "z/b": 999 }),
		);
		expect(tree.find((n) => n.segment === "z")).toBeUndefined();
	});

	it("does not clobber an occupied path (no stray folders)", () => {
		const tags = [mkTag(1, "a/b"), mkTag(2, "d")];
		// Aliasing tag 1 onto 'd' (an existing real tag) must be skipped entirely.
		const tree = buildTagTree(tags, "default", NO_COUNTS, {}, unplaced({ d: 1 }));
		const d = tree.find((n) => n.segment === "d")!;
		expect(d.tag?.id).toBe(2); // still the real tag, not the alias
		expect(d.isAlias).toBe(false);
		expect(d.children).toHaveLength(0);
	});

	it("sets structural parentPath on every node", () => {
		const tree = buildTagTree([mkTag(1, "a/b/c"), mkTag(2, "d")], "default", NO_COUNTS);
		const a = tree.find((n) => n.segment === "a")!;
		expect(a.parentPath).toBe("");
		expect(a.children[0].parentPath).toBe("a");
		expect(a.children[0].children[0].parentPath).toBe("a/b");
		expect(tree.find((n) => n.segment === "d")!.parentPath).toBe("");
	});

	it("split=false keeps '/' names as single root leaves and ignores aliases", () => {
		const tags = [mkTag(1, "Europe/France"), mkTag(2, "Red")];
		const tree = buildTagTree(tags, "default", NO_COUNTS, {}, unplaced({ "Fav/France": 1 }), false);
		expect(tree).toHaveLength(2);
		for (const n of tree) {
			expect(n.children).toHaveLength(0);
			expect(n.parentPath).toBe("");
			expect(n.isAlias).toBe(false);
		}
		const france = tree.find((n) => n.tag?.id === 1)!;
		expect(france.segment).toBe("Europe/France");
		expect(france.fullPath).toBe("Europe/France");
		expect(france.subtreeTagIds).toEqual([1]);
	});

	it("split=false matches flat default sort (order, then name)", () => {
		const tags = [
			mkTag(1, "b", "#888888", 2),
			mkTag(2, "a", "#888888", 2),
			mkTag(3, "c", "#888888", 1),
		];
		const tree = buildTagTree(tags, "default", NO_COUNTS, {}, {}, false);
		expect(segs(tree)).toEqual(["c", "a", "b"]);
	});
});

describe("folder colors", () => {
	const build = (
		tags: Tag[],
		folderColor: FolderColorOpts,
		virtualTags: Record<string, VirtualTag> = {},
	) => buildTagTree(tags, "default", NO_COUNTS, virtualTags, {}, true, folderColor);

	it("direct mode paints colorless folders with the configured color", () => {
		const tree = build([mkTag(1, "F/x", "#ff0000")], { mode: "direct", color: "#123456" });
		expect(tree[0].inheritedColor).toBe("#123456");
		expect(tree[0].children[0].inheritedColor).toBe("#ff0000");
	});

	it("firstChild mode takes the first displayed child's color", () => {
		// Display order at each level: leaf pills float above branch rows, so the
		// pill's color wins even though the branch's subtree holds the lower order.
		const tags = [
			mkTag(1, "F/Sub/deep", "#0000ff", 1),
			mkTag(2, "F/pill", "#00ff00", 2),
			mkTag(3, "F/pill2", "#ff0000", 3),
		];
		const tree = build(tags, { mode: "firstChild", color: "#888888" });
		expect(tree[0].inheritedColor).toBe("#00ff00");
	});

	it("firstChild mode follows display order under each sort mode", () => {
		const tags = [mkTag(1, "F/b", "#0000ff", 1), mkTag(2, "F/a", "#ff0000", 2)];
		const byOrder = buildTagTree(tags, "default", NO_COUNTS, {}, {}, true, {
			mode: "firstChild",
			color: "#888888",
		});
		expect(byOrder[0].inheritedColor).toBe("#0000ff"); // b first by order
		const byName = buildTagTree(tags, "name", NO_COUNTS, {}, {}, true, {
			mode: "firstChild",
			color: "#888888",
		});
		expect(byName[0].inheritedColor).toBe("#ff0000"); // a first by name
	});

	it("firstChild mode recurses through colorless subfolders", () => {
		const tree = build([mkTag(1, "F/Sub/x", "#ff0000")], { mode: "firstChild", color: "#888888" });
		expect(tree[0].inheritedColor).toBe("#ff0000");
		expect(tree[0].children[0].inheritedColor).toBe("#ff0000");
	});

	it("firstChild mode: an own virtual color still wins over the first child", () => {
		const tree = build(
			[mkTag(1, "F/x", "#ff0000")],
			{ mode: "firstChild", color: "#888888" },
			{
				F: { color: "#00ff00" },
			},
		);
		expect(tree[0].inheritedColor).toBe("#00ff00");
	});

	it("firstChild mode: declared empty folders fall back to the configured color", () => {
		const tree = build([], { mode: "firstChild", color: "#123456" }, { Empty: {} });
		expect(tree[0].inheritedColor).toBe("#123456");
	});

	it("defaults preserve the original gray fallback", () => {
		const tree = buildTagTree([mkTag(1, "F/x", "#ff0000")], "default", NO_COUNTS);
		expect(tree[0].inheritedColor).toBe("#888888");
	});
});

describe("cascadeRename", () => {
	it("renames the folder tag and all descendants, leaving unrelated tags", () => {
		const tags = [
			mkTag(1, "Europe"),
			mkTag(2, "Europe/France"),
			mkTag(3, "Europe/France/Paris"),
			mkTag(4, "Asia"),
		];
		const { tagRenames } = cascadeRename("Europe", "EU", tags, {});
		const byId = Object.fromEntries(tagRenames.map((r) => [r.id, r.name]));
		expect(byId).toEqual({ 1: "EU", 2: "EU/France", 3: "EU/France/Paris" });
	});

	it("rewrites a nested prefix without touching siblings", () => {
		const tags = [
			mkTag(1, "Europe/France"),
			mkTag(2, "Europe/France/Paris"),
			mkTag(3, "Europe/Spain"),
		];
		const { tagRenames } = cascadeRename("Europe/France", "Europe/Iberia", tags, {});
		const byId = Object.fromEntries(tagRenames.map((r) => [r.id, r.name]));
		expect(byId).toEqual({ 1: "Europe/Iberia", 2: "Europe/Iberia/Paris" });
	});

	it("moves virtualTags color keys under the renamed prefix", () => {
		const vt = {
			Europe: { color: "#111" },
			"Europe/France": { color: "#222" },
			Asia: { color: "#333" },
		};
		const { virtualTags } = cascadeRename("Europe", "EU", [], vt);
		expect(virtualTags).toEqual({
			EU: { color: "#111" },
			"EU/France": { color: "#222" },
			Asia: { color: "#333" },
		});
	});

	it("merges on collision (renamed name matches an existing tag)", () => {
		const tags = [mkTag(1, "A/x"), mkTag(2, "B/x")];
		const { tagRenames } = cascadeRename("A", "B", tags, {});
		expect(tagRenames).toEqual([{ id: 1, name: "B/x" }]);
	});

	it("no-ops when the prefix is unchanged", () => {
		const tags = [mkTag(1, "A/b")];
		const { tagRenames, virtualTags } = cascadeRename("A", "A", tags, { A: { color: "#1" } });
		expect(tagRenames).toEqual([]);
		expect(virtualTags).toEqual({ A: { color: "#1" } });
	});

	it("moves alias keys sitting under the renamed prefix", () => {
		const aliases = unplaced({ "Europe/x": 5, "Europe/France/y": 6, "Asia/z": 7 });
		const { aliases: next } = cascadeRename("Europe", "EU", [], {}, aliases);
		expect(next).toEqual(unplaced({ "EU/x": 5, "EU/France/y": 6, "Asia/z": 7 }));
	});

	it("syncs the leaf segment of aliases pointing at the renamed root tag", () => {
		const tags = [mkTag(1, "a"), mkTag(2, "a/b")];
		const aliases = unplaced({ "Fav/a": 1, "Fav/b": 2 });
		const { aliases: next } = cascadeRename("a", "x", tags, {}, aliases);
		// Root tag a -> x renames the alias segment; descendant a/b -> x/b keeps leaf "b".
		expect(next).toEqual(unplaced({ "Fav/x": 1, "Fav/b": 2 }));
	});

	it("renames descendants of a tagless folder and moves its color key", () => {
		const tags = [mkTag(1, "a/b"), mkTag(2, "a/c")];
		const { tagRenames, virtualTags } = cascadeRename("a", "x", tags, { a: { color: "#aaa" } });
		expect(tagRenames).toEqual([
			{ id: 1, name: "x/b" },
			{ id: 2, name: "x/c" },
		]);
		expect(virtualTags).toEqual({ x: { color: "#aaa" } });
	});
});

describe("syncAliasSegments", () => {
	it("rewrites the alias leaf segment when the tag's leaf name changes", () => {
		const aliases = { ...unplaced({ "d/e/c": 1, "Asia/z": 7 }), "Fav/c": { tag: 1, order: 2.5 } };
		const next = syncAliasSegments(aliases, [{ id: 1, oldName: "a/b/c", newName: "a/b/q" }]);
		expect(next).toEqual({
			...unplaced({ "d/e/q": 1, "Asia/z": 7 }),
			"Fav/q": { tag: 1, order: 2.5 },
		});
	});

	it("returns null when only the folder part of the name changed", () => {
		const aliases = unplaced({ "Fav/c": 1 });
		expect(syncAliasSegments(aliases, [{ id: 1, oldName: "a/c", newName: "b/c" }])).toBeNull();
	});

	it("returns null when no alias points at a renamed tag", () => {
		const aliases = unplaced({ "Fav/c": 1 });
		expect(syncAliasSegments(aliases, [{ id: 2, oldName: "x", newName: "y" }])).toBeNull();
	});
});

describe("canDropInto / moveBlock", () => {
	// Root pills Red(1), Blue(2); folder Cars { a(3), b(4), Old { c(5) } }.
	const baseTags = [
		mkTag(1, "Red"),
		mkTag(2, "Blue"),
		mkTag(3, "Cars/a"),
		mkTag(4, "Cars/b"),
		mkTag(5, "Cars/Old/c"),
	];
	const tree = (tags = baseTags, aliases = {}) =>
		buildTagTree(tags, "default", NO_COUNTS, {}, aliases);

	it("allows a pill into a folder, rejects its own parent and block members", () => {
		expect(canDropInto(tree(), ["Red"], "Cars")).toBe(true);
		expect(canDropInto(tree(), ["Cars/a"], "Cars")).toBe(false); // no-op: already there
		expect(canDropInto(tree(), ["Cars"], "Cars")).toBe(false); // itself
		expect(canDropInto(tree(), ["Cars"], "Cars/Old")).toBe(false); // own descendant
	});

	// The rename that follows merges the two tags, as the rename dialog already does.
	it("allows a segment collision with the target's children", () => {
		const tags = [...baseTags, mkTag(6, "Cars/Red")];
		expect(canDropInto(tree(tags), ["Red"], "Cars")).toBe(true);
		const move = moveBlock(tree(tags), ["Red"], { path: "Cars", position: "into" }, tags, {}, {});
		expect(move?.tagRenames).toContainEqual({ id: 1, name: "Cars/Red" });
	});

	it("rejects pills as targets", () => {
		expect(canDropInto(tree(), ["Red"], "Blue")).toBe(false);
	});

	it("the top level is a target for anything inside a folder, never for what is already there", () => {
		expect(canDropInto(tree(), ["Cars/a"], "")).toBe(true);
		expect(canDropInto(tree(), ["Cars/Old"], "")).toBe(true);
		expect(canDropInto(tree(), ["Red"], "")).toBe(false); // no-op: already top level
		expect(canDropInto(tree(), ["Cars"], "")).toBe(false);
		// A top-level segment collision merges, like any other.
		const tags = [...baseTags, mkTag(6, "Cars/Red")];
		expect(canDropInto(tree(tags), ["Cars/Red"], "")).toBe(true);
	});

	it("moves a folder's tag to the top level: bare name, ordered after the last root node", () => {
		const move = moveBlock(tree(), ["Cars/a"], { path: "", position: "into" }, baseTags, {}, {});
		expect(move!.tagRenames).toEqual([{ id: 3, name: "a" }]);
		expect(move!.orderedIds).toEqual([1, 2, 4, 5, 3]);
	});

	it("moves a nested folder to the top level: cascades and remaps its path", () => {
		const move = moveBlock(tree(), ["Cars/Old"], { path: "", position: "into" }, baseTags, {}, {});
		expect(move!.tagRenames).toEqual([{ id: 5, name: "Old/c" }]);
		expect(move!.pathRemaps).toEqual([["Cars/Old", "Old"]]);
		expect(move!.orderedIds).toEqual([1, 2, 3, 4, 5]);
	});

	it("moves a pill into a folder: rename + order appended at the end of the folder", () => {
		const move = moveBlock(tree(), ["Red"], { path: "Cars", position: "into" }, baseTags, {}, {});
		expect(move).not.toBeNull();
		expect(move!.tagRenames).toEqual([{ id: 1, name: "Cars/Red" }]);
		expect(move!.orderedIds).toEqual([2, 3, 4, 5, 1]);
		expect(move!.pathRemaps).toEqual([]);
	});

	it("moves a block of pills keeping relative order", () => {
		const move = moveBlock(
			tree(),
			["Red", "Blue"],
			{ path: "Cars", position: "into" },
			baseTags,
			{},
			{},
		);
		expect(move!.tagRenames).toEqual([
			{ id: 1, name: "Cars/Red" },
			{ id: 2, name: "Cars/Blue" },
		]);
		expect(move!.orderedIds).toEqual([3, 4, 5, 1, 2]);
	});

	it("moves a folder: cascades descendants, remaps the path, rewrites settings keys", () => {
		const tags = [...baseTags, mkTag(6, "Misc/x")];
		const aliases = unplaced({ "Misc/redAlias": 1 });
		const move = moveBlock(
			tree(tags, aliases),
			["Misc"],
			{ path: "Cars", position: "into" },
			tags,
			{ Misc: { color: "#aaa" } },
			aliases,
		);
		expect(move!.tagRenames).toEqual([{ id: 6, name: "Cars/Misc/x" }]);
		expect(move!.pathRemaps).toEqual([["Misc", "Cars/Misc"]]);
		expect(move!.virtualTags).toEqual({ "Cars/Misc": { color: "#aaa" } });
		// Misc sorts by its alias of Red, so it led Cars and now lands at Cars' end.
		expect(move!.aliases).toEqual({ "Cars/Misc/redAlias": { tag: 1, order: 4.5 } });
		// Alias leaf never contributes its id: Red's id appears exactly once.
		expect(move!.orderedIds.filter((id) => id === 1)).toEqual([1]);
		expect(move!.orderedIds).toEqual([1, 2, 3, 4, 5, 6]);
	});

	it("returns null on an invalid drop", () => {
		expect(
			moveBlock(tree(), ["Cars"], { path: "Cars/Old", position: "into" }, baseTags, {}, {}),
		).toBeNull();
	});

	it("lands a block beside its anchor in the target folder", () => {
		const into = (drop: DropTarget, paths = ["Red"]) =>
			moveBlock(tree(), paths, drop, baseTags, {}, {})!.orderedIds;
		expect(into(beside("Cars/a", "before", "Cars"))).toEqual([2, 1, 3, 4, 5]);
		expect(into(beside("Cars/a", "after", "Cars"))).toEqual([2, 3, 1, 4, 5]);
		expect(into(beside("Cars/b", "after", "Cars"))).toEqual([2, 3, 4, 1, 5]);
		expect(into(beside("Cars/a", "after", "Cars"), ["Red", "Blue"])).toEqual([3, 1, 2, 4, 5]);
	});

	it("lands a block beside its anchor on the top level", () => {
		const move = moveBlock(tree(), ["Cars/b"], beside("Red", "after"), baseTags, {}, {});
		expect(move!.tagRenames).toEqual([{ id: 4, name: "b" }]);
		expect(move!.orderedIds).toEqual([1, 4, 2, 3, 5]);
	});

	it("returns null when the anchor is not a child of the target", () => {
		const drop = beside("Red", "before", "Cars/Old");
		expect(moveBlock(tree(), ["Cars/a"], drop, baseTags, {}, {})).toBeNull();
	});
});

describe("hoverDrop", () => {
	// Root pills Red(1), Blue(2); folders Cars { a(3), Old { c(5) } } and Misc { x(6) }.
	const tree = buildTagTree(
		[
			mkTag(1, "Red"),
			mkTag(2, "Blue"),
			mkTag(3, "Cars/a"),
			mkTag(5, "Cars/Old/c"),
			mkTag(6, "Misc/x"),
		],
		"default",
		NO_COUNTS,
	);
	const over = (src: string, node: string, at: number, reorder = true) =>
		hoverDrop(tree, new Set([src]), findNode(tree, src)!, findNode(tree, node)!, at, reorder);

	it("drops a folder into the middle of a sibling folder row", () => {
		expect(over("Misc", "Cars", 0.5)).toEqual({ path: "Cars", position: "into" });
	});

	it("reorders a folder at the edges of a sibling folder row", () => {
		expect(over("Misc", "Cars", 0.1)).toEqual({ path: "Cars", position: "before", parent: "" });
		expect(over("Misc", "Cars", 0.9)).toEqual({ path: "Cars", position: "after", parent: "" });
	});

	it("drops into a sibling folder row anywhere when the sort order is derived", () => {
		expect(over("Misc", "Cars", 0.1, false)).toEqual({ path: "Cars", position: "into" });
	});

	it("drops a pill into a folder row on its own level anywhere along it", () => {
		expect(over("Red", "Cars", 0.1)).toEqual({ path: "Cars", position: "into" });
	});

	it("reorders a pill by which half of a sibling pill it is over", () => {
		expect(over("Red", "Blue", 0.4)).toEqual({ path: "Blue", position: "before", parent: "" });
		expect(over("Red", "Blue", 0.6)).toEqual({ path: "Blue", position: "after", parent: "" });
	});

	it("places a pill beside a pill in another folder, moving it there", () => {
		expect(over("Red", "Cars/a", 0.4)).toEqual({
			path: "Cars/a",
			position: "before",
			parent: "Cars",
		});
		expect(over("Misc/x", "Red", 0.6)).toEqual({ path: "Red", position: "after", parent: "" });
	});

	it("places a pill at the edge of a folder row on another level, moving it there", () => {
		expect(over("Misc/x", "Cars", 0.1)).toEqual({ path: "Cars", position: "before", parent: "" });
		expect(over("Misc/x", "Cars", 0.5)).toEqual({ path: "Cars", position: "into" });
	});

	it("places a folder at the edges of a row on another level, moving it there", () => {
		expect(over("Misc", "Cars/Old", 0.1)).toEqual({
			path: "Cars/Old",
			position: "before",
			parent: "Cars",
		});
		expect(over("Misc", "Cars/Old", 0.5)).toEqual({ path: "Cars/Old", position: "into" });
	});

	it("drops into the other folder itself when the sort order is derived", () => {
		expect(over("Red", "Cars/a", 0.4, false)).toEqual({ path: "Cars", position: "into" });
	});

	it("is no target over the block itself or its own subtree", () => {
		expect(over("Cars", "Cars", 0.5)).toBeNull();
		expect(over("Cars", "Cars/Old", 0.5)).toBeNull();
	});
});

describe("declared empty folders (virtualTags)", () => {
	it("seeds a tagless folder node from a virtualTags key no tag passes through", () => {
		const tree = buildTagTree([mkTag(1, "a")], "default", NO_COUNTS, { F: {} });
		const f = findNode(tree, "F")!;
		expect(f.tag).toBeNull();
		expect(f.children).toEqual([]);
		expect(isLeafTag(f)).toBe(false); // renders as a folder row, not a pill
	});

	it("seeds the whole chain for a nested key", () => {
		const tree = buildTagTree([], "default", NO_COUNTS, { "F/Sub": {} });
		expect(segs(tree)).toEqual(["F"]);
		expect(segs(tree[0].children)).toEqual(["Sub"]);
		expect(tree[0].tag).toBeNull();
	});

	it("does not duplicate nodes when the key path already exists via tags", () => {
		const tree = buildTagTree([mkTag(1, "F/x")], "default", NO_COUNTS, { F: {} });
		expect(tree).toHaveLength(1);
		expect(segs(tree[0].children)).toEqual(["x"]);
	});

	it("sorts empty folders after tag-derived branches in default mode", () => {
		const tree = buildTagTree([mkTag(1, "G/x")], "default", NO_COUNTS, { A: {} });
		expect(segs(tree)).toEqual(["G", "A"]); // A is alphabetically first but empty
		expect(findNode(tree, "A")!.sortOrder).toBe(Number.MAX_SAFE_INTEGER);
	});

	it("keeps empty folders out of the leaf pill float (they group with branches)", () => {
		const tree = buildTagTree([mkTag(1, "a"), mkTag(2, "G/x")], "default", NO_COUNTS, { E: {} });
		expect(segs(tree)).toEqual(["a", "G", "E"]); // pill first, then branches, empty last
	});

	it("does not seed folders in flat view", () => {
		const tree = buildTagTree([mkTag(1, "a")], "default", NO_COUNTS, { F: {} }, {}, false);
		expect(segs(tree)).toEqual(["a"]);
	});

	it("ctrl+drag block never sweeps empty sibling folders ([].every footgun)", () => {
		const tags = [mkTag(1, "F/u"), mkTag(2, "G/v")];
		const tree = buildTagTree(tags, "default", NO_COUNTS, { E: {} });
		const g = findNode(tree, "G")!;
		expect(collectDragBlock(tree, g, new Set([1]))).toEqual(["F", "G"]);
	});

	it("canDropInto allows an empty folder as target but not a leaf tag", () => {
		const tree = buildTagTree([mkTag(1, "x"), mkTag(2, "y")], "default", NO_COUNTS, { E: {} });
		expect(canDropInto(tree, ["x"], "E")).toBe(true);
		expect(canDropInto(tree, ["x"], "y")).toBe(false);
	});

	it("moveBlock into an empty folder renames the tag under it", () => {
		const tags = [mkTag(1, "x")];
		const tree = buildTagTree(tags, "default", NO_COUNTS, { E: {} });
		const move = moveBlock(tree, ["x"], { path: "E", position: "into" }, tags, { E: {} }, {});
		expect(move!.tagRenames).toEqual([{ id: 1, name: "E/x" }]);
		expect(move!.virtualTags).toEqual({ E: {} });
	});

	it("moveBlock moves an empty folder as a pure virtualTags rewrite, placed after the target's tags", () => {
		const tags = [mkTag(1, "F/u")];
		const tree = buildTagTree(tags, "default", NO_COUNTS, { E: {} });
		const move = moveBlock(tree, ["E"], { path: "F", position: "into" }, tags, { E: {} }, {});
		expect(move!.tagRenames).toEqual([]);
		expect(move!.virtualTags).toEqual({ "F/E": { order: 0.5 } });
		expect(move!.orderedIds).toEqual([1]);
	});
});

describe("declared empty folders keep their place", () => {
	// Tags take their position in the order list as `order`, as a reorder writes it.
	const applied = (tags: Tag[], order: FlatOrder) =>
		buildTagTree(
			tags.map((t) => ({ ...t, order: order.orderedIds.indexOf(t.id) })),
			"default",
			NO_COUNTS,
			order.virtualTags,
		);
	const tags = [mkTag(1, "A/x", "#888888", 0), mkTag(2, "C/y", "#888888", 1)];

	it("sorts among its siblings by its stored order, and last without one", () => {
		expect(segs(buildTagTree(tags, "default", NO_COUNTS, { B: { order: 0.5 } }))).toEqual([
			"A",
			"B",
			"C",
		]);
		expect(segs(buildTagTree(tags, "default", NO_COUNTS, { B: {} }))).toEqual(["A", "C", "B"]);
	});

	it("dragging it between two folders stores a position that holds after the rebuild", () => {
		const tree = buildTagTree(tags, "default", NO_COUNTS, { B: {} });
		const order = moveBlock(tree, ["B"], beside("A", "after"), tags, { B: {} }, {})!;
		expect(order.orderedIds).toEqual([1, 2]);
		expect(segs(applied(tags, order))).toEqual(["A", "B", "C"]);
	});

	it("keeps its place relative to its neighbours when the tags around it are reordered", () => {
		const vt = { B: { order: 0.5 } };
		const tree = buildTagTree(tags, "default", NO_COUNTS, vt);
		const order = moveBlock(tree, ["C"], beside("A", "before"), tags, vt, {})!;
		expect(order.orderedIds).toEqual([2, 1]);
		expect(segs(applied(tags, order))).toEqual(["C", "A", "B"]);
	});

	it("a declared folder its last tag moves out of gets a place of its own", () => {
		const fTags = [mkTag(1, "F/u", "#888888", 0), mkTag(2, "G", "#888888", 1)];
		const tree = buildTagTree(fTags, "default", NO_COUNTS, { F: {} });
		const move = moveBlock(tree, ["F/u"], { path: "", position: "into" }, fTags, { F: {} }, {})!;
		expect(move.virtualTags.F.order).toBeTypeOf("number");
	});
});

describe("stepDrop", () => {
	const step = (path: string, delta: -1 | 1, tags = abc) => {
		const tree = buildTagTree(tags, "default", NO_COUNTS);
		const drop = stepDrop(tree, findNode(tree, path)!, delta);
		return drop && moveBlock(tree, [path], drop, tags, {}, {})!.orderedIds;
	};

	it("moves a node up one slot", () => {
		expect(step("c", -1)).toEqual([1, 3, 2]);
	});

	it("moves a node down one slot", () => {
		expect(step("a", 1)).toEqual([2, 1, 3]);
	});

	it("stops at either end", () => {
		expect(step("a", -1)).toBeNull();
		expect(step("c", 1)).toBeNull();
	});

	it("steps within a parent and leaves other subtrees alone", () => {
		expect(step("p/z", -1, pxyzq)).toEqual([20, 10, 12, 11]);
	});
});

describe("aliases keep a place of their own", () => {
	// Tags take their position in the order list as `order`, as a reorder writes it.
	const applied = (tags: Tag[], move: FlatOrder) =>
		buildTagTree(
			tags.map((t) => ({ ...t, order: move.orderedIds.indexOf(t.id) })),
			"default",
			NO_COUNTS,
			move.virtualTags,
			move.aliases,
		);
	// Root pill R(3); folder FA { a(1) }; declared folder Al { aliases of a and R }.
	const tags = [mkTag(1, "FA/a"), mkTag(3, "R")];
	const vt = { Al: {} };
	const aliases = unplaced({ "Al/a": 1, "Al/R": 3 });
	const tree = buildTagTree(tags, "default", NO_COUNTS, vt, aliases);

	it("sorts by its tag's order until it has a place, then by its own", () => {
		expect(segs(tree)).toEqual(["R", "Al", "FA"]);
		expect(segs(findNode(tree, "Al")!.children)).toEqual(["a", "R"]);
		const placed = { "Al/a": { tag: 1, order: 9 }, "Al/R": { tag: 3 } };
		const rebuilt = buildTagTree(tags, "default", NO_COUNTS, vt, placed);
		expect(segs(rebuilt)).toEqual(["R", "FA", "Al"]);
		expect(segs(findNode(rebuilt, "Al")!.children)).toEqual(["R", "a"]);
	});

	it("a folder of aliases moves to the end, past the folders of the tags it shows", () => {
		const tags = [mkTag(1, "FA/a"), mkTag(2, "FB/b"), mkTag(3, "FC/c")];
		const vt = { FA: {}, X: {} };
		const aliases = unplaced({ "X/a": 1, "X/b": 2 });
		const tree = buildTagTree(tags, "default", NO_COUNTS, vt, aliases);
		expect(segs(tree)).toEqual(["FA", "X", "FB", "FC"]);
		const move = moveBlock(tree, ["X"], beside("FC", "after"), tags, vt, aliases)!;
		expect(segs(applied(tags, move))).toEqual(["FA", "FB", "FC", "X"]);
		expect(move.orderedIds).toEqual([1, 2, 3]);
		// FA still holds its tag, so it gets no place of its own.
		expect(move.virtualTags.FA).toEqual({});
	});

	it("moving a folder of aliases keeps the order inside it", () => {
		const move = moveBlock(tree, ["Al"], beside("FA", "after"), tags, vt, aliases)!;
		const after = applied(tags, move);
		expect(segs(after)).toEqual(["R", "FA", "Al"]);
		expect(segs(findNode(after, "Al")!.children)).toEqual(["a", "R"]);
	});

	it("an alias reorders among its siblings", () => {
		const drop = stepDrop(tree, findNode(tree, "Al/R")!, -1)!;
		const move = moveBlock(tree, ["Al/R"], drop, tags, vt, aliases)!;
		const after = applied(tags, move);
		expect(segs(findNode(after, "Al")!.children)).toEqual(["R", "a"]);
		expect(segs(after)).toEqual(["R", "Al", "FA"]);
	});

	it("an alias is a drop target and moves into another folder, landing at its end", () => {
		const r = findNode(tree, "Al/R")!;
		expect(hoverDrop(tree, new Set(["Al/R"]), r, findNode(tree, "Al/a")!, 0.2, true)).toEqual(
			beside("Al/a", "before", "Al"),
		);
		const move = moveBlock(tree, ["Al/R"], { path: "FA", position: "into" }, tags, vt, aliases)!;
		expect(Object.keys(move.aliases).sort()).toEqual(["Al/a", "FA/R"]);
		expect(segs(findNode(applied(tags, move), "FA")!.children)).toEqual(["a", "R"]);
	});

	it("an alias refuses a folder where its name is taken", () => {
		expect(canDropInto(tree, ["Al/a"], "FA")).toBe(false);
		expect(moveBlock(tree, ["Al/a"], { path: "FA", position: "into" }, tags, vt, aliases)).toBe(
			null,
		);
	});
});

import type { TagTreeNode } from "@/components/editor/tags/tagTreeModel";
import type { Alias } from "@/bindings.gen";
import type { Tag } from "@/types";
export const mkTag = (id: number, name: string, color = "#888888", order = id): Tag => ({
	id,
	name,
	color,
	visible: true,
	order,
	doclinks: [],
});

/** Aliases with no place of their own yet, from alias path -> tag id. */
export const unplaced = (tagByPath: Record<string, number>): Record<string, Alias> =>
	Object.fromEntries(Object.entries(tagByPath).map(([path, tag]) => [path, { tag }]));

export function findNode(nodes: TagTreeNode[], path: string): TagTreeNode | null {
	for (const n of nodes) {
		if (n.fullPath === path) return n;
		const hit = findNode(n.children, path);
		if (hit) return hit;
	}
	return null;
}

export const segs = (nodes: TagTreeNode[]) => nodes.map((n) => n.segment);

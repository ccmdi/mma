import { useEffect, useMemo, useState } from "react";
import { Store } from "@/store/store";
import { Query } from "@/store/query";
import { Tag } from "@/store/tag";
import { SelectionList } from "@/store/selectionList";
import { all, any, tagSelector, withoutTags } from "@/store/selections";
import { MenuItem, MenuPopup } from "@/components/primitives/Menu";
import { t } from "@/lib/i18n";
import { openDialog } from "@/store/dialogBus";
import { isLeafTag, menuTargetTagIds, type TagTreeNode } from "./tagTreeModel";

type TagContextMenuProps = {
	node: TagTreeNode;
	/** Tree mode only: place this tag at a second folder path. */
	onAddAlias?: () => void;
	/** Tree mode only: present on an alias leaf to remove it. */
	onRemoveAlias?: () => void;
	/** Tree mode only: present on folder rows to create a declared subfolder. */
	onNewSubfolder?: () => void;
	/** Present on a folder row with no tags under it. */
	onDeleteFolder?: () => void;
};

export function TagContextMenu(props: TagContextMenuProps) {
	return (
		<MenuPopup>
			<TagContextMenuItems {...props} />
		</MenuPopup>
	);
}

function TagContextMenuItems({
	node,
	onAddAlias,
	onRemoveAlias,
	onNewSubfolder,
	onDeleteFolder,
}: TagContextMenuProps) {
	const tagId = node.tag?.id ?? null;
	const isFolder = !isLeafTag(node);
	const selectedTagIds = Store.use(SelectionList.tagIds);
	const targets = useMemo(() => menuTargetTagIds(node, selectedTagIds), [node, selectedTagIds]);
	const nodeTargets = useMemo(() => [...new Set(node.subtreeTagIds)], [node]);
	const multi = targets.length > nodeTargets.length;
	const own = Store.use(() => (tagId == null ? 0 : (Tag.counts()[tagId] ?? 0)));
	const others = useMemo(() => withoutTags(SelectionList.active(), targets), [targets]);
	const nodeOthers = useMemo(() => withoutTags(SelectionList.active(), nodeTargets), [nodeTargets]);
	const [counts, setCounts] = useState({ targets: 0, inOthers: 0, nodeInOthers: 0 });
	const total = multi ? counts.targets : (node.count ?? 0);

	useEffect(() => {
		const carriers = any(...targets.map(tagSelector));
		void Query.read(
			[
				multi ? carriers : any(),
				others.selections.length > 0 ? all(carriers, others) : any(),
				multi && nodeTargets.length > 0 && nodeOthers.selections.length > 0
					? all(any(...nodeTargets.map(tagSelector)), nodeOthers)
					: any(),
			],
			{ kind: "count" },
		).then(([targets, inOthers, nodeInOthers]) => setCounts({ targets, inOthers, nodeInOthers }));
	}, [targets, nodeTargets, multi, others, nodeOthers]);

	return (
		<>
			{targets.length > 0 && (
				<>
					<MenuItem tone="destructive" onClick={() => void Tag.remove(targets)}>
						{multi
							? t(
									{
										one: "Remove {tags} tags from all ({n} location)",
										other: "Remove {tags} tags from all ({n} locations)",
									},
									{ n: total, tags: targets.length },
								)
							: t(
									{
										one: "Remove from all ({n} location)",
										other: "Remove from all ({n} locations)",
									},
									{ n: total },
								)}
					</MenuItem>
					{!multi && tagId != null && nodeTargets.length > 1 && (
						<MenuItem tone="destructive" onClick={() => void Tag.remove([tagId])}>
							{t(
								{
									one: "Remove this tag only ({n} location)",
									other: "Remove this tag only ({n} locations)",
								},
								{ n: own },
							)}
						</MenuItem>
					)}
					{others.selections.length > 0 && (
						<MenuItem
							tone="destructive"
							disabled={counts.inOthers === 0}
							onClick={() => void Tag.remove(targets, others)}
						>
							{multi
								? t(
										{
											one: "Remove {tags} tags from other selections ({n} location)",
											other: "Remove {tags} tags from other selections ({n} locations)",
										},
										{ n: counts.inOthers, tags: targets.length },
									)
								: t(
										{
											one: "Remove from other selections ({n} location)",
											other: "Remove from other selections ({n} locations)",
										},
										{ n: counts.inOthers },
									)}
						</MenuItem>
					)}
					{multi && nodeOthers.selections.length > 0 && nodeTargets.length > 0 && (
						<MenuItem
							tone="destructive"
							disabled={counts.nodeInOthers === 0}
							onClick={() => void Tag.remove(nodeTargets, nodeOthers)}
						>
							{nodeTargets.length > 1
								? t(
										{
											one: "Remove only these {tags} tags from other selections ({n} location)",
											other: "Remove only these {tags} tags from other selections ({n} locations)",
										},
										{ n: counts.nodeInOthers, tags: nodeTargets.length },
									)
								: t(
										{
											one: "Remove only this tag from other selections ({n} location)",
											other: "Remove only this tag from other selections ({n} locations)",
										},
										{ n: counts.nodeInOthers },
									)}
						</MenuItem>
					)}
					{multi && (
						<MenuItem
							disabled={total === 0}
							onClick={() =>
								openDialog("rename-tags", {
									tagIds: targets,
									name: node.tag?.name ?? node.fullPath,
									scope: null,
								})
							}
						>
							{t(
								{
									one: "Rename {tags} tags in all ({n} location)",
									other: "Rename {tags} tags in all ({n} locations)",
								},
								{ n: total, tags: targets.length },
							)}
						</MenuItem>
					)}
					{others.selections.length > 0 && (
						<MenuItem
							disabled={counts.inOthers === 0}
							onClick={() =>
								openDialog("rename-tags", {
									tagIds: targets,
									name: node.tag?.name ?? node.fullPath,
									scope: others,
								})
							}
						>
							{multi
								? t(
										{
											one: "Rename {tags} tags in other selections ({n} location)",
											other: "Rename {tags} tags in other selections ({n} locations)",
										},
										{ n: counts.inOthers, tags: targets.length },
									)
								: t(
										{
											one: "Rename in other selections ({n} location)",
											other: "Rename in other selections ({n} locations)",
										},
										{ n: counts.inOthers },
									)}
						</MenuItem>
					)}
					{(multi || isFolder) && (
						<MenuItem
							onClick={() =>
								openDialog("recolor-tags", { tagIds: targets, root: multi ? null : node.fullPath })
							}
						>
							{t(
								{ one: "Recolor {n} tag...", other: "Recolor {n} tags..." },
								{ n: targets.length },
							)}
						</MenuItem>
					)}
				</>
			)}
			{!multi && (
				<>
					{isFolder && (
						<MenuItem onClick={() => openDialog("rename-folder", node.fullPath)}>
							{t("Rename folder...")}
						</MenuItem>
					)}
					{onAddAlias && <MenuItem onClick={onAddAlias}>{t("Add alias...")}</MenuItem>}
					{onNewSubfolder && <MenuItem onClick={onNewSubfolder}>{t("New subfolder...")}</MenuItem>}
					{onRemoveAlias && (
						<MenuItem tone="destructive" onClick={onRemoveAlias}>
							{t("Remove alias")}
						</MenuItem>
					)}
					{onDeleteFolder && (
						<MenuItem tone="destructive" onClick={onDeleteFolder}>
							{t("Delete folder")}
						</MenuItem>
					)}
				</>
			)}
		</>
	);
}

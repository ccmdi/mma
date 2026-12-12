import { useState } from "react";
import {
	Dialog,
	DialogActions,
	DialogContent,
	type DialogProps,
} from "@/components/primitives/Dialog";
import { Checkbox } from "@/components/primitives/Checkbox";
import { EmptyState } from "@/components/primitives/EmptyState";
import { Hint, InfoButton, Notice } from "@/components/primitives/Hint";
import { Trans } from "@/components/primitives/Trans";
import { Maps } from "@/store/maps";
import { cmd } from "@/lib/commands";
import { useAsync } from "@/lib/hooks/useAsync";
import { registerJob } from "@/lib/jobs";
import { t } from "@/lib/i18n";
import { errText, fmt, formatBytes } from "@/lib/util/format";
import { toggleInSet } from "@/lib/util/util";

/** Ticks maps with older versions, largest first, and collapses each to its latest version. */
export function CollapseHistory({ open, onOpenChange }: DialogProps) {
	const names = new Map(Maps.useList().map((m) => [m.id, m.name]));
	const footprints = useAsync(() => cmd.storeMapFootprints(), []);
	const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());

	if (footprints.status === "loading") return null;
	const rows = (footprints.ok() ?? []).filter((f) => f.commits > 1 && names.has(f.mapId));
	const chosen = rows.filter((f) => ticked.has(f.mapId));

	const collapse = async () => {
		onOpenChange(false);
		const job = registerJob(t("Compressing data storage..."));
		let freed = 0;
		try {
			for (const [i, { mapId }] of chosen.entries()) {
				job.update(i / chosen.length, names.get(mapId));
				freed += await cmd.storeCollapseHistory(mapId);
			}
			job.finish(t("Saved {size}", { size: formatBytes(freed) }));
		} catch (e) {
			job.fail(errText(e));
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={t("Compress data storage")}
				size="lg"
				aside={
					<InfoButton
						text={t(
							"Keeps each map's latest version and drops the older ones. Uncommitted changes and undo history stay.",
						)}
					/>
				}
			>
				{footprints.status === "error" ? (
					<>
						<Notice tone="error">{footprints.error.message}</Notice>
						<DialogActions cancel={{ label: t("Close") }} />
					</>
				) : rows.length === 0 ? (
					<>
						<EmptyState>{t("Nothing to compress.")}</EmptyState>
						<DialogActions cancel={{ label: t("Close") }} />
					</>
				) : (
					<>
						<table className="data-table">
							<thead>
								<tr>
									<th className="data-table__fill">{t("Map")}</th>
									<th className="data-table__num">{t("Versions")}</th>
									<th className="data-table__num">{t("Size")}</th>
									<th className="data-table__num">{t("Saves")}</th>
								</tr>
							</thead>
							<tbody>
								{rows.map((f) => (
									<tr key={f.mapId}>
										<td>
											<Checkbox
												checked={ticked.has(f.mapId)}
												onChange={() => setTicked((prev) => toggleInSet(prev, f.mapId))}
											>
												{names.get(f.mapId)}
											</Checkbox>
										</td>
										<td className="mono data-table__num">{fmt.format(f.commits)}</td>
										<td className="mono data-table__num">{formatBytes(f.bytes)}</td>
										<td className="mono text-muted data-table__num">~{formatBytes(f.frees)}</td>
									</tr>
								))}
							</tbody>
						</table>
						<DialogActions
							start={
								chosen.length > 0 && (
									<Hint>
										<Trans
											msg="Saves {size}"
											size={
												<span className="mono">
													~{formatBytes(chosen.reduce((sum, f) => sum + f.frees, 0))}
												</span>
											}
										/>
									</Hint>
								)
							}
							cancel
							primary={{
								label: t(
									{ one: "Compress {n} map", other: "Compress {n} maps" },
									{ n: chosen.length },
								),
								tone: "destructive",
								disabled: chosen.length === 0,
								onClick: () => void collapse(),
							}}
						/>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

import { Store } from "@/store/store";
import { Location } from "@/store/location";
import { Edit } from "@/store/edit";
import {
	Dialog,
	DialogActions,
	DialogContent,
	type DialogProps,
} from "@/components/primitives/Dialog";
import { EmptyState } from "@/components/primitives/EmptyState";
import { Notice } from "@/components/primitives/Hint";
import { Spinner } from "@/components/primitives/Spinner";
import { toast } from "@/lib/util/toast";
import { errText, fmt, formatDistance } from "@/lib/util/format";
import { useAsyncSticky } from "@/lib/hooks/useAsync";
import { useJob } from "@/lib/hooks/useJob";
import { t } from "@/lib/i18n";

interface Props extends DialogProps {
	distance: number;
}

interface Preview {
	groups: number;
	mergedAway: number;
	largest: number;
}

function summarize(groups: number[][]): Preview {
	const total = groups.reduce((n, g) => n + g.length, 0);
	const largest = groups.reduce((m, g) => Math.max(m, g.length), 0);
	return { groups: groups.length, mergedAway: total - groups.length, largest };
}

export function MergeDuplicatesModal({ open, onOpenChange, distance }: Props) {
	const version = Store.use((s) => s.version);
	const found = useAsyncSticky(
		async () => summarize(await Location.duplicateGroups(distance)),
		[distance, version],
	);
	const preview = found.ok();
	const merge = useJob<Preview>();

	const handleMerge = async () => {
		const merged = (
			await merge.run(async () => {
				const groups = await Location.duplicateGroups(distance);
				await Edit.work(
					{ type: "Everything" },
					{ kind: "merge", groups, score: Store.get().map?.settings.duplicateScore ?? null },
				);
				return summarize(groups);
			})
		).ok();
		if (!merged) return;
		toast(
			t("Merged {merged} duplicates into {groups} locations", {
				merged: fmt.format(merged.mergedAway),
				groups: fmt.format(merged.groups),
			}),
		);
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent title={t("Merge duplicates")}>
				{found.status === "loading" && <Spinner />}
				{found.status === "error" && (
					<>
						<Notice tone="error">{errText(found.error)}</Notice>
						<DialogActions cancel={{ label: t("Close") }} />
					</>
				)}
				{preview?.groups === 0 && (
					<>
						<EmptyState>
							{t("No duplicate groups within {distance}.", { distance: formatDistance(distance) })}
						</EmptyState>
						<DialogActions cancel={{ label: t("Close") }} />
					</>
				)}
				{preview != null && preview.groups > 0 && (
					<>
						<p className="modal__message">
							{t(
								{ one: "{n} group within {distance}.", other: "{n} groups within {distance}." },
								{ n: preview.groups, distance: formatDistance(distance) },
							)}{" "}
							{t(
								{
									one: "Merging removes {n} location, keeping one survivor each (tags combined).",
									other:
										"Merging removes {n} locations, keeping one survivor each (tags combined).",
								},
								{ n: preview.mergedAway },
							)}{" "}
							{t("Largest group: {n}.", { n: preview.largest })}
						</p>
						{merge.status === "error" && <Notice tone="error">{errText(merge.error)}</Notice>}
						<DialogActions
							cancel
							primary={{
								label: merge.status === "loading" ? t("Merging...") : t("Merge"),
								disabled: merge.status === "loading",
								onClick: () => void handleMerge(),
							}}
						/>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

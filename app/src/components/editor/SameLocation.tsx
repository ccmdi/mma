import { useState } from "react";
import {
	mdiArrowLeftRight,
	mdiCalendarMonthOutline,
	mdiClockOutline,
	mdiCompassOutline,
	mdiDeleteOutline,
	mdiImageOffOutline,
	mdiStarOutline,
} from "@mdi/js";
import { Store } from "@/store/store";
import { Editor } from "@/store/editor";
import { Location } from "@/store/location";
import { Edit } from "@/store/edit";
import { Query } from "@/store/query";
import { Tag } from "@/store/tag";
import { useSetting } from "@/store/settings";
import { Sidebar } from "@/components/primitives/Sidebar";
import { Button } from "@/components/primitives/Button";
import { IconButton } from "@/components/primitives/IconButton";
import { Icon } from "@/components/primitives/Icon";
import { TagPill } from "@/components/primitives/TagPill";
import { Tooltip } from "@/components/primitives/Tooltip";
import { Trans } from "@/components/primitives/Trans";
import { useAsync, useAsyncSticky } from "@/lib/hooks/useAsync";
import { StreetView } from "@/lib/sv/streetView";
import { distMeters } from "@/lib/geo/geo";
import { fmt, formatDistance, locDate, shortDateFmt } from "@/lib/util/format";
import { t } from "@/lib/i18n";
import type { Selector } from "@/types";

function Fact({ icon, label, children }: { icon: string; label: string; children: string }) {
	return (
		<Tooltip content={label}>
			<li className="duplicates__fact">
				<Icon path={icon} size={14} />
				<span className="mono">{children}</span>
			</li>
		</Tooltip>
	);
}

function Member({
	location,
	kept,
	score,
	tags,
	onMerge,
}: {
	location: Location;
	kept: Location | undefined;
	score: number | null | undefined;
	tags: Record<number, Tag>;
	onMerge: () => void;
}) {
	const pano = useAsync(
		() => StreetView.resolve(location),
		[location.panoId, location.flags, location.lat, location.lng],
	);
	const [failed, setFailed] = useState<string | null>(null);
	const shown = pano.ok();
	const isKept = location.id === kept?.id;

	return (
		<li
			className="duplicates__member"
			onPointerEnter={() => Editor.point(location.id)}
			onPointerLeave={() => Editor.point(null)}
			onFocus={() => Editor.point(location.id)}
			onBlur={() => Editor.point(null)}
		>
			<button
				className="duplicates__view"
				aria-label={t("Open")}
				onClick={() => void Editor.openDuplicate(location)}
			>
				{shown && shown.id !== failed ? (
					<img
						src={StreetView.thumbnailUrl(shown.id, location.heading)}
						alt=""
						onError={() => setFailed(shown.id)}
					/>
				) : (
					<Icon path={mdiImageOffOutline} />
				)}
			</button>
			<div className="duplicates__tags">
				{location.tags.length > 0 ? (
					location.tags.map((id) => {
						const tag = tags[id];
						return tag && <TagPill key={id} small color={tag.color} label={tag.name} />;
					})
				) : (
					<span className="text-muted">{t("No tags")}</span>
				)}
			</div>
			<ul className="duplicates__facts">
				<Fact icon={mdiCalendarMonthOutline} label={t("Image date")}>
					{pano.status === "loading" ? "…" : shown?.imageDate || "-"}
				</Fact>
				<Fact icon={mdiCompassOutline} label={t("Heading")}>
					{`${Math.round(location.heading)}°`}
				</Fact>
				{kept && !isKept && (
					<Fact icon={mdiArrowLeftRight} label={t("Distance from the one a merge keeps")}>
						{formatDistance(distMeters(location, kept), 1)}
					</Fact>
				)}
				<Fact icon={mdiClockOutline} label={t("Added")}>
					{shortDateFmt.format(locDate(location.createdAt))}
				</Fact>
				{score != null && (
					<Fact icon={mdiStarOutline} label={t("Score")}>
						{fmt.format(score)}
					</Fact>
				)}
			</ul>
			<div className="duplicates__actions">
				<Tooltip
					content={
						isKept
							? t("A merge keeps this location by default")
							: t("Merge the others into this one, combining their tags")
					}
				>
					<Button variant={isKept ? "primary" : undefined} onClick={onMerge}>
						{t("Merge here")}
					</Button>
				</Tooltip>
				<IconButton
					icon={mdiDeleteOutline}
					size={18}
					label={t("Delete location")}
					onClick={() => void Location.remove(new Set([location.id]))}
				/>
			</div>
		</li>
	);
}

/** The duplicates pane: the locations at one spot, the one a merge keeps marked. It stays
 *  mounted while a location opened from it shows, so it returns as it was left. */
export default function SameLocation() {
	const held = Editor.use((s) => s.duplicateLocations.length > 0);
	const shows = Editor.use((s) => s.workArea === "duplicates");
	return (
		held && (
			<div style={{ display: shows ? "contents" : "none" }}>
				<Pane />
			</div>
		)
	);
}

function Pane() {
	const locations = Editor.use((s) => s.duplicateLocations);
	const score = Store.use((s) => s.map?.settings.duplicateScore ?? null);
	const tags = Store.use(() => Tag.all());
	useSetting("units");
	const ids = locations.map((l) => l.id);
	const group: Selector = { type: "Locations", locations: ids, name: null };
	const ranking =
		useAsyncSticky(
			() => Query.read(group, { kind: "duplicateRanking", score }),
			[locations, score],
		).ok() ?? [];
	const kept = locations.find((l) => l.id === ranking[0]?.id);
	const scores = new Map(ranking.map((ranked) => [ranked.id, ranked.score]));
	return (
		<Sidebar
			className="duplicates"
			title={
				<Trans
					msg={{ one: "{count} location", other: "{count} locations" }}
					n={locations.length}
					count={<span className="mono">{locations.length}</span>}
				/>
			}
			onBack={() => Editor.setArea("overview")}
		>
			<ul className="duplicates__list">
				{locations.map((location) => (
					<Member
						key={location.id}
						location={location}
						kept={kept}
						score={scores.get(location.id)}
						tags={tags}
						onMerge={() =>
							void Edit.work(group, { kind: "merge", groups: [ids], score: `id == ${location.id}` })
						}
					/>
				))}
			</ul>
		</Sidebar>
	);
}

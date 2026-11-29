import { useState } from "react";
import { Button } from "@/components/primitives/Button";
import { Bar } from "@/components/primitives/Bar";
import { Icon } from "@/components/primitives/Icon";
import { mdiCheckCircle, mdiCloseCircle } from "@mdi/js";
import { t } from "@/lib/i18n";
import { formatElapsed, type Session } from "./game";
import { countryName, formatDistance } from "@/lib/util/format";
import { MAX_SCORE } from "@/lib/geo/scoring";
import { Flag } from "@/components/primitives/Flag";
import { TagButton } from "./TagButton";
import { useStartingThumbnails } from "./storage";
import { Seen } from "@/lib/seen/seen";
import { usePano } from "@/lib/hooks/usePano";
import type { RoundResult } from "./game";
import { ReplayMap } from "./ReplayMap";
import { usePins } from "./gameMap";

export function Summary({
	session,
	onPlayAgain,
	onBack,
}: {
	session: Session;
	onPlayAgain: () => void;
	onBack: () => void;
}) {
	const allIds = session.results.map((r) => r.location.id);
	const thumbnails = useStartingThumbnails(
		session.mapId,
		allIds.map((locationId) => ({ locationId, startedAt: session.startedAt })),
	);
	const pano = usePano();
	const pins = usePins();
	const [highlighted, setHighlighted] = useState<number | null>(null);
	const openRound = ({ location, truth }: RoundResult) =>
		void Seen.loadPano(
			{
				locationId: location.id,
				panoId: location.panoId,
				lat: location.lat,
				lng: location.lng,
				heading: location.heading,
				pitch: location.pitch,
				zoom: location.zoom,
				countryCode: truth?.country_code ?? null,
			},
			pano,
		);

	return (
		<div className="lg-summary">
			<header className="lg-summary__hero">
				<div className="lg-summary__total">
					<div className="eyebrow">{t("Game breakdown")}</div>
					<div className="lg-summary__score">{session.totalScore.toLocaleString()}</div>
					<Bar value={session.totalScore / (MAX_SCORE * session.results.length)} size="md" />
				</div>
				<dl className="lg-summary__meta">
					<div>
						<dt className="eyebrow">{t("Map")}</dt>
						<dd className="truncate">{session.mapName}</dd>
					</div>
					<div>
						<dt className="eyebrow">{t("Time")}</dt>
						<dd>{formatElapsed(session.results.reduce((sum, r) => sum + r.elapsedMs, 0))}</dd>
					</div>
					{session.config.streakMode !== "off" && (
						<div>
							<dt className="eyebrow">{t("Best streak")}</dt>
							<dd>{session.bestStreak}</dd>
						</div>
					)}
				</dl>
			</header>

			<ReplayMap
				results={session.results}
				highlighted={highlighted}
				onOpenRound={(i) => openRound(session.results[i])}
			/>

			<div className="lg-summary__rounds-head">
				<TagButton locationIds={allIds} label={t("Tag all rounds")} />
			</div>

			<div className="lg-summary__rounds" onPointerLeave={() => setHighlighted(null)}>
				{session.results.map((r, i) => {
					const thumbnail = thumbnails[i];
					const code = r.truth?.country_code ?? null;
					return (
						<div
							key={i}
							className="lg-summary__row"
							role="button"
							tabIndex={0}
							onPointerEnter={() => setHighlighted(i)}
							onClick={(e) => {
								const target = e.target as Element;
								if (e.currentTarget.contains(target) && !target.closest("button")) openRound(r);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" && e.target === e.currentTarget) openRound(r);
							}}
						>
							{thumbnail && (
								<img className="lg-row-thumb" src={`data:image/jpeg;base64,${thumbnail}`} alt="" />
							)}
							<img className="lg-summary__row-pin" src={pins.round(i + 1).url} alt={`#${i + 1}`} />
							<span className="lg-summary__row-place">
								<Flag code={code} />
								<span className="truncate">
									{r.truth?.admin || (code && countryName(code))}
									{r.truth?.admin && code && (
										<span className="lg-summary__row-country">, {countryName(code)}</span>
									)}
								</span>
							</span>
							<span className="lg-summary__row-distance">
								{r.distanceMeters != null ? formatDistance(r.distanceMeters, 0) : "-"}
							</span>
							<span className="lg-summary__row-time">{formatElapsed(r.elapsedMs)}</span>
							<span className="lg-summary__row-score">
								<Bar value={r.score / MAX_SCORE} />
								<span className="lg-summary__row-points">{r.score.toLocaleString()}</span>
							</span>
							<span className="lg-summary__row-streak">
								{r.streakHit !== null && (
									<Icon
										className={r.streakHit ? "is-hit" : "is-miss"}
										path={r.streakHit ? mdiCheckCircle : mdiCloseCircle}
										size={16}
									/>
								)}
							</span>
							<TagButton locationIds={[r.location.id]} />
						</div>
					);
				})}
			</div>

			<footer className="lg-summary__actions">
				<Button onClick={onBack}>{t("Done")}</Button>
				<Button variant="primary" onClick={onPlayAgain}>
					{t("Play again")}
				</Button>
			</footer>
		</div>
	);
}

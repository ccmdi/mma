import { Movement } from "@/lib/sv/movement";
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Editor } from "@/store/editor";
import type { Selector } from "@/types";
import { Button } from "@/components/primitives/Button";
import { Flag } from "@/components/primitives/Flag";
import {
	mdiCheck,
	mdiClose,
	mdiRestart,
	mdiHome,
	mdiArrowULeftTop,
	mdiNavigation,
	mdiBookmarkOutline,
	mdiBookmark,
	mdiCar,
	mdiCarOff,
} from "@mdi/js";
import { getSettings, setSetting, useSettings } from "@/store/settings";
import { sendHideCar, Compass, CompassTape } from "@/components/editor/location/PanoControls";
import { pluginSetting } from "@/plugins/pluginStorage";
import { t } from "@/lib/i18n";
import { toast } from "@/lib/util/toast";
import { countryName, formatDistance } from "@/lib/util/format";
import { Bar } from "@/components/primitives/Bar";
import { Icon } from "@/components/primitives/Icon";
import { Tooltip } from "@/components/primitives/Tooltip";
import { MAX_SCORE } from "@/lib/geo/scoring";
import { usePano } from "@/lib/hooks/usePano";
import { Seen } from "@/lib/seen/seen";
import type { LatLng } from "@/types";
import {
	currentRound,
	guessPreview,
	isLastRound,
	locate,
	scoreGuess,
	streakBeforeLast,
	streakHit,
	type Game,
	type Place,
	type RoundResult,
	type StreakMode,
	type TimerMode,
} from "./game";
import { GuessMap, type ResultPin } from "./GuessMap";
import { PanoView } from "./PanoView";
import { RoundTagBar } from "./RoundTagBar";
import { IconButton } from "@/components/primitives/IconButton";
import { StreetView } from "@/lib/sv/streetView";

function Timer({
	mode,
	limit,
	startedAt,
	running,
	onExpire,
}: {
	mode: Exclude<TimerMode, "off">;
	limit: number;
	startedAt: number;
	running: boolean;
	onExpire: () => void;
}) {
	const [display, setDisplay] = useState(mode === "countdown" ? limit : 0);
	const onExpireRef = useRef(onExpire);
	onExpireRef.current = onExpire;

	useEffect(() => {
		if (!running) return;
		const tick = () => {
			const elapsed = Math.floor((Date.now() - startedAt) / 1000);
			if (mode === "countdown") {
				const remaining = Math.max(0, limit - elapsed);
				setDisplay(remaining);
				if (remaining === 0) onExpireRef.current();
			} else {
				setDisplay(elapsed);
			}
		};
		tick();
		const id = setInterval(tick, 250);
		return () => clearInterval(id);
	}, [mode, limit, startedAt, running]);

	const mins = Math.floor(display / 60);
	const secs = display % 60;
	const low = mode === "countdown" && display <= 10;
	return (
		<span className={low ? "lg-timer lg-timer--low" : "lg-timer"}>
			{mins}:{String(secs).padStart(2, "0")}
		</span>
	);
}

const GUESS_PANO_RADIUS = 1000;

function streakMessage(
	result: RoundResult,
	results: RoundResult[],
	streakMode: StreakMode,
): string | null {
	if (result.streakHit === null) return null;
	const place = (g: Place | null) =>
		streakMode === "state"
			? g?.admin?.trim() || g?.country_code || t("somewhere unknown")
			: (g?.country_code && countryName(g.country_code)) || t("somewhere unknown");
	if (result.streakHit) return t("You guessed {place} correctly", { place: place(result.truth) });
	const previous = streakBeforeLast(results);
	if (previous > 0) {
		return t("You guessed {guess}, it was {truth}. Your streak of {n} ended.", {
			guess: place(result.guessed),
			truth: place(result.truth),
			n: previous,
		});
	}
	return t("You guessed {guess}, it was {truth}.", {
		guess: place(result.guessed),
		truth: place(result.truth),
	});
}

const showTagsSetting = pluginSetting("localguessr", "showTags", false);

export function RoundPlayer({
	game,
	showResult,
	selector,
	onResult,
	onNext,
	onFinish,
	onExit,
	onRestart,
	inspecting,
}: {
	game: Game;
	showResult: boolean;
	selector: Selector;
	onResult: (result: RoundResult) => void;
	onNext: () => void;
	onFinish: () => void;
	onExit: () => void;
	onRestart: () => void;
	inspecting: boolean;
}) {
	const round = currentRound(game);
	const [guess, setGuess] = useState<LatLng | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [checkpoint, setCheckpoint] = useState<(() => boolean) | null>(null);
	const hasCheckpoint = checkpoint !== null;
	const [opening, setOpening] = useState(false);
	const [panoShown, setPanoShown] = useState(false);
	const settings = useSettings();
	const [hideCar, setHideCar] = useState(!getSettings().showCar);
	const [bare, setBare] = useState(false);
	// Persisted: the tag bar is a working preference, not per-round state.
	const [showTags, setShowTags] = showTagsSetting.use();
	const lastResult = game.results.at(-1) ?? null;
	const last = isLastRound(game);
	const pano = usePano();
	const activePano = inspecting ? null : pano;
	const movement = Movement.get(game.config.movementMode);
	const recordedRound = useRef<number | null>(null);

	const returnToSpawn = useCallback(() => {
		if (round)
			activePano?.jump(round, {
				heading: round.heading,
				pitch: round.pitch,
			});
	}, [activePano, round]);
	const markCheckpoint = useCallback(() => {
		const restore = activePano?.remember(activePano.camera.orientation);
		if (restore) setCheckpoint(() => restore);
	}, [activePano]);
	const restoreCheckpoint = useCallback(() => {
		if (activePano && checkpoint?.()) setCheckpoint(null);
	}, [activePano, checkpoint]);

	useEffect(() => {
		if (!round || !panoShown || showResult || recordedRound.current === game.index) return;
		const panoId = pano.panoId;
		if (!panoId) return;
		recordedRound.current = game.index;
		void Seen.record(
			{
				locationId: round.id,
				panoId,
				lat: round.lat,
				lng: round.lng,
				heading: round.heading,
				pitch: round.pitch,
				zoom: round.zoom,
			},
			pano,
		);
	}, [round, panoShown, showResult, game.index, pano]);

	useEffect(() => {
		setGuess(null);
		setSubmitting(false);
		setCheckpoint(null);
	}, [game.index]);

	useEffect(() => {
		sendHideCar(hideCar);
		return () => sendHideCar(false);
	}, [hideCar]);

	const submit = useCallback(
		async (at: LatLng | null) => {
			if (!round || submitting || showResult) return;
			setSubmitting(true);
			const { distanceMeters, score } = scoreGuess(
				at,
				{ lat: round.lat, lng: round.lng },
				game.maxError,
			);
			const [truth, guessed] = await Promise.all([locate(round), at ? locate(at) : null]);

			onResult({
				location: round,
				guess: at,
				distanceMeters,
				score,
				truth,
				guessed,
				streakHit: streakHit(game.config.streakMode, truth, guessed),
				elapsedMs: Date.now() - game.roundStartedAt,
			});
			setSubmitting(false);
		},
		[round, submitting, showResult, game, onResult],
	);

	const openPin = useCallback(
		async (pin: ResultPin) => {
			if (opening || !round) return;
			if (pin === "truth") {
				await Editor.open(round.id, false);
				return;
			}
			const at = lastResult?.guess;
			if (!at) return;
			setOpening(true);
			try {
				const [pano] = await StreetView.panosAt([at], { radius: GUESS_PANO_RADIUS });
				if (pano?.id) Editor.preview(guessPreview(pano));
				else toast(t("No Street View near your guess"));
			} finally {
				setOpening(false);
			}
		},
		[opening, round, lastResult],
	);

	const advance = useCallback(() => {
		if (last) onFinish();
		else onNext();
	}, [last, onNext, onFinish]);

	// One capture-phase handler for the game's own keys. Editor-level handlers are kept
	// out by `pluginOverlayOwnsInput` (they yield while `data-plugin-overlay` is mounted);
	// the stopImmediatePropagation below only settles ordering among later listeners.
	useEffect(() => {
		const handler = (e: KeyboardEvent) => {
			if (inspecting) return;
			const el = e.target as HTMLElement | null;
			if (e.repeat || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
			if (e.ctrlKey || e.metaKey || e.altKey) return;

			const act = (fn: () => void) => {
				e.preventDefault();
				e.stopImmediatePropagation();
				fn();
			};
			// Space only submits with a pin down; a guessless round is never scoreable.
			if (e.code === "Space") {
				if (!showResult && !guess) return;
				return act(() => (showResult ? advance() : void submit(guess)));
			}
			if (e.key === "Escape") return act(onExit);
			if (e.key === "R" && e.shiftKey) return act(onRestart);
			// Pano keys are inert during the result -- the pano is showing the
			// warmed next round by then, not this one.
			if (showResult) return;
			if (e.key === "v") return act(() => setBare((v) => !v));
			if (e.key === "r") return act(returnToSpawn);
			if (e.key === "z" && movement.move) {
				return act(() => activePano?.back());
			}
			if (e.key === "n" && movement.look) {
				return act(() => activePano?.camera.turn(activePano.camera.north));
			}
			if (e.key === "c" && movement.move) {
				return act(() => {
					markCheckpoint();
				});
			}
			if (e.key === "b" && movement.move) {
				return act(() => {
					restoreCheckpoint();
				});
			}
			if (e.key === "h") {
				return act(() => {
					setHideCar((v) => {
						setSetting("showCar", v);
						return !v;
					});
				});
			}
		};
		document.addEventListener("keydown", handler, true);
		return () => document.removeEventListener("keydown", handler, true);
	}, [
		inspecting,
		showResult,
		guess,
		submit,
		advance,
		onExit,
		onRestart,
		movement,
		activePano,
		returnToSpawn,
		markCheckpoint,
		restoreCheckpoint,
	]);

	if (!round) return null;

	const total = game.config.roundMode === "infinite" ? "∞" : game.locations.length;
	const cumulative = game.results.reduce((sum, r) => sum + r.score, 0);
	const streak = lastResult && streakMessage(lastResult, game.results, game.config.streakMode);

	return (
		<div className={clsx("lg-round", showResult && "lg-round--result", bare && "lg-round--bare")}>
			{/* Kept mounted through the result phase: remounting drops the WebGL context. */}
			<div className="lg-round__pano" aria-hidden={showResult}>
				{!inspecting && (
					<PanoView
						round={round}
						movementMode={game.config.movementMode}
						preload={showResult ? (game.locations[game.index + 1] ?? null) : null}
						onShown={setPanoShown}
					/>
				)}
			</div>

			{!showResult && panoShown && (
				<>
					{settings.showCompass && (
						<div className="lg-round__compass">
							<Compass />
						</div>
					)}
					{settings.showCompassTape && (
						<div className="lg-round__compass-tape">
							<CompassTape />
						</div>
					)}
				</>
			)}

			<header className="lg-hud">
				<div className="lg-hud__item">
					<span className="eyebrow">{t("Map")}</span>
					<span className="lg-hud__value truncate">{game.mapName}</span>
				</div>
				<div className="lg-hud__item">
					<span className="eyebrow">{t("Round")}</span>
					<span className="lg-hud__value truncate">
						{game.index + 1}
						<span className="lg-hud__of">/{total}</span>
					</span>
				</div>
				<div className="lg-hud__item lg-hud__item--score">
					<span className="eyebrow">{t("Score")}</span>
					<span className="lg-hud__value truncate">{cumulative.toLocaleString()}</span>
				</div>
				{game.config.streakMode !== "off" && (
					<div className="lg-hud__item">
						<span className="eyebrow">{t("Streak")}</span>
						<span className="lg-hud__value truncate">{game.streak}</span>
					</div>
				)}
				{game.config.timerMode !== "off" && !showResult && (
					<div className="lg-hud__item">
						<span className="eyebrow">{t("Time")}</span>
						<span className="lg-hud__value truncate">
							<Timer
								mode={game.config.timerMode}
								limit={game.config.timeLimit}
								startedAt={game.roundStartedAt}
								running={!showResult && !submitting}
								onExpire={() => void submit(guess)}
							/>
						</span>
					</div>
				)}
			</header>

			<IconButton
				className="lg-round__restart"
				icon={mdiRestart}
				label={t("New game")}
				tooltip={t("New game (Shift+R)")}
				tooltipSide="bottom"
				overlay
				onClick={onRestart}
			/>
			<IconButton
				className="lg-round__close"
				icon={mdiClose}
				label={t("Close")}
				tooltip={false}
				overlay
				onClick={onExit}
			/>

			{!showResult && (
				<div className="lg-round__tools">
					<IconButton
						className="lg-round__tool"
						icon={mdiHome}
						size={20}
						label={t("Return to start")}
						tooltip={t("Return to start (R)")}
						tooltipSide="right"
						overlay
						onClick={returnToSpawn}
					/>
					{movement.move && (
						<IconButton
							className="lg-round__tool"
							icon={mdiArrowULeftTop}
							size={20}
							label={t("Previous panorama")}
							tooltip={t("Previous panorama (Z)")}
							tooltipSide="right"
							overlay
							onClick={() => activePano?.back()}
						/>
					)}
					{movement.look && (
						<IconButton
							className="lg-round__tool"
							icon={mdiNavigation}
							size={20}
							label={t("Point north")}
							tooltip={t("Point north (N)")}
							tooltipSide="right"
							overlay
							onClick={() => activePano?.camera.turn(activePano.camera.north)}
						/>
					)}
					{movement.move && (
						<IconButton
							className="lg-round__tool"
							icon={hasCheckpoint ? mdiBookmark : mdiBookmarkOutline}
							size={20}
							label={hasCheckpoint ? t("Return to checkpoint") : t("Set checkpoint")}
							tooltip={hasCheckpoint ? t("Return to checkpoint (B)") : t("Set checkpoint (C)")}
							tooltipSide="right"
							overlay
							active={hasCheckpoint}
							onClick={() => {
								if (hasCheckpoint) {
									restoreCheckpoint();
								} else {
									markCheckpoint();
								}
							}}
						/>
					)}
					<IconButton
						className="lg-round__tool"
						icon={hideCar ? mdiCarOff : mdiCar}
						size={20}
						label={hideCar ? t("Show car") : t("Hide car")}
						tooltip={hideCar ? t("Show car (H)") : t("Hide car (H)")}
						tooltipSide="right"
						overlay
						active={hideCar}
						onClick={() => {
							setSetting("showCar", hideCar);
							setHideCar((v) => !v);
						}}
					/>
				</div>
			)}

			<div className={showResult ? "lg-round__result" : "lg-round__map-slot"}>
				<GuessMap
					guess={showResult ? (lastResult?.guess ?? null) : guess}
					truth={showResult ? { lat: round.lat, lng: round.lng } : null}
					showResult={showResult}
					roundKey={`${game.startedAt}:${game.index}`}
					selector={selector}
					onGuess={setGuess}
					onSubmit={() => void submit(guess)}
					onOpenPin={(pin) => void openPin(pin)}
					submitting={submitting}
				/>

				{showResult && lastResult && (
					<div className="lg-round__tagbar">
						<RoundTagBar
							locationId={lastResult.location.id}
							collapsed={!showTags}
							onCollapse={(collapsed) => setShowTags(!collapsed)}
						/>
					</div>
				)}

				{showResult && lastResult && (
					<div className="lg-result-bar">
						<div className="lg-result-bar__place">
							{lastResult.truth && (
								<>
									<Flag code={lastResult.truth.country_code} height={24} />
									<div className="lg-result-bar__where">
										<span className="lg-result-bar__region truncate">
											{lastResult.truth.admin || countryName(lastResult.truth.country_code)}
										</span>
										{lastResult.truth.admin && (
											<span className="lg-result-bar__country truncate">
												{countryName(lastResult.truth.country_code)}
											</span>
										)}
									</div>
								</>
							)}
						</div>

						<dl className="lg-result-bar__stats">
							{streak && (
								<div className="lg-result-bar__stat">
									<dt className="eyebrow">{t("Streak")}</dt>
									<dd className="lg-result-bar__value lg-result-bar__value--streak">
										<Tooltip content={streak}>
											<span
												role="img"
												aria-label={streak}
												className={lastResult.streakHit ? "is-hit" : "is-miss"}
											>
												<Icon path={lastResult.streakHit ? mdiCheck : mdiClose} size={30} />
											</span>
										</Tooltip>
									</dd>
								</div>
							)}
							<div className="lg-result-bar__stat">
								<dt className="eyebrow">{t("Distance")}</dt>
								<dd className="lg-result-bar__value">
									{lastResult.distanceMeters != null
										? formatDistance(lastResult.distanceMeters, 0)
										: t("No guess")}
								</dd>
							</div>
							<div className="lg-result-bar__stat lg-result-bar__stat--score">
								<dt className="eyebrow">{t("Score")}</dt>
								<dd className="lg-result-bar__value">{lastResult.score.toLocaleString()}</dd>
								<Bar value={lastResult.score / MAX_SCORE} />
							</div>
						</dl>

						<div className="lg-result-bar__actions">
							<Button variant="primary" onClick={advance}>
								{last ? t("View summary") : t("Next round")}
							</Button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}

import { memo, useState } from "react";
import { Review } from "@/lib/review/review";
import { mdiClose, mdiPlaylistPlus } from "@mdi/js";
import { t } from "@/lib/i18n";
import { Trans } from "@/components/primitives/Trans";
import { IconButton } from "@/components/primitives/IconButton";
import { TextInput } from "@/components/primitives/TextInput";

/** Header shown above the pano during a review pass. Single point of review-UI in the
 *  preview; the rest of LocationPreview only calls Review.next/prev/deleteCurrent. */
export const ReviewBar = memo(function ReviewBar() {
	const s = Review.useSession();
	const newMatches = Review.useNewMatches();
	const [jumping, setJumping] = useState(false);
	if (!s) return null;

	const pos = Review.index(s) + 1;
	const reviewedHere = Review.isCurrentReviewed(s);

	return (
		<div className="review-header">
			<span>
				{t("Reviewing")}{" "}
				<span
					className="mono"
					style={{ color: reviewedHere ? "var(--constructive)" : undefined, fontWeight: 600 }}
				>
					{jumping ? (
						<TextInput
							className="review-header__jump"
							inputMode="numeric"
							autoFocus
							defaultValue={pos}
							style={{ width: `${String(s.order.length).length + 2}ch` }}
							onFocus={(e) => e.target.select()}
							onBlur={() => setJumping(false)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									const n = Number.parseInt(e.currentTarget.value, 10);
									if (Number.isFinite(n)) void Review.jump(n - 1);
									setJumping(false);
								} else if (e.key === "Escape") setJumping(false);
							}}
							data-qa="review-jump"
						/>
					) : (
						<span
							style={{ cursor: "pointer" }}
							onClick={() => setJumping(true)}
							data-qa="review-position"
						>
							{pos}
						</span>
					)}{" "}
					/ {s.order.length}
				</span>{" "}
				&middot;{" "}
				<Trans msg="{count} reviewed" count={<span className="mono">{s.reviewed.length}</span>} />
			</span>
			<span style={{ display: "flex", alignItems: "center", gap: ".5rem" }}>
				{newMatches.length > 0 && (
					<IconButton
						icon={mdiPlaylistPlus}
						size={16}
						label={t(
							{
								one: "Add {n} location that now matches this selection to the end",
								other: "Add {n} locations that now match this selection to the end",
							},
							{ n: newMatches.length },
						)}
						tooltipSide="bottom"
						onClick={() => void Review.appendNewMatches()}
					>
						<span className="mono">+{newMatches.length}</span>
					</IconButton>
				)}
				<IconButton
					icon={mdiClose}
					size={16}
					label={t("Exit review")}
					tooltipSide="bottom"
					onClick={Review.cancel}
					data-qa="review-cancel"
				/>
			</span>
		</div>
	);
});

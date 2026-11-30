import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePano } from "@/lib/hooks/usePano";
import { Movement, type MovementMode } from "@/lib/sv/movement";
import { t } from "@/lib/i18n";
import type { RoundLocation } from "./game";

/** Show a round while retaining the shared panorama between rounds. */
export function PanoView({
	round,
	movementMode,
	preload,
	onShown,
}: {
	round: RoundLocation;
	movementMode: MovementMode;
	/** Next round to warm while this one is hidden. Null outside the result phase. */
	preload?: RoundLocation | null;
	onShown?: (shown: boolean) => void;
}) {
	const pano = usePano();
	const hostRef = useRef<HTMLDivElement>(null);
	const [error, setError] = useState<string | null>(null);
	// Borrow the pano for the game, then hand it back with its WebGL context intact.
	useLayoutEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const release = pano.mount(host);
		return () => {
			release();
			onShown?.(false);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- borrow for the whole game
	}, []);

	useEffect(() => {
		let cancelled = false;
		setError(null);
		pano.resetHistory();

		void (async () => {
			try {
				await pano.ready();
			} catch {
				if (!cancelled) setError(t("Street View unavailable"));
				return;
			}
			if (cancelled) return;
			const shown = await pano.show(round, { concealUntilReady: true });
			if (cancelled || shown.status === "cancelled") return;
			if (!shown.value) {
				setError(t("No panorama found here"));
				return;
			}
			onShown?.(true);
		})();

		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- movement is applied separately
	}, [round]);

	// Warm the next round on the hidden pano so Next reveals rather than loads.
	useEffect(() => {
		if (!preload) return;
		let cancelled = false;
		void pano.ready().then(() => {
			if (!cancelled) void pano.preload(preload);
		});
		return () => {
			cancelled = true;
		};
	}, [pano, preload]);

	useEffect(() => {
		pano.configure({
			...Movement.options(movementMode),
			addressControl: false,
			zoomControl: false,
			fullscreenControl: false,
			showRoadLabels: false,
			enableCloseButton: false,
		});
	}, [pano, movementMode]);

	return (
		<div className="lg-pano">
			<div ref={hostRef} className="lg-pano__host" />
			{!Movement.get(movementMode).look && <div className="lg-pano__shield" aria-hidden="true" />}
			{error && <div className="lg-pano__error">{error}</div>}
		</div>
	);
}

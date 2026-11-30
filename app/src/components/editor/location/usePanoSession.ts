import { useEffect } from "react";
import { getSettings } from "@/store/settings";
import { sendHideCar } from "./PanoControls";
import { usePano } from "@/lib/hooks/usePano";
import { Editor } from "@/store/editor";
import { isPinned } from "@/types";
import { t } from "@/lib/i18n";

/** Show the open location and feed viewer walks into its draft. */
export function usePanoSession() {
	const open = Editor.use((s) => s.open);
	const location = open?.location ?? null;
	const layer = open?.layer;
	const hasLocation = location !== null;
	const { edit } = Editor.draft();
	const pano = usePano();

	useEffect(() => {
		if (!location) return;
		let cancelled = false;

		const offStatus = pano.on("loaded", () => {
			const panoId = pano.panoId;
			const position = pano.position;
			if (!panoId || !position) return;
			void edit({ panoId, ...position });
		});

		void pano.ready().then(async () => {
			if (cancelled) return;
			sendHideCar(!getSettings().showCar);
			pano.clearTrail();

			const shown = await pano.show(location);
			if (cancelled || shown.status === "cancelled") return;
			if (isPinned(location) && shown.value !== location.panoId) {
				pano.toast(t("Configured pano ID could not be found. Falling back to lat/lng."), 3000);
			}
		});

		return () => {
			cancelled = true;
			pano.clearTrail();
			offStatus();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- initialize the pano once per opening, not on draft updates
	}, [pano, layer, hasLocation]);
}

import type { Location, PolygonGeometry } from "@/bindings.gen";
import type { CameraType } from "@/bindings.consts";
import type { LatLng, PanoView } from "@/types";

/** The camera type each `generation` choice asks for. Equality, not rig family: a
 *  "Gen 4" pick excludes trekkers the way a `cameraType` metadata filter does. */
export const GENERATION_CAMERA_TYPE = {
	1: "gen1",
	23: "gen2",
	4: "gen4",
} as const satisfies Record<GeneratorSettings["generation"], CameraType>;

export interface GeneratorSettings {
	objective: GenerationObjective;
	spacing: number;
	defaultTarget: number;
	radius: number;
	rejectUnofficial: boolean;
	rejectGen1: boolean;
	rejectOfficial: boolean;
	rejectNoDescription: boolean;
	rejectDescription: boolean;
	rejectDateless: boolean;
	adjustHeading: boolean;
	headingReference: "link" | "forward" | "backward";
	headingDeviation: number;
	adjustPitch: boolean;
	pitchDeviation: number;
	fromDate: string;
	toDate: string;
	checkAllDates: boolean;
	checkLinks: boolean;
	linksDepth: number;
	onlyOneInTimeframe: boolean;
	oneCountryAtATime: boolean;
	findGeneration: boolean;
	generation: 1 | 23 | 4;
	getIntersection: boolean;
	pinpointSearch: boolean;
	pinpointAngle: number;
	selectMonths: boolean;
	fromMonth: string;
	toMonth: string;
	fromYear: string;
	toYear: string;
	findRegions: boolean;
	regionRadius: number;
	skipExisting: boolean;
	skipExistingRadius: number;
	randomInTimeline: boolean;
	showSearchOverlay: boolean;
	searchInDescription: boolean;
	searchTerms: string;
	searchMode: SearchMode;
	searchFilterType: "include" | "exclude";
	filterByLinks: boolean;
	minLinks: number;
	maxLinks: number;
	findCurves: boolean;
	minCurveAngle: number;
	adjustZoom: boolean;
	zoomLevel: number;
	/** How coverage-mode probes allocate over the road network: proportional to road
	 *  density, evenly per area, or halfway between. */
	distribution: CoverageDistribution;
	/** Multiplier on Coverage's default probe supply: 1 keeps the default plan, higher
	 *  values thin fewer coverage pixels and probe more, lower values probe less. */
	probeDensity: number;
	samplingMode: SamplingMode;
}

export type SamplingMode = "random" | "poisson" | "grid" | "blueline" | "kernels";
export type GenerationObjective = "count" | "spacing";
export type CoverageDistribution = "density" | "balanced" | "even";
export type CountSamplingPlan =
	| { mode: "random" }
	| { mode: "poisson" }
	| { mode: "grid" }
	| { mode: "blueline"; distribution: CoverageDistribution; probeDensity: number }
	| { mode: "kernels" };

export type GenerationPlan =
	| {
			objective: "count";
			sampling: CountSamplingPlan;
	  }
	| {
			objective: "spacing";
			sampling: { mode: "blueline"; spacing: number };
	  };

/** A finite supply of probe points. An empty draw means the supply is exhausted. */
export interface PointSource {
	take(n: number): Promise<LatLng[]>;
	cancel(): void;
	progress(): number;
}

export type SearchMode = "contains" | "fullword" | "startswith" | "endswith" | "sectionmatch";

const now = new Date();
const pad = (n: number) => (n < 10 ? "0" : "") + n;

export const DEFAULT_SETTINGS: GeneratorSettings = {
	objective: "count",
	spacing: 1000,
	defaultTarget: 10,
	radius: 500,
	rejectUnofficial: true,
	rejectGen1: false,
	rejectOfficial: false,
	rejectNoDescription: true,
	rejectDescription: false,
	rejectDateless: true,
	adjustHeading: true,
	headingReference: "link",
	headingDeviation: 0,
	adjustPitch: false,
	pitchDeviation: 10,
	fromDate: "2009-01",
	toDate: `${now.getFullYear()}-${pad(now.getMonth() + 1)}`,
	checkAllDates: false,
	checkLinks: false,
	linksDepth: 2,
	onlyOneInTimeframe: false,
	oneCountryAtATime: false,
	findGeneration: false,
	generation: 1,
	getIntersection: false,
	pinpointSearch: false,
	pinpointAngle: 145,
	selectMonths: false,
	fromMonth: "01",
	toMonth: "12",
	fromYear: "2007",
	toYear: String(now.getFullYear()),
	findRegions: false,
	regionRadius: 100,
	skipExisting: false,
	skipExistingRadius: 100,
	randomInTimeline: false,
	showSearchOverlay: false,
	searchInDescription: false,
	searchTerms: "",
	searchMode: "contains",
	searchFilterType: "include",
	filterByLinks: false,
	minLinks: 1,
	maxLinks: 5,
	findCurves: false,
	minCurveAngle: 30,
	adjustZoom: false,
	zoomLevel: 0,
	samplingMode: "random",
	distribution: "density",
	probeDensity: 1,
};

/** Bounds of the Coverage probe-density multiplier. */
export const PROBE_DENSITY = { min: 0.25, max: 8, step: 0.25 } as const;

const SAMPLING_MODES = new Set<SamplingMode>(["random", "poisson", "grid", "blueline", "kernels"]);
const COVERAGE_DISTRIBUTIONS = new Set<CoverageDistribution>(["density", "balanced", "even"]);
const validSpacing = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 10 && value <= 1_000_000;
const validProbeDensity = (value: unknown): value is number =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	value >= PROBE_DENSITY.min &&
	value <= PROBE_DENSITY.max;

export function normalizeGeneratorSettings(saved: unknown): GeneratorSettings {
	const value = saved && typeof saved === "object" ? (saved as Partial<GeneratorSettings>) : {};
	const settings = { ...DEFAULT_SETTINGS, ...value };
	return {
		...settings,
		objective: value.objective === "spacing" ? "spacing" : "count",
		spacing: validSpacing(value.spacing) ? value.spacing : DEFAULT_SETTINGS.spacing,
		samplingMode: SAMPLING_MODES.has(settings.samplingMode)
			? settings.samplingMode
			: DEFAULT_SETTINGS.samplingMode,
		distribution: COVERAGE_DISTRIBUTIONS.has(settings.distribution)
			? settings.distribution
			: DEFAULT_SETTINGS.distribution,
		probeDensity: validProbeDensity(value.probeDensity)
			? value.probeDensity
			: DEFAULT_SETTINGS.probeDensity,
	};
}

export function buildGenerationPlan(settings: GeneratorSettings): GenerationPlan {
	if (settings.objective === "spacing") {
		return {
			objective: "spacing",
			sampling: {
				mode: "blueline",
				spacing: validSpacing(settings.spacing) ? settings.spacing : DEFAULT_SETTINGS.spacing,
			},
		};
	}
	return settings.samplingMode === "blueline"
		? {
				objective: "count",
				sampling: {
					mode: "blueline",
					distribution: settings.distribution,
					probeDensity: validProbeDensity(settings.probeDensity)
						? settings.probeDensity
						: DEFAULT_SETTINGS.probeDensity,
				},
			}
		: { objective: "count", sampling: { mode: settings.samplingMode } };
}

export interface GeneratorStats {
	probesPerSec: number;
	locsPerSec: number;
	hitRate: number | null;
	probes: number;
	found: number;
	duplicates: number;
	rejected: number;
	spread: number | null;
}

export type GeneratorProgress =
	| { objective: "count"; found: number; target: number }
	| { objective: "spacing"; found: number; fraction: number };

export interface GeneratorRegionMeta {
	target: number;
	found: GeneratedLocation[];
	checkedPanos: Set<string>;
	isProcessing: boolean;
}

export interface GeneratorRegion {
	id: string;
	name: string;
	polygon: PolygonGeometry;
	found: GeneratedLocation[];
	target: number;
	checkedPanos: Set<string>;
	isProcessing: boolean;
}

export type GeneratedLocation = PanoView &
	Pick<Location, "lat" | "lng"> & { imageDate: string | null };

export interface GenerationCallbacks {
	onLocationsFound: (locs: GeneratedLocation[]) => void | Promise<void>;
	onProgress: (regionId: string, found: number, target: number) => void;
	onRegionComplete: (regionId: string) => void;
	onError?: (error: Error) => void;
	onDone: () => void;
}

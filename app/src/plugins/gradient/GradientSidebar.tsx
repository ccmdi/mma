import { fieldExpr } from "@/store/expr";
import { useState, useMemo, useCallback, useEffect } from "react";
import { Store } from "@/store/store";
import { Edit } from "@/store/edit";
import { Query } from "@/store/query";
import { Sidebar, Field, SegmentedControl } from "@/components/primitives/Sidebar";
import { EmptyState } from "@/components/primitives/EmptyState";
import { NSelect } from "@/components/primitives/NSelect";
import { Checkbox } from "@/components/primitives/Checkbox";
import { SelectorPicker } from "@/components/primitives/SelectorPicker";
import type { KeySpec, RGB } from "@/bindings.gen";
import type { FieldType, DatePart } from "@/bindings.consts";
import { rgbCss } from "@/lib/util/color";
import {
	getFieldDef,
	getKnownFieldKeys,
	partitionKeyOptions,
	RANGE_ID,
} from "@/lib/data/fieldDefRegistry";
import { usePickableFields, type FieldEntry } from "@/components/editor/map/FilterBuilder";
import { isNumericField, colorPartition } from "./gradientMath";
import { useSelectorPick } from "@/store/selectorPick";
import { countMissingTimezone, missingTimezoneMessage } from "@/lib/util/timezone";
import { compareNatural } from "@/lib/util/util";
import { pluginSetting } from "@/plugins/pluginStorage";
import { useSetting } from "@/store/settings";
import "./gradient.css";
import { t, msg } from "@/lib/i18n";
import { Button } from "@/components/primitives/Button";

interface GradientPreset {
	name: string;
	stops: RGB[];
}

const PRESETS: GradientPreset[] = [
	{
		name: msg("Blue-Red"),
		stops: [
			[66, 133, 244],
			[234, 67, 53],
		],
	},
	{
		name: msg("Green-Yellow-Red"),
		stops: [
			[52, 168, 83],
			[251, 188, 4],
			[234, 67, 53],
		],
	},
	{
		name: msg("Purple-Orange"),
		stops: [
			[136, 84, 208],
			[255, 152, 0],
		],
	},
	{
		name: msg("Cool-Warm"),
		stops: [
			[33, 150, 243],
			[200, 200, 200],
			[244, 67, 54],
		],
	},
	{
		name: "Viridis",
		stops: [
			[68, 1, 84],
			[59, 82, 139],
			[33, 145, 140],
			[94, 201, 98],
			[253, 231, 37],
		],
	},
];

const BUCKET_COUNTS = [5, 10, 15, 20];

// Refuse to color a partition into more groups than a human can distinguish.
const MAX_GROUPS = 100;

const gradientCss = (stops: RGB[]) =>
	`linear-gradient(to right, ${stops
		.map((s, i) => `${rgbCss(s)} ${(i / (stops.length - 1)) * 100}%`)
		.join(", ")})`;

// Gradient offers Range for numbers and dates (count bins); numeric defaults to Range.
const gradientOptions = (type: FieldType) => partitionKeyOptions(type, true);
function defaultProjection(type: FieldType): string {
	return type === "number" || type === "date"
		? RANGE_ID
		: (gradientOptions(type)[0]?.id ?? "value");
}

// Fields the map actually carries that a gradient can project.
function gradientFields(all: FieldEntry[], knownKeys: ReadonlySet<string>): FieldEntry[] {
	return all.filter((f) => {
		if (!knownKeys.has(f.key)) return false;
		const def = getFieldDef(f.key);
		return (
			!!def &&
			(isNumericField(def) || def.type === "enum" || def.type === "string" || def.type === "month")
		);
	});
}

function defaultGradientField(fields: FieldEntry[]): string {
	return (fields.find((f) => f.key === "altitude") ?? fields[0])?.key ?? "";
}

const settings = {
	fieldKey: pluginSetting("gradient", "fieldKey", ""),
	projectionId: pluginSetting("gradient", "projectionId", RANGE_ID),
	presetIdx: pluginSetting("gradient", "presetIdx", 0),
	bucketCount: pluginSetting("gradient", "bucketCount", 10),
	reversed: pluginSetting("gradient", "reversed", false),
};

export function GradientSidebar({ onClose }: { onClose: () => void }) {
	// Empty resolves to nothing, so the effective field falls back to the default below.
	const [fieldKeyRaw, setFieldKey] = settings.fieldKey.use();
	const [projectionIdRaw, setProjectionId] = settings.projectionId.use();
	const [presetIdxRaw, setPresetIdx] = settings.presetIdx.use();
	const [bucketCount, setBucketCount] = settings.bucketCount.use();
	const [reversed, setReversed] = settings.reversed.use();
	const [applying, setApplying] = useState(false);
	const [lastResult, setLastResult] = useState<{
		groups: number;
		applied: boolean;
		skipped: number;
	} | null>(null);
	const picker = useSelectorPick();
	const dateTimezone = useSetting("dateTimezone");

	const map = Store.get().map;

	const allFields = usePickableFields();
	const knownKeys = getKnownFieldKeys();
	const fields = useMemo(() => gradientFields(allFields, knownKeys), [allFields, knownKeys]);

	// Persisted values are global; fall back when they don't resolve on this map.
	const fieldKey = fields.some((f) => f.key === fieldKeyRaw)
		? fieldKeyRaw
		: defaultGradientField(fields);
	const presetIdx = presetIdxRaw < PRESETS.length ? presetIdxRaw : 0;
	const preset = PRESETS[presetIdx];
	const stops = reversed ? [...preset.stops].reverse() : preset.stops;
	const fieldOpt = fields.find((f) => f.key === fieldKey);
	const fieldType = (fieldOpt?.def?.type ?? "string") as FieldType;
	const projOptions = useMemo(() => gradientOptions(fieldType), [fieldType]);
	const projectionId = projOptions.some((p) => p.id === projectionIdRaw)
		? projectionIdRaw
		: defaultProjection(fieldType);

	const applyGradient = useCallback(async () => {
		if (!fieldOpt || !map) return;
		setApplying(true);
		try {
			const key: KeySpec =
				projectionId === RANGE_ID
					? { kind: "numericBin", binning: { by: "count", n: bucketCount } }
					: projectionId === "value"
						? { kind: "value" }
						: {
								kind: "datePart",
								part: projectionId as DatePart,
								tzLocal: dateTimezone === "location",
							};

			const groups = await Query.read(picker.selector, {
				kind: "groupBy",
				by: fieldExpr(fieldKey),
				key,
			});
			if (key.kind !== "numericBin") groups.sort((a, b) => compareNatural(a.key, b.key));
			const skipped = await countMissingTimezone(
				picker.selector,
				fieldKey,
				fieldType,
				key.kind === "datePart" && key.tzLocal,
			);
			if (groups.length > MAX_GROUPS) {
				setLastResult({ groups: groups.length, applied: false, skipped });
				return;
			}
			setLastResult({ groups: groups.length, applied: true, skipped });
			if (groups.length === 0) return;

			const sels = colorPartition(groups, {
				fieldKey: fieldKey,
				fieldType,
				spec: key,
				stops,
				narrowed: picker.choice.pick === "selection",
				ordinal: projectionId === RANGE_ID,
				eqFilter: projectionId === "value",
			});
			if (sels.length === 0) return;

			await Edit.selections({ kind: "active", op: { kind: "set", selections: sels } });
		} finally {
			setApplying(false);
		}
	}, [
		fieldKey,
		fieldOpt,
		fieldType,
		projectionId,
		map,
		bucketCount,
		stops,
		picker.selector,
		picker.choice.pick,
		dateTimezone,
	]);

	// The result line describes the last apply; stale once any input changes.
	useEffect(() => {
		setLastResult(null);
	}, [fieldKey, projectionId, presetIdx, bucketCount, reversed, picker.selector]);

	return (
		<Sidebar title={t("Gradient")} onBack={onClose} className="gradient-sidebar">
			{fields.length === 0 ? (
				<EmptyState>{t("No extra fields on this map. Enrich locations first.")}</EmptyState>
			) : (
				<>
					<Field label={t("Apply to")}>
						<SelectorPicker ctl={picker} />
					</Field>
					<div className="gradient-sidebar__row">
						<Field label={t("Field")}>
							<NSelect
								value={fieldKey}
								onChange={(e) => {
									const key = e.target.value;
									setFieldKey(key);
									const ft = (fields.find((f) => f.key === key)?.def?.type ??
										"string") as FieldType;
									const opts = gradientOptions(ft);
									if (!opts.some((p) => p.id === projectionId))
										setProjectionId(defaultProjection(ft));
								}}
							>
								{fields.map((f) => (
									<option key={f.key} value={f.key}>
										{f.label}
									</option>
								))}
							</NSelect>
						</Field>
						<Field label={t("Group by")}>
							<NSelect
								value={projectionId}
								disabled={projOptions.length <= 1}
								onChange={(e) => {
									setProjectionId(e.target.value);
								}}
							>
								{projOptions.map((p) => (
									<option key={p.id} value={p.id}>
										{t(p.label)}
									</option>
								))}
							</NSelect>
						</Field>
					</div>

					<Field label={t("Buckets")}>
						<SegmentedControl
							value={bucketCount}
							onChange={setBucketCount}
							options={BUCKET_COUNTS.map((n) => ({
								value: n,
								label: String(n),
								disabled: projectionId !== RANGE_ID,
								title: projectionId !== RANGE_ID ? t("Only applies to Range grouping") : undefined,
							}))}
						/>
					</Field>

					<Field label={t("Gradient")}>
						<div className="gradient-sidebar__presets">
							{PRESETS.map((p, i) => (
								<button
									key={p.name}
									className={`gradient-sidebar__preset ${i === presetIdx ? "gradient-sidebar__preset--active" : ""}`}
									onClick={() => {
										setPresetIdx(i);
									}}
									title={t(p.name)}
								>
									<div
										className="gradient-sidebar__preset-bar"
										style={{
											background: gradientCss(reversed ? [...p.stops].reverse() : p.stops),
										}}
									/>
								</button>
							))}
						</div>
						<div className="gradient-sidebar__preview-labels">
							<span>{t("Low")}</span>
							<span>{t("High")}</span>
						</div>
						<Checkbox checked={reversed} onChange={(e) => setReversed(e.target.checked)}>
							{t("Reverse")}
						</Checkbox>
					</Field>

					<div className="gradient-sidebar__apply-row">
						<Button
							variant="primary"
							onClick={() => void applyGradient()}
							disabled={applying || !fieldKey}
						>
							{t("Apply")}
						</Button>
						{lastResult != null && (
							<span className="gradient-sidebar__result">
								{!lastResult.applied
									? t("{n} groups. Too many to color (max {max}).", {
											n: lastResult.groups,
											max: MAX_GROUPS,
										})
									: lastResult.groups === 0
										? t("No groups found")
										: t(
												{ one: "{n} group applied", other: "{n} groups applied" },
												{ n: lastResult.groups },
											)}
							</span>
						)}
					</div>
					{lastResult != null && lastResult.skipped > 0 && (
						<div className="gradient-sidebar__skipped">
							{missingTimezoneMessage(lastResult.skipped)}
						</div>
					)}
				</>
			)}
		</Sidebar>
	);
}

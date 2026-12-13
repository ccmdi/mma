import { useState, useEffect, useMemo, type ReactNode } from "react";
import clsx from "clsx";
import { Query } from "@/store/query";
import { Tag } from "@/store/tag";
import { NSelect } from "@/components/primitives/NSelect";
import type { CountBy, KeySpec } from "@/bindings.gen";
import type { DatePart, FieldType } from "@/bindings.consts";
import { Provider } from "@/lib/data/provider";
import { projectionsForType, partitionKeyOptions, RANGE_ID } from "@/lib/data/fieldDefRegistry";
import { usePickableFields } from "@/components/editor/map/FilterBuilder";
import { all, has, not } from "@/store/selections";
import {
	SubjectPicker,
	subjectExpr,
	subjectReady,
	useSubjectProblem,
	type Subject,
} from "@/components/editor/map/SubjectPicker";
import { useSelectorPick } from "@/store/selectorPick";
import { SelectorPicker } from "@/components/primitives/SelectorPicker";
import { useSetting } from "@/store/settings";
import {
	Dialog,
	DialogActions,
	DialogContent,
	DialogForm,
	type DialogProps,
} from "@/components/primitives/Dialog";
import { Hint } from "@/components/primitives/Hint";
import { TextInput } from "@/components/primitives/TextInput";
import { Checkbox } from "@/components/primitives/Checkbox";
import { CoverageBar } from "@/components/primitives/CoverageBar";
import { t, msg } from "@/lib/i18n";
import { fillTemplate } from "@/lib/util/format";
import { compareNatural } from "@/lib/util/util";
import { countMissingTimezone, missingTimezoneMessage } from "@/lib/util/timezone";

interface Preview {
	total: number;
	have: number;
	groups: number;
	covered: number;
}

/** `{value}` alone keeps today's names; a prefix such as `Camera/{value}` files them in a folder. */
const DEFAULT_TEMPLATE = "{value}";
const MANY_TAGS = 100;
/** A list field grouped by how many members it holds, not by each member. */
const COUNT_ID = "count";
const COUNT_RANGE_ID = "countRange";

export function ApplyFieldAsTagsDialog({ open, onOpenChange }: DialogProps) {
	const tzDefault = useSetting("dateTimezone") === "location";
	const [subject, setSubject] = useState<Subject>({ field: "" });
	const problem = useSubjectProblem(subject);
	const ready = subjectReady(subject, problem);
	const field = "field" in subject ? subject.field : "";
	const [projectionId, setProjectionId] = useState("");
	const [width, setWidth] = useState("");
	const [tzLocal, setTzLocal] = useState(tzDefault);
	const [tagMissing, setTagMissing] = useState(false);
	const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
	const picker = useSelectorPick();
	const fields = usePickableFields();

	const typeOf = (picked: Subject): FieldType =>
		"field" in picked
			? (fields.find((f) => f.key === picked.field)?.def.type ?? "string")
			: "number";
	const fieldType = typeOf(subject);
	const projOptions = [
		...partitionKeyOptions(fieldType, false),
		...(fieldType === "array"
			? [
					{ id: COUNT_ID, label: msg("Count") },
					{ id: COUNT_RANGE_ID, label: msg("Count range") },
				]
			: []),
	];
	const counted = projectionId === COUNT_ID || projectionId === COUNT_RANGE_ID;
	const isRange = projectionId === RANGE_ID || projectionId === COUNT_RANGE_ID;
	const by = counted ? `len(${subjectExpr(subject)})` : subjectExpr(subject);
	const selectedProj = projectionsForType(fieldType).find((p) => p.id === projectionId);
	const hasTzData = fields.some((f) => f.key === "timezone");
	const showTz = !isRange && selectedProj?.needsTz === true && fieldType === "date";
	const useRowTz = showTz && tzLocal && hasTzData;
	const [tzGap, setTzGap] = useState(0);

	useEffect(() => {
		let live = true;
		void countMissingTimezone(picker.selector, field, fieldType, useRowTz).then((n) => {
			if (live) setTzGap(n);
		});
		return () => {
			live = false;
		};
	}, [picker.selector, field, fieldType, useRowTz]);
	const showWidth = isRange;
	const widthValid = !showWidth || Number(width) > 0;

	const key = useMemo((): KeySpec | null => {
		if (!ready || !widthValid) return null;
		if (isRange) return { kind: "numericBin", binning: { by: "width", w: Number(width) } };
		if (projectionId === "value" || projectionId === COUNT_ID) return { kind: "value" };
		return { kind: "datePart", part: projectionId as DatePart, tzLocal: tzLocal && hasTzData };
	}, [ready, widthValid, isRange, width, projectionId, tzLocal, hasTzData]);

	const [loaded, setLoaded] = useState<{
		by: string;
		key: KeySpec | null;
		preview: Preview;
	} | null>(null);
	useEffect(() => {
		if (!ready) return;
		let live = true;
		const selector = picker.selector;
		void Promise.all([
			Query.read(selector, { kind: "count" }),
			field ? Query.read(all(selector, has(field)), { kind: "count" }) : null,
			key
				? Query.read(selector, { kind: "countBy", by: [by], key }).then((counts) => counts[0])
				: Promise.resolve<CountBy>({ counts: [], covered: 0 }),
		]).then(([total, held, grouped]) => {
			if (!live) return;
			setLoaded({
				by,
				key,
				preview: {
					total,
					have: held ?? grouped.covered,
					groups: grouped.counts.length,
					covered: grouped.covered,
				},
			});
		});
		return () => {
			live = false;
		};
	}, [picker.selector, ready, field, by, key]);

	const preview = ready ? (loaded?.preview ?? null) : null;
	const pending = ready && (loaded?.by !== by || loaded.key !== key);
	const ungrouped = preview && tagMissing ? preview.total - preview.covered : 0;
	const counts = preview && {
		tags: preview.groups + (ungrouped > 0 ? 1 : 0),
		locations: preview.covered + ungrouped,
	};

	const handleSubjectChange = (next: Subject) => {
		setSubject(next);
		if ("expr" in next && "expr" in subject) return;
		setProjectionId(projectionsForType(typeOf(next))[0]?.id ?? "");
		setWidth("");
		setTzLocal(tzDefault);
	};

	const fieldLabel = fields.find((f) => f.key === field)?.label ?? subjectExpr(subject);
	const missingName = t("No {field} data", { field: fieldLabel });
	const tagName = (value: string) => fillTemplate(template, { value, field: fieldLabel });

	const handleApply = async () => {
		if (!key) return;

		const groups = await Query.read(picker.selector, { kind: "groupBy", by, key });
		if (key.kind !== "numericBin") groups.sort((a, b) => compareNatural(a.key, b.key));

		// Rust drops rows whose key does not resolve, so whatever the groups miss is exactly
		// the set with no value for this field.
		const grouped = [...new Set(groups.flatMap((g) => g.ids))];
		const missing = tagMissing
			? all(picker.selector, not({ type: "Locations", locations: grouped, name: null }))
			: null;
		const missingCount = missing ? await Query.read(missing, { kind: "count" }) : 0;
		if (groups.length === 0 && missingCount === 0) return;

		const keys = groups.map((g) => g.key);
		const labels = field && !counted ? await Provider.labels(field, keys, key) : keys;
		// Groups with the same label reuse one tag.
		for (const [i, g] of groups.entries())
			await Tag.assign({ type: "Locations", locations: g.ids, name: null }, [
				{ name: tagName(labels[i]) },
			]);
		if (missing && missingCount > 0) await Tag.assign(missing, [{ name: tagName(missingName) }]);
		onOpenChange(false);
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(v) => {
				onOpenChange(v);
				if (!v) {
					setSubject({ field: "" });
					setProjectionId("");
					setWidth("");
					setTzLocal(tzDefault);
					setTagMissing(false);
					setTemplate(DEFAULT_TEMPLATE);
				}
			}}
		>
			<DialogContent title={t("Apply metadata as tags")}>
				<DialogForm onSubmit={() => void handleApply()}>
					<SelectorPicker ctl={picker} />
					<div style={{ display: "flex", gap: "0.5rem" }}>
						<SubjectPicker
							fields={fields}
							subject={subject}
							onChange={handleSubjectChange}
							problem={problem}
							compact
							style={{ flex: 1 }}
							autoFocus
						/>
						{ready && projOptions.length > 1 && (
							<NSelect
								compact
								value={projectionId}
								onChange={(e) => setProjectionId(e.target.value)}
							>
								{projOptions.map((p) => (
									<option key={p.id} value={p.id}>
										{t(p.label)}
									</option>
								))}
							</NSelect>
						)}
					</div>
					{showWidth && (
						<TextInput
							type="number"
							min="0"
							value={width}
							onChange={(e) => setWidth(e.target.value)}
							placeholder={t("Bucket width...")}
						/>
					)}
					{showTz && (
						<Checkbox
							checked={tzLocal && hasTzData}
							disabled={!hasTzData}
							onChange={(e) => setTzLocal(e.target.checked)}
							title={hasTzData ? undefined : t("No locations have timezone data")}
						>
							{t("Location timezone")}
						</Checkbox>
					)}
					{tzGap > 0 && <Hint>{missingTimezoneMessage(tzGap)}</Hint>}
					{ready && (
						<div className={clsx("apply-tags__coverage", pending && "is-pending")}>
							<span className="apply-tags__coverage-label">
								{t("Locations with {field}", { field: fieldLabel })}
							</span>
							<CoverageBar
								ratio={preview && preview.total > 0 ? preview.have / preview.total : 0}
								status
								className="coverage-bar--wide"
							/>
						</div>
					)}
					{ready && (
						<label className="bulk-operation__option">
							{t("Tag name")}
							<TextInput
								value={template}
								onChange={(e) => setTemplate(e.target.value)}
								placeholder={DEFAULT_TEMPLATE}
								title={t(
									"{value} is the projected value, {field} the field label. A / makes a folder.",
								)}
							/>
						</label>
					)}
					{ready && (
						<Checkbox checked={tagMissing} onChange={(e) => setTagMissing(e.target.checked)}>
							{t("Tag locations with no value as “{name}”", { name: missingName })}
						</Checkbox>
					)}
					<DialogActions
						start={
							<ApplySummary
								preview={preview}
								pending={pending}
								needsWidth={ready && !key}
								tags={counts?.tags ?? 0}
								locations={counts?.locations ?? 0}
								fieldLabel={fieldLabel}
								suggestRange={fieldType === "number" && !isRange}
							/>
						}
						cancel
						primary={{ label: t("Apply"), disabled: !key || !counts?.tags }}
					/>
				</DialogForm>
			</DialogContent>
		</Dialog>
	);
}

function ApplySummary({
	preview,
	pending,
	needsWidth,
	tags,
	locations,
	fieldLabel,
	suggestRange,
}: {
	preview: Preview | null;
	pending: boolean;
	needsWidth: boolean;
	tags: number;
	locations: number;
	fieldLabel: string;
	suggestRange: boolean;
}) {
	let state: "blank" | "empty" | "warning" | "ready" = "ready";
	let head: ReactNode = null;
	let note: ReactNode = null;
	if (needsWidth) {
		state = "empty";
		head = t("Enter a bucket width");
	} else if (!preview) {
		state = "blank";
	} else if (tags === 0) {
		state = "empty";
		head = t("No tags to create");
		note =
			preview.total === 0
				? t("No locations to tag")
				: preview.have === 0
					? t(
							{
								one: "The {n} location has no {field}",
								other: "None of the {n} locations have {field}",
							},
							{ n: preview.total, field: fieldLabel },
						)
					: t("No values could be grouped");
	} else {
		head = (
			<>
				{t({ one: "{n} tag", other: "{n} tags" }, { n: tags })}
				<span className="apply-tags__summary-sep" aria-hidden>
					·
				</span>
				{t({ one: "{n} location", other: "{n} locations" }, { n: locations })}
			</>
		);
		if (tags > MANY_TAGS) {
			state = "warning";
			note = suggestRange
				? t("That's a lot of tags. Range groups numbers into buckets.")
				: t("That's a lot of tags. Try a coarser grouping.");
		}
	}
	// Both lines always render so the footer keeps one height through every state.
	return (
		<div
			className={clsx("apply-tags__summary", `is-${state}`, pending && "is-pending")}
			aria-live="polite"
		>
			<span className="apply-tags__summary-head truncate">{head ?? "\u00a0"}</span>
			<span className="apply-tags__summary-note truncate">{note ?? "\u00a0"}</span>
		</div>
	);
}

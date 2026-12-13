/* eslint-disable react-refresh/only-export-components */
import { useState, useEffect, useMemo } from "react";
import { Store } from "@/store/store";
import { Edit } from "@/store/edit";
import { Query } from "@/store/query";
import type { Selection, FilterOp, FieldDef } from "@/bindings.gen";
import { addSelection, filterIsLocalTime, type FilterOpKind, OP_LABELS } from "@/store/selections";
import { NSelect } from "@/components/primitives/NSelect";
import {
	fieldLabel,
	fieldValueLabel,
	getAllFieldDefs,
	getFieldDef,
	getFieldKeys,
	getKnownFieldKeys,
	declaredValues,
} from "@/lib/data/fieldDefRegistry";
import { useEvent } from "@/lib/events";
import { pickPeriodEnd, hasTimeOfDay, dateParts, partsToEpoch } from "@/lib/util/date";
import { countMissingTimezone, missingTimezoneMessage } from "@/lib/util/timezone";
import { toast } from "@/lib/util/toast";
import { useSetting } from "@/store/settings";
import { DatePicker, type DateFlagProps } from "@/components/primitives/DatePicker";
import { Icon } from "@/components/primitives/Icon";
import { Button } from "@/components/primitives/Button";
import { TextInput } from "@/components/primitives/TextInput";
import {
	SubjectPicker,
	subjectReady,
	useSubjectProblem,
	type Subject,
} from "@/components/editor/map/SubjectPicker";
import type { Selector } from "@/types";
import { mdiArrowRight, mdiArrowLeft } from "@mdi/js";
import { t, msg } from "@/lib/i18n";

const ALL_OPS: FilterOpKind[] = ["eq", "neq", "gt", "lt", "gte", "lte", "between", "has", "nothas"];
const EQUALITY_OPS: FilterOpKind[] = ["eq", "neq", "has", "nothas"];
const DATE_OPS: FilterOpKind[] = ["between", "gt", "lt", "gte", "lte", "has", "nothas"];
const ARRAY_OPS: FilterOpKind[] = [
	"contains",
	"notcontains",
	"eq",
	"neq",
	"gt",
	"lt",
	"gte",
	"lte",
	"between",
	"has",
	"nothas",
];
const ARRAY_OP_LABELS: Partial<Record<FilterOpKind, string>> = {
	eq: msg("length ="),
	neq: msg("length !="),
	gt: msg("length >"),
	lt: msg("length <"),
	gte: msg("length >="),
	lte: msg("length <="),
	between: msg("length between"),
};
const filterBuilderState = new Map<string, FilterFormSeed>();

function opsForType(type: string | undefined): FilterOpKind[] {
	if (type === "enum" || type === "boolean") return EQUALITY_OPS;
	if (type === "date") return DATE_OPS;
	if (type === "array") return ARRAY_OPS;
	return ALL_OPS;
}

export interface FieldEntry {
	key: string;
	label: string;
	def: FieldDef;
}

export function useExtraFieldKeys(): FieldEntry[] {
	const userDefs = Store.use((s) => s.fieldDefs);
	const pluginVersion = useEvent("fields:changed");
	return useMemo(() => {
		const allDefs = getAllFieldDefs();
		return getFieldKeys()
			.map((key) => ({ key, label: fieldLabel(key), def: allDefs[key] ?? { type: "string" } }))
			.sort((a, b) => a.label.localeCompare(b.label));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the two change signals
	}, [userDefs, pluginVersion]);
}

/** {@link useExtraFieldKeys} without this map's own fields that no location holds. */
export function usePickableFields(): FieldEntry[] {
	const all = useExtraFieldKeys();
	const changed = useEvent("snapshot:changed");
	const [held, setHeld] = useState<ReadonlySet<string> | null>(null);
	useEffect(() => {
		let live = true;
		void Query.read({ type: "Everything" }, { kind: "coverage" }).then((coverage) => {
			if (live) setHeld(new Set(coverage.map(([key]) => key)));
		});
		return () => {
			live = false;
		};
	}, [changed]);
	return useMemo(() => {
		if (!held) return all;
		const defined = getKnownFieldKeys();
		return all.filter((f) => !defined.has(f.key) || held.has(f.key));
	}, [all, held]);
}

const TIMEZONE_VALUES = Intl.supportedValuesOf("timeZone");

function useEnumValues(fieldKey: string | undefined, def: FieldDef | undefined): string[] {
	const [values, setValues] = useState<string[]>([]);
	useEffect(() => {
		if (def?.type !== "enum") {
			setValues([]);
			return;
		}
		const declared = declaredValues(def);
		if (declared) {
			setValues(declared);
			return;
		}
		if (fieldKey === "timezone") {
			setValues(TIMEZONE_VALUES);
			return;
		}
		if (!fieldKey) {
			setValues([]);
			return;
		}
		void Query.read({ type: "Everything" }, { kind: "values", field: fieldKey }).then((values) =>
			setValues(values),
		);
	}, [fieldKey, def]);
	return values;
}

function FilterValueInput({
	fieldEntry,
	op,
	value,
	onChange,
	placeholder,
	...dateFlags
}: {
	fieldEntry: FieldEntry | undefined;
	op?: FilterOpKind;
	value: string;
	onChange: (v: string) => void;
	placeholder?: string;
} & DateFlagProps) {
	const type = fieldEntry?.def.type;
	const def = fieldEntry?.def;
	const enumValues = useEnumValues(fieldEntry?.key, def);
	const exactDateFormat = useSetting("exactDateFormat");

	if (type === "enum") {
		return (
			<NSelect value={value} onChange={(e) => onChange(e.target.value)}>
				<option value="">--</option>
				{enumValues.map((v) => (
					<option key={v} value={v}>
						{fieldValueLabel(def, v)}
					</option>
				))}
			</NSelect>
		);
	}

	if (type === "boolean") {
		return (
			<NSelect value={value} onChange={(e) => onChange(e.target.value)}>
				<option value="">--</option>
				<option value="true">{t("True")}</option>
				<option value="false">{t("False")}</option>
			</NSelect>
		);
	}

	if (type === "date" || type === "month") {
		return (
			<DatePicker
				{...dateFlags}
				mode={type}
				value={value}
				onChange={onChange}
				showTime={type === "date" && exactDateFormat === "datetime"}
				wallClock={dateFlags.tzLocal}
			/>
		);
	}

	if (type === "array" && (op === "contains" || op === "notcontains")) {
		return (
			<TextInput
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder ?? t("Value")}
			/>
		);
	}

	if (type === "number" || type === "array") {
		return (
			<TextInput
				type="number"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder ?? (type === "array" ? t("Length") : t("Value"))}
			/>
		);
	}

	return (
		<TextInput
			value={value}
			onChange={(e) => onChange(e.target.value)}
			placeholder={placeholder ?? t("Value")}
		/>
	);
}

type FieldTestSeed = {
	field: string;
	op: FilterOpKind;
	value: string;
	value2: string;
	anyYear?: boolean;
	anyTime?: boolean;
	tzLocal?: boolean;
};

/** What the form opens on: a field test's pieces, or an expression. */
type FilterFormSeed = FieldTestSeed | { expr: string };

/** What the form submits: one field test, or the expression typed in its place. */
type FormSelector = Extract<Selector, { type: "Filter" | "Where" }>;

/** The predicate the form's flat pieces spell: the kind, its operand(s), the clock frame. */
export function filterTest(
	op: FilterOpKind,
	value: string | number | boolean | null,
	value2: string | number | undefined,
	tzLocal: boolean,
): FilterOp {
	switch (op) {
		case "has":
		case "nothas":
			return { op };
		case "eq":
		case "neq":
		case "contains":
		case "notcontains":
			return { op, value };
		case "gt":
		case "lt":
		case "gte":
		case "lte":
			return { op, value, tzLocal };
		case "between":
			return { op, lo: value, hi: value2, tzLocal };
		case "between_anyyear":
		case "between_anytime":
			return { op, lo: String(value), hi: String(value2), tzLocal };
	}
}

/** Reverse of filterTest: turn a stored Filter selection back into editable form state. */
export function filterPropsToSeed(
	p: Extract<Selection["selector"], { type: "Filter" }>,
): FieldTestSeed {
	const test = p.test;
	let op: FilterOpKind = test.op;
	let anyYear = false;
	let anyTime = false;
	if (op === "between_anyyear") {
		op = "between";
		anyYear = true;
	} else if (op === "between_anytime") {
		op = "between";
		anyTime = true;
	}
	const [value, value2] = "lo" in test ? [test.lo, test.hi] : "value" in test ? [test.value] : [];
	return {
		field: p.field,
		op,
		value: value == null ? "" : String(value),
		value2: value2 == null ? "" : String(value2),
		anyYear,
		anyTime,
		tzLocal: filterIsLocalTime(test),
	};
}

/** Shared field/op/value editor, or an expression in their place. `onSubmit` receives the
 *  selector; create mode persists draft state under `persistKey`, edit mode seeds from
 *  `initial` and shows Cancel. */
export function FilterForm({
	initial,
	persistKey,
	submitLabel,
	onSubmit,
	onClose,
}: {
	initial?: FilterFormSeed;
	persistKey?: string;
	submitLabel: string;
	onSubmit: (selector: FormSelector) => void;
	onClose?: () => void;
}) {
	const fields = usePickableFields();
	const seed = initial ?? (persistKey ? filterBuilderState.get(persistKey) : undefined);
	const saved = seed && "field" in seed ? seed : undefined;
	const [subject, setSubject] = useState<Subject>(() =>
		seed && "expr" in seed ? seed : { field: saved?.field || fields[0]?.key || "" },
	);
	const problem = useSubjectProblem(subject);
	const field = "field" in subject ? subject.field : "";
	const [op, setOp] = useState<FilterOpKind>(() => {
		const initial = saved?.op ?? "eq";
		const ops = opsForType(
			fields.find((f) => f.key === (saved?.field || fields[0]?.key))?.def.type,
		);
		return ops.includes(initial) ? initial : ops[0];
	});
	const [value, setValue] = useState(saved?.value ?? "");
	const [value2, setValue2] = useState(saved?.value2 ?? "");
	const [anyYear, setAnyYear] = useState(saved?.anyYear ?? false);
	const [anyTime, setAnyTime] = useState(saved?.anyTime ?? false);
	const [tzLocal, setTzLocal] = useState(saved?.tzLocal ?? false);
	const fieldEntry = fields.find((f) => f.key === field);
	const isArrayContains =
		fieldEntry?.def.type === "array" && (op === "contains" || op === "notcontains");
	const isNumeric =
		fieldEntry?.def.type === "number" ||
		fieldEntry?.def.type === "date" ||
		(fieldEntry?.def.type === "array" && !isArrayContains);
	const isBool = fieldEntry?.def.type === "boolean";
	const isDateLike = fieldEntry?.def.type === "date" || fieldEntry?.def.type === "month";
	const isExactDate = fieldEntry?.def.type === "date";
	const availableOps = opsForType(fieldEntry?.def.type);
	const isBetween = op === "between" || op === "between_anyyear" || op === "between_anytime";
	const circular = fieldEntry?.def.comparison?.type === "circular";

	useEffect(() => {
		if (persistKey)
			filterBuilderState.set(
				persistKey,
				"expr" in subject ? subject : { field, op, value, value2, anyYear, anyTime, tzLocal },
			);
	}, [persistKey, subject, field, op, value, value2, anyYear, anyTime, tzLocal]);

	const handleSubjectChange = (next: Subject) => {
		setSubject(next);
		if ("expr" in next) return;
		const entry = fields.find((f) => f.key === next.field);
		const ops = opsForType(entry?.def.type);
		const newOp = ops.includes(op) ? op : ops[0];
		if (newOp !== op) setOp(newOp);
		setValue("");
		setValue2("");
		setAnyYear(false);
		setAnyTime(false);
		setTzLocal(false);
	};

	// tzLocal is an independent toggle: it survives op changes (the values' encoding
	// frame never silently flips) and composes with anyYear/anyTime.
	const handleOpChange = (newOp: FilterOpKind) => {
		setOp(newOp);
		if (newOp !== "between") {
			setAnyYear(false);
			setAnyTime(false);
		}
	};

	// Toggle wall-clock-in-location-timezone mode. The picker re-encodes between a
	// local-time instant (off) and a wall-clock-as-UTC instant (on); convert the
	// existing values so the displayed wall-clock numbers are preserved.
	const handleTzLocalToggle = (checked: boolean) => {
		setTzLocal(checked);
		// Re-encode epoch values between frames; anyYear/anyTime string values
		// ("MM-DD"/"HH:MM") pass through the NaN guard untouched.
		const convert = (v: string): string => {
			const n = Number(v);
			if (!v || isNaN(n)) return v;
			return String(partsToEpoch(dateParts(n, !checked), checked));
		};
		setValue(convert(value));
		setValue2(convert(value2));
	};

	const handleAnyYearToggle = (checked: boolean) => {
		setAnyYear(checked);
		if (checked) {
			setAnyTime(false);
			const convert = (v: string): string => {
				if (!v) return "";
				if (isExactDate) {
					const n = Number(v);
					if (!isNaN(n) && v !== "") {
						const p = dateParts(n, tzLocal);
						return `${String(p.mo + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
					}
				}
				const ym = /^\d{4}-(\d{2})$/.exec(v);
				if (ym) return ym[1];
				return v;
			};
			setValue(convert(value));
			setValue2(convert(value2));
		} else {
			const now = new Date();
			const yr = now.getFullYear();
			const convert = (v: string): string => {
				if (!v) return "";
				if (isExactDate) {
					const md = /^(\d{2})-(\d{2})$/.exec(v);
					if (md) {
						return String(
							partsToEpoch({ y: yr, mo: Number(md[1]) - 1, d: Number(md[2]) }, tzLocal),
						);
					}
				}
				if (/^\d{2}$/.test(v)) return `${yr}-${v}`;
				return v;
			};
			setValue(convert(value));
			setValue2(convert(value2));
		}
	};

	const handleAnyTimeToggle = (checked: boolean) => {
		setAnyTime(checked);
		if (checked) {
			setAnyYear(false);
			const convert = (v: string): string => {
				if (!v) return "";
				const n = Number(v);
				if (!isNaN(n) && v !== "") {
					const p = dateParts(n, tzLocal);
					return `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
				}
				return "";
			};
			setValue(convert(value));
			setValue2(convert(value2));
		} else {
			setValue("");
			setValue2("");
		}
	};

	const needsValue = "field" in subject && op !== "has" && op !== "nothas";
	const toMonthDay = (v: string): string => {
		if (!v) return "";
		if (/^\d{2}-\d{2}$/.test(v)) return v;
		if (/^\d{2}$/.test(v)) return `${v}-01`;
		const n = Number(v);
		if (!isNaN(n) && v !== "") {
			const d = new Date(n * 1000);
			return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
		}
		const ym = /^\d{4}-(\d{2})$/.exec(v);
		if (ym) return `${ym[1]}-01`;
		return v;
	};
	const handleAdd = () => {
		if (!subjectReady(subject, problem)) return;
		if ("expr" in subject) {
			onSubmit({ type: "Where", expr: subject.expr });
			onClose?.();
			return;
		}
		const submit = (test: FilterOp) => {
			onSubmit({ type: "Filter", field, test });
			onClose?.();
		};
		if (needsValue && !value) return;
		if (isBool) {
			submit(filterTest(op, needsValue ? value === "true" : null, undefined, false));
			return;
		}
		let finalOp: FilterOpKind = op;
		if (isBetween && anyYear) finalOp = "between_anyyear";
		if (isBetween && anyTime) finalOp = "between_anytime";
		let parsed: string | number | null;
		let parsed2: string | number | undefined;
		if (anyYear && isBetween) {
			parsed = toMonthDay(value);
			parsed2 = toMonthDay(value2);
		} else if (anyTime && isBetween) {
			parsed = value;
			parsed2 = value2;
		} else {
			parsed = needsValue ? (isNumeric ? Number(value) : value) : null;
			parsed2 = isBetween ? (isNumeric ? Number(value2) : value2) : undefined;
		}
		if (
			isBetween &&
			!anyYear &&
			!anyTime &&
			isNumeric &&
			!circular &&
			parsed != null &&
			parsed2 != null &&
			Number(parsed) > Number(parsed2)
		) {
			[parsed, parsed2] = [parsed2, parsed];
		}
		// A date pick denotes a period: midnight = the day, an explicit time = the minute.
		// Bounds that mean "through the end of the pick" expand to the period end.
		if (isExactDate && !anyYear && !anyTime) {
			const grain = (v: number): "day" | "minute" => (hasTimeOfDay(v, tzLocal) ? "minute" : "day");
			if (isBetween && typeof parsed2 === "number") {
				parsed2 = pickPeriodEnd(parsed2, grain(parsed2), tzLocal);
			} else if ((op === "gt" || op === "lte") && typeof parsed === "number") {
				parsed = pickPeriodEnd(parsed, grain(parsed), tzLocal);
			}
		}
		submit(filterTest(finalOp, parsed, parsed2, isExactDate && tzLocal));
	};

	const showAnyYear = isBetween && isDateLike;
	const showAnyTime = isBetween && isExactDate;
	const showTzLocal = isExactDate;

	const handleYearSelect =
		isBetween && fieldEntry?.def.type === "month"
			? (year: number) => {
					setValue(`${year}-01`);
					setValue2(`${year}-12`);
				}
			: undefined;

	return (
		<form
			className="extra-filter-builder"
			onSubmit={(e) => {
				e.preventDefault();
				handleAdd();
			}}
		>
			<label>{t("Filter by metadata:")}</label>
			<SubjectPicker
				fields={fields}
				subject={subject}
				onChange={handleSubjectChange}
				problem={problem}
			/>
			{"field" in subject && (
				<NSelect value={op} onChange={(e) => handleOpChange(e.target.value as FilterOpKind)}>
					{availableOps.map((o) => (
						<option key={o} value={o}>
							{t((fieldEntry?.def.type === "array" && ARRAY_OP_LABELS[o]) || OP_LABELS[o])}
						</option>
					))}
				</NSelect>
			)}
			{needsValue && (
				<FilterValueInput
					fieldEntry={fieldEntry}
					op={op}
					value={value}
					onChange={setValue}
					anyYear={anyYear}
					onAnyYearToggle={handleAnyYearToggle}
					showAnyYear={showAnyYear}
					anyTime={anyTime}
					onAnyTimeToggle={handleAnyTimeToggle}
					showAnyTime={showAnyTime}
					tzLocal={tzLocal}
					onTzLocalToggle={handleTzLocalToggle}
					showTzLocal={showTzLocal}
					onYearSelect={handleYearSelect}
				/>
			)}
			{needsValue && isBetween && (
				<span className="extra-filter-builder__copy">
					<button
						type="button"
						title={t("Copy to max")}
						disabled={!value}
						onClick={() => setValue2(value)}
					>
						<Icon path={mdiArrowRight} size={12} />
					</button>
					<button
						type="button"
						title={t("Copy to min")}
						disabled={!value2}
						onClick={() => setValue(value2)}
					>
						<Icon path={mdiArrowLeft} size={12} />
					</button>
				</span>
			)}
			{needsValue && isBetween && (
				<FilterValueInput
					fieldEntry={fieldEntry}
					op={op}
					value={value2}
					onChange={setValue2}
					placeholder={t("Max")}
					anyYear={anyYear}
					anyTime={anyTime}
					tzLocal={tzLocal}
				/>
			)}
			<Button type="submit">{submitLabel}</Button>
			{onClose && <Button onClick={onClose}>{t("Cancel")}</Button>}
		</form>
	);
}

export function FilterBuilder({ mapId }: { mapId: string }) {
	return (
		<FilterForm
			persistKey={mapId}
			submitLabel={t("Add filter")}
			onSubmit={(selector) => {
				void Edit.selections(addSelection(selector));
				if (selector.type !== "Filter") return;
				const type = getFieldDef(selector.field)?.type;
				if (type)
					void countMissingTimezone(
						{ type: "Everything" },
						selector.field,
						type,
						filterIsLocalTime(selector.test),
					).then((n) => {
						if (n > 0) toast(missingTimezoneMessage(n), 6000);
					});
			}}
		/>
	);
}

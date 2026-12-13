/* eslint-disable react-refresh/only-export-components */
import type { ComponentProps } from "react";
import type { Checked } from "@/bindings.gen";
import { NSelect } from "@/components/primitives/NSelect";
import { exprReady, ExprInput, useExprProblem } from "@/components/primitives/ExprInput";
import type { FieldEntry } from "@/components/editor/map/FilterBuilder";
import { fieldExpr } from "@/store/expr";
import { t } from "@/lib/i18n";

/** What a form reads off each location: one field, or an expression typed in its place. */
export type Subject = { field: string } | { expr: string };

/** The expression `subject` reads. */
export const subjectExpr = (subject: Subject): string =>
	"field" in subject ? fieldExpr(subject.field) : subject.expr;

/** What is wrong with a typed subject; a picked field has nothing wrong with it. */
export const useSubjectProblem = (subject: Subject): Checked | null | undefined =>
	useExprProblem("expr" in subject ? subject.expr : "");

/** Whether `subject` names something a form can submit. */
export const subjectReady = (subject: Subject, problem: Checked | null | undefined): boolean =>
	"field" in subject ? subject.field !== "" : exprReady(problem);

const EXPRESSION = "__expression__";

/** A field dropdown whose last entry swaps it for an expression input. */
export function SubjectPicker({
	fields,
	subject,
	onChange,
	problem,
	...select
}: {
	fields: FieldEntry[];
	subject: Subject;
	onChange: (subject: Subject) => void;
	problem: Checked | null | undefined;
} & Omit<ComponentProps<typeof NSelect>, "value" | "onChange">) {
	return (
		<>
			<NSelect
				{...select}
				value={"field" in subject ? subject.field : EXPRESSION}
				onChange={(e) =>
					onChange(e.target.value === EXPRESSION ? { expr: "" } : { field: e.target.value })
				}
			>
				{"field" in subject && subject.field === "" && (
					<option value="">
						{fields.length === 0 ? t("No metadata yet") : t("Select a field...")}
					</option>
				)}
				{fields.map((f) => (
					<option key={f.key} value={f.key}>
						{f.label}
					</option>
				))}
				<option value={EXPRESSION}>{t("Expression...")}</option>
			</NSelect>
			{"expr" in subject && (
				<ExprInput
					value={subject.expr}
					onChange={(expr) => onChange({ expr })}
					problem={problem}
					autoFocus
				/>
			)}
		</>
	);
}

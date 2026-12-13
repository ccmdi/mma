/* eslint-disable react-refresh/only-export-components */
import { useEffect, useState, type ComponentProps } from "react";
import clsx from "clsx";
import type { Checked } from "@/bindings.gen";
import type { Grammar } from "@/bindings.consts";
import { cmd } from "@/lib/commands";
import { exprErrorText } from "@/lib/util/format";
import { t } from "@/lib/i18n";
import { TextInput } from "@/components/primitives/TextInput";
import { Tooltip } from "@/components/primitives/Tooltip";

const LINGER_MS = 3000;

/** What a check of `src` found. Null while it is blank; undefined until the check of the
 *  text as it now stands has answered. */
export function useExprProblem(src: string, grammar: Grammar = "expr"): Checked | null | undefined {
	const [checked, setChecked] = useState<{ src: string; found: Checked } | null>(null);
	useEffect(() => {
		if (src.trim() === "") return;
		let live = true;
		void cmd.exprError(src, grammar).then((found) => {
			if (live) setChecked({ src, found });
		});
		return () => {
			live = false;
		};
	}, [src, grammar]);
	if (src.trim() === "") return null;
	return checked?.src === src ? checked.found : undefined;
}

/** Whether the expression can be used: checked, and free of errors. An unknown field only warns. */
export const exprReady = (problem: Checked | null | undefined): boolean =>
	problem != null && problem.error == null;

/** What a check found wrong, in the tone the input takes and the words its tooltip says. */
function issue(problem: Checked | null) {
	if (problem?.error)
		return {
			tone: "error",
			text: t("Invalid expression: {error}", { error: exprErrorText(problem.error) }),
		} as const;
	if (problem?.unknownField != null)
		return {
			tone: "warning",
			text: t('No field is named "{name}"', { name: problem.unknownField }),
		} as const;
	return null;
}

/** A one-line expression input, coloured while something is wrong with it. Hovering it, or
 *  leaving it wrong for a few seconds, says what in a tooltip. */
export function ExprInput({
	value,
	onChange,
	problem,
	...input
}: {
	value: string;
	onChange: (value: string) => void;
	problem: Checked | null | undefined;
} & Omit<ComponentProps<typeof TextInput>, "value" | "onChange" | "type">) {
	const [settled, setSettled] = useState(problem ?? null);
	if (problem !== undefined && problem !== settled) setSettled(problem);
	const found = issue(settled);
	const wrong = found != null;
	const [hovered, setHovered] = useState(false);
	const [lingered, setLingered] = useState(false);
	useEffect(() => {
		if (!wrong) return;
		const timer = setTimeout(() => setLingered(true), LINGER_MS);
		return () => {
			clearTimeout(timer);
			setLingered(false);
		};
	}, [wrong]);

	return (
		<span className="expr-input">
			<Tooltip
				content={found?.text ?? ""}
				side="bottom"
				align="start"
				open={wrong && (hovered || lingered)}
			>
				<TextInput
					{...input}
					type="text"
					className={clsx("mono", found && `is-${found.tone}`)}
					aria-invalid={found?.tone === "error" || undefined}
					spellCheck={false}
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onPointerEnter={() => setHovered(true)}
					onPointerLeave={() => setHovered(false)}
				/>
			</Tooltip>
		</span>
	);
}

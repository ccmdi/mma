/** An expression reading the field `key`, whatever characters it holds. @api @unstable */
export const fieldExpr = (key: string): string => "`" + key.replace(/[\\`]/g, "\\$&") + "`";

/** An expression for one literal value. @api @unstable */
export const litExpr = (value: string | number | boolean | null): string =>
	typeof value === "string" ? '"' + value.replace(/[\\"]/g, "\\$&") + '"' : String(value);

/** An expression reading the field `key`, whatever characters it holds. @api @unstable */
export const fieldExpr = (key: string): string => "`" + key.replace(/[\\`]/g, "\\$&") + "`";

/** The field an expression reads when reading one field is all it does, else null. */
export function fieldOfExpr(expr: string): string | null {
	if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(expr)) return expr;
	const quoted = /^`((?:[^`\\]|\\.)*)`$/.exec(expr);
	return quoted ? quoted[1].replace(/\\(.)/g, "$1") : null;
}

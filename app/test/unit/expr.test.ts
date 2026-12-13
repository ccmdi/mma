import { describe, expect, it } from "vitest";
import { fieldExpr, litExpr } from "@/store/expr";
import { mirrorCases } from "./fixtures/mirrorCases";

describe("expression quoting", () => {
	it("quotes a field key the way Rust reads it back", () => {
		for (const [key, text] of mirrorCases.exprQuoting.fields) expect(fieldExpr(key)).toBe(text);
	});

	it("quotes a literal the way Rust reads it back", () => {
		for (const [value, text] of mirrorCases.exprQuoting.literals) expect(litExpr(value)).toBe(text);
	});
});

import { describe, expect, it } from "vitest";
import { fieldExpr, fieldOfExpr } from "@/store/expr";
import { mirrorCases } from "./fixtures/mirrorCases";

describe("expression quoting", () => {
	it("quotes a field key the way Rust reads it back", () => {
		for (const [key, text] of mirrorCases.exprQuoting.fields) expect(fieldExpr(key)).toBe(text);
	});

	it("reads back the field a field expression names, and nothing from any other", () => {
		for (const [key, text] of mirrorCases.exprQuoting.fields) expect(fieldOfExpr(text)).toBe(key);
		expect(fieldOfExpr("altitude")).toBe("altitude");
		expect(fieldOfExpr("tagCount + altitude")).toBeNull();
		expect(fieldOfExpr("`a` + `b`")).toBeNull();
	});
});

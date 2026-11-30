/* eslint-disable @typescript-eslint/no-explicit-any */
type Digits = {
	"0": [];
	"1": [0];
	"2": [0, 0];
	"3": [0, 0, 0];
	"4": [0, 0, 0, 0];
	"5": [0, 0, 0, 0, 0];
	"6": [0, 0, 0, 0, 0, 0];
	"7": [0, 0, 0, 0, 0, 0, 0];
	"8": [0, 0, 0, 0, 0, 0, 0, 0];
	"9": [0, 0, 0, 0, 0, 0, 0, 0, 0];
};
type D = keyof Digits;

type CmpDigit<A extends D, B extends D> = Digits[A] extends [...Digits[B], ...infer R]
	? R extends []
		? "eq"
		: "gt"
	: "lt";
type BuildLen<S extends string, Acc extends any[] = []> = S extends `${string}${infer R}`
	? BuildLen<R, [...Acc, any]>
	: Acc;
type Len<S extends string> = BuildLen<S>["length"];
type CmpSameLen<A extends string, B extends string> = A extends `${infer Ad extends D}${infer Ar}`
	? B extends `${infer Bd extends D}${infer Br}`
		? CmpDigit<Ad, Bd> extends "eq"
			? CmpSameLen<Ar, Br>
			: CmpDigit<Ad, Bd>
		: "gt"
	: "eq";

// Compare two non-negative INTEGER strings.
type CmpInt<As extends string, Bs extends string> =
	Len<As> extends Len<Bs>
		? CmpSameLen<As, Bs>
		: [...BuildLen<As>] extends [...BuildLen<Bs>, any, ...any[]]
			? "gt"
			: "lt";

// Split "12.34" -> ["12","34"];  "12" -> ["12",""].
type SplitDec<S extends string> = S extends `${infer I}.${infer F}` ? [I, F] : [S, ""];
// Right-pad a fraction with zeros so two fractions can be compared left-aligned.
type PadRight<S extends string, ToLen extends any[]> =
	BuildLen<S> extends [...ToLen, ...any[]] ? S : PadRight<`${S}0`, ToLen>;
type CmpFrac<Fa extends string, Fb extends string> =
	PadRight<Fa, BuildLen<Fb>> extends infer PA extends string
		? PadRight<Fb, BuildLen<Fa>> extends infer PB extends string
			? CmpSameLen<PA, PB>
			: never
		: never;

// Magnitude compare of two non-negative DECIMAL strings: integer part first, then fraction.
type CmpMag<As extends string, Bs extends string> =
	SplitDec<As> extends [infer Ia extends string, infer Fa extends string]
		? SplitDec<Bs> extends [infer Ib extends string, infer Fb extends string]
			? CmpInt<Ia, Ib> extends "eq"
				? CmpFrac<Fa, Fb>
				: CmpInt<Ia, Ib>
			: never
		: never;

type Abs<A extends number> = `${A}` extends `-${infer R}` ? R : `${A}`;
type IsNeg<A extends number> = `${A}` extends `-${string}` ? true : false;

type LessThan<A extends number, B extends number> =
	IsNeg<A> extends true
		? IsNeg<B> extends true
			? CmpMag<Abs<A>, Abs<B>> extends "gt"
				? true
				: false // both negative: a<b ⇔ |a|>|b|
			: true // a negative, b non-negative
		: IsNeg<B> extends true
			? false // a non-negative, b negative
			: CmpMag<Abs<A>, Abs<B>> extends "lt"
				? true
				: false; // both non-negative

export type Range = { min: number; max: number };

export const range = <const T extends readonly [number, number]>(
	t: LessThan<T[0], T[1]> extends true ? T : ["ERROR: first must be < second", never],
): { min: T[0]; max: T[1] } => {
	const tup = t as T;
	return { min: tup[0], max: tup[1] };
};

export function clamp(val: number, r: Range): number;
export function clamp(val: number, min: number, max: number): number;
export function clamp(val: number, a: Range | number, b?: number): number {
	const min = typeof a === "number" ? a : a.min;
	const max = typeof a === "number" ? b! : a.max;
	return Math.min(max, Math.max(min, val));
}

/** A partial replacement or a transformation of the current value. */
export type Update<T> = Partial<T> | ((current: Readonly<T>) => Partial<T>);

/** Partial replacements and transformations applied to values. @api @unstable */
export const Update = Object.freeze({
	/** Merge an object update or replace a scalar with its updated value. */
	apply<T>(current: T, update: Update<T>): T {
		const patch =
			typeof update === "function"
				? (update as (value: Readonly<T>) => Partial<T>)(current)
				: update;
		if (patch === current) return current;
		return (
			current !== null && typeof current === "object" ? { ...current, ...patch } : patch
		) as T;
	},
});

/** Step `step` places through a non-empty list from `current`, wrapping at both ends.
 *  A `current` that isn't in the list behaves as if it sat just before the first item. */
export function cycle<T>(items: readonly T[], current: T | null, step = 1): T {
	const n = items.length;
	return items[(((items.indexOf(current as T) + step) % n) + n) % n];
}

/** A switch: `off` when `isOn` already holds, else `on`. */
export const toggle =
	<S>(isOn: (state: S) => boolean, on: (state: S) => S, off: (state: S) => S) =>
	(state: S): S =>
		isOn(state) ? off(state) : on(state);

export type RequireNonNull<T> = { [P in keyof T]-?: NonNullable<T[P]> };
export type Nullable<T> = { [K in keyof T]: T[K] | null };
export type Rename<T, Map extends Record<string, string>> = {
	[K in keyof T as K extends keyof Map ? Map[K] : K]: T[K];
};

/** The member(s) of union `U` whose discriminant `D` (default `"type"`) is `V`. */
export type Variant<U, V extends U[D], D extends keyof U = "type" & keyof U> = Extract<
	U,
	Record<D, V>
>;

/** Narrowing guard: is `value` one of the given variant tag(s)? */
export function isVariant<U, const V extends U[D], D extends keyof U = "type" & keyof U>(
	value: U,
	tag: V | readonly V[],
	discriminant: D = "type" as D,
): value is Extract<U, Record<D, V>> {
	const tags = (Array.isArray(tag) ? tag : [tag]) as readonly PropertyKey[];
	return tags.includes(value[discriminant] as PropertyKey);
}

/**
 * Build a readonly tuple the compiler verifies contains *every* member of union
 * `T` (in any order). Omitting one is a type error naming the missing member.
 */
export const unionTuple =
	<T extends PropertyKey>() =>
	<const U extends readonly T[]>(
		tuple: U & ([T] extends [U[number]] ? unknown : { readonly __missing: Exclude<T, U[number]> }),
	): U =>
		tuple;

/** A value that was produced. */
export class Ok<T> {
	readonly status = "ok";
	readonly value: T;
	constructor(value: T) {
		this.value = value;
	}
	/** The value, or null when there is none. */
	ok(): T {
		return this.value;
	}
	/** The same state with its value transformed by `f`. */
	map<U>(f: (value: T) => U): Ok<U> {
		return new Ok(f(this.value));
	}
}

/** The error that kept a value from being produced. */
export class Err<E = Error> {
	readonly status = "error";
	readonly error: E;
	constructor(error: E) {
		this.error = error;
	}
	ok(): null {
		return null;
	}
	map(_f: (value: never) => unknown): this {
		return this;
	}
}

/** A value still being produced. */
export class Loading {
	readonly status = "loading";
	ok(): null {
		return null;
	}
	map(_f: (value: never) => unknown): this {
		return this;
	}
}

/** Work stopped before it produced anything, by a newer run or on request. */
export class Cancelled {
	readonly status = "cancelled";
	ok(): null {
		return null;
	}
	map(_f: (value: never) => unknown): this {
		return this;
	}
}

/** Work that has not started. */
export class Idle {
	readonly status = "idle";
	ok(): null {
		return null;
	}
	map(_f: (value: never) => unknown): this {
		return this;
	}
}

/** Work under way, with the last progress it reported. */
export class Running<P> extends Loading {
	readonly progress: P | null;
	constructor(progress: P | null = null) {
		super();
		this.progress = progress;
	}
}

/** A value, or the error that kept it from being produced. */
export type Result<T, E = Error> = Ok<T> | Err<E>;

/** How a run ended: its result, or cancelled. */
export type Settled<T, E = Error> = Result<T, E> | Cancelled;

/** Work someone starts: not yet, under way, or how it ended. */
export type JobState<T, P = never, E = Error> = Idle | Running<P> | Settled<T, E>;

/** A value still being produced, or its result. */
export type AsyncState<T, E = Error> = Loading | Result<T, E>;

/** The value union of a `const` object. */
export type EnumOf<T> = T[keyof T];

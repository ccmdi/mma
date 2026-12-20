import type { RGB } from "@/bindings.gen";
import { rgbCss } from "@/lib/util/color";
import { msg } from "@/lib/i18n";

/** A color pinned to a point on a gradient: 0 is its start and 1 its end. @api @unstable */
export interface GradientStop {
	color: RGB;
	pos: number;
}

/** A named color gradient, its stops in order of position. @api @unstable */
export interface Gradient {
	id: string;
	name: string;
	stops: GradientStop[];
}

export const MIN_STOPS = 2;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Stops for `colors` spaced evenly from start to end. @api @unstable */
export function evenStops(colors: RGB[]): GradientStop[] {
	if (colors.length === 1) return [{ color: colors[0], pos: 0 }];
	return colors.map((color, i) => ({ color, pos: i / (colors.length - 1) }));
}

const preset = (id: string, name: string, colors: RGB[]): Gradient => ({
	id,
	name,
	stops: evenStops(colors),
});

/** The built-in gradients. @api @unstable */
export const GRADIENTS: Gradient[] = [
	preset("blue-red", msg("Blue-Red"), [
		[66, 133, 244],
		[234, 67, 53],
	]),
	preset("green-yellow-red", msg("Green-Yellow-Red"), [
		[52, 168, 83],
		[251, 188, 4],
		[234, 67, 53],
	]),
	preset("purple-orange", msg("Purple-Orange"), [
		[136, 84, 208],
		[255, 152, 0],
	]),
	preset("cool-warm", msg("Cool-Warm"), [
		[33, 150, 243],
		[200, 200, 200],
		[244, 67, 54],
	]),
	preset("viridis", "Viridis", [
		[68, 1, 84],
		[59, 82, 139],
		[33, 145, 140],
		[94, 201, 98],
		[253, 231, 37],
	]),
	preset("turbo", "Turbo", [
		[48, 18, 59],
		[64, 64, 162],
		[70, 107, 227],
		[66, 148, 255],
		[40, 188, 235],
		[24, 221, 194],
		[50, 242, 152],
		[109, 254, 98],
		[164, 252, 60],
		[203, 237, 52],
		[236, 209, 58],
		[253, 174, 53],
		[251, 129, 34],
		[236, 83, 15],
		[210, 49, 5],
		[172, 23, 1],
		[122, 4, 3],
	]),
	preset("classic", "Classic", [
		[255, 255, 178],
		[254, 217, 118],
		[254, 178, 76],
		[253, 141, 60],
		[240, 59, 32],
		[189, 0, 38],
	]),
	preset("inferno", "Inferno", [
		[0, 0, 4],
		[87, 16, 110],
		[188, 55, 84],
		[249, 142, 9],
		[252, 255, 164],
	]),
	preset("plasma", "Plasma", [
		[13, 8, 135],
		[126, 3, 168],
		[204, 71, 120],
		[248, 149, 64],
		[240, 249, 33],
	]),
	preset("magma", "Magma", [
		[0, 0, 4],
		[81, 18, 124],
		[183, 55, 121],
		[252, 137, 97],
		[252, 253, 191],
	]),
	preset("cividis", "Cividis", [
		[0, 32, 76],
		[87, 92, 109],
		[170, 156, 116],
		[255, 234, 70],
	]),
	preset("heat", "Heat", [
		[0, 0, 255],
		[0, 255, 255],
		[0, 255, 0],
		[255, 255, 0],
		[255, 0, 0],
	]),
	preset("blues", "Blues", [
		[222, 235, 247],
		[158, 202, 225],
		[49, 130, 189],
	]),
	preset("reds", "Reds", [
		[254, 224, 210],
		[252, 146, 114],
		[222, 45, 38],
	]),
	preset("greens", "Greens", [
		[229, 245, 224],
		[161, 217, 155],
		[49, 163, 84],
	]),
	preset("purples", "Purples", [
		[239, 237, 245],
		[188, 189, 220],
		[117, 107, 177],
	]),
];

/** The color `stops` give at `t`, from 0 at the start to 1 at the end. @api @unstable */
export function colorAt(stops: GradientStop[], t: number): RGB {
	if (stops.length === 0) return [0, 0, 0];
	const last = stops[stops.length - 1];
	if (t <= stops[0].pos) return stops[0].color;
	if (t >= last.pos) return last.color;
	for (let i = 0; i < stops.length - 1; i++) {
		const [a, b] = [stops[i], stops[i + 1]];
		if (t > b.pos) continue;
		const span = b.pos - a.pos;
		const f = span <= 0 ? 0 : (t - a.pos) / span;
		return [0, 1, 2].map((c) => Math.round(a.color[c] + (b.color[c] - a.color[c]) * f)) as RGB;
	}
	return last.color;
}

/** `n` colors evenly spaced along `stops`, from start to end. @api @unstable */
export function gradientSpread(stops: GradientStop[], n: number): RGB[] {
	return Array.from({ length: n }, (_, i) => colorAt(stops, n === 1 ? 0.5 : i / (n - 1)));
}

export function gradientCss(stops: GradientStop[]): string {
	if (stops.length === 0) return "transparent";
	if (stops.length === 1) return rgbCss(stops[0].color);
	const parts = stops.map((s) => `${rgbCss(s.color)} ${+(s.pos * 100).toFixed(2)}%`);
	return `linear-gradient(to right, ${parts.join(", ")})`;
}

/** `stops` run the other way. @api @unstable */
export function reverseStops(stops: GradientStop[]): GradientStop[] {
	return stops.map((s) => ({ ...s, pos: 1 - s.pos })).reverse();
}

/** `stops` with the one at `index` moved to `pos`, and where it sits after the move. */
export function moveStop(
	stops: GradientStop[],
	index: number,
	pos: number,
): { stops: GradientStop[]; index: number } {
	const target = stops[index];
	if (!target) return { stops, index };
	const moved: GradientStop = { color: [...target.color] as RGB, pos: clamp01(pos) };
	const next = stops.map((s, i) => (i === index ? moved : s)).sort((a, b) => a.pos - b.pos);
	return { stops: next, index: next.indexOf(moved) };
}

/** `stops` with one added at `pos` in the color the gradient already has there. */
export function addStopAt(
	stops: GradientStop[],
	pos: number,
): { stops: GradientStop[]; index: number } {
	const added: GradientStop = { color: colorAt(stops, clamp01(pos)), pos: clamp01(pos) };
	const next = [...stops, added].sort((a, b) => a.pos - b.pos);
	return { stops: next, index: next.indexOf(added) };
}

export function removeStop(stops: GradientStop[], index: number): GradientStop[] {
	return stops.length <= MIN_STOPS ? stops : stops.filter((_, i) => i !== index);
}

export function setStopColor(stops: GradientStop[], index: number, color: RGB): GradientStop[] {
	return stops.map((s, i) => (i === index ? { ...s, color } : s));
}

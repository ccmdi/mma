import { useRef, useState } from "react";
import clsx from "clsx";
import { Button } from "@/components/primitives/Button";
import { ColorPicker } from "@/components/primitives/ColorPicker";
import { TextInput } from "@/components/primitives/TextInput";
import { Gradients } from "@/store/gradients";
import {
	GRADIENTS,
	MIN_STOPS,
	addStopAt,
	gradientCss,
	moveStop,
	removeStop,
	reverseStops,
	setStopColor,
	type Gradient,
	type GradientStop,
} from "@/lib/util/gradient";
import { rgbCss } from "@/lib/util/color";
import { t } from "@/lib/i18n";

const NONE: readonly Gradient[] = [];

/** Pick a gradient: the built-in ones, the ones made on this device, and any `extra` ones a
 *  caller brings. A gradient made here can be edited and deleted; the rest are copied first. */
export function GradientPicker({
	value,
	onChange,
	extra = NONE,
	reversed,
}: {
	/** The picked gradient's id. */
	value: string;
	onChange: (id: string) => void;
	/** Gradients listed that cannot be edited here, such as ones a map carries. */
	extra?: readonly Gradient[];
	/** Show every gradient run the other way. */
	reversed?: boolean;
}) {
	const [editingId, setEditingId] = useState<string | null>(null);
	const custom = Gradients.useCustom();
	const carried = extra.filter((g) => !Gradients.find(g.id));
	const all = [...GRADIENTS, ...carried, ...custom];
	const current = all.find((g) => g.id === value) ?? GRADIENTS[0];
	const own = custom.some((g) => g.id === current.id);
	const editing = custom.find((g) => g.id === editingId) ?? null;

	return (
		<div className="gradient-picker">
			<div className="gradient-picker__grid" role="radiogroup">
				{all.map((g) => (
					<button
						key={g.id}
						type="button"
						role="radio"
						aria-checked={g.id === current.id}
						aria-label={t(g.name)}
						title={t(g.name)}
						className={clsx("gradient-picker__preset", g.id === current.id && "is-active")}
						onClick={() => onChange(g.id)}
					>
						<div
							className="gradient-picker__bar"
							style={{ background: gradientCss(reversed ? reverseStops(g.stops) : g.stops) }}
						/>
					</button>
				))}
				<button
					type="button"
					className="gradient-picker__new"
					title={t("Create an editable copy of the selected gradient")}
					onClick={() => {
						const copy = Gradients.add(current);
						onChange(copy.id);
						setEditingId(copy.id);
					}}
				>
					+ {t("New")}
				</button>
			</div>
			{own && (
				<div className="gradient-picker__actions">
					<Button
						variant="ghost"
						small
						onClick={() => setEditingId(editing?.id === current.id ? null : current.id)}
					>
						{editing?.id === current.id ? t("Done") : t("Edit gradient")}
					</Button>
					<Button
						variant="ghost"
						small
						onClick={() => {
							Gradients.remove(current.id);
							onChange(GRADIENTS[0].id);
						}}
					>
						{t("Delete")}
					</Button>
				</div>
			)}
			{editing && <GradientEditor gradient={editing} />}
		</div>
	);
}

function GradientEditor({ gradient: g }: { gradient: Gradient }) {
	const [selectedRaw, setSelected] = useState(0);
	const track = useRef<HTMLDivElement>(null);
	const selected = Math.min(selectedRaw, g.stops.length - 1);
	const stop = g.stops[selected];

	const setStops = (stops: GradientStop[]) => Gradients.update(g.id, { stops });
	const place = (next: { stops: GradientStop[]; index: number }) => {
		setSelected(next.index);
		setStops(next.stops);
	};
	const posAt = (clientX: number) => {
		const rect = track.current?.getBoundingClientRect();
		return rect?.width ? (clientX - rect.left) / rect.width : 0;
	};

	const startDrag = (index: number) => (e: React.PointerEvent<HTMLButtonElement>) => {
		if (e.button !== 0) return;
		e.preventDefault();
		setSelected(index);
		const handle = e.currentTarget;
		// Every move starts from the stops as they were at drag start, so re-sorting mid-drag
		// cannot make the dragged stop drift.
		const from = g.stops;
		const onMove = (ev: PointerEvent) => place(moveStop(from, index, posAt(ev.clientX)));
		const onUp = () => {
			handle.removeEventListener("pointermove", onMove);
			handle.removeEventListener("pointerup", onUp);
			handle.removeEventListener("pointercancel", onUp);
		};
		handle.setPointerCapture(e.pointerId);
		handle.addEventListener("pointermove", onMove);
		handle.addEventListener("pointerup", onUp);
		handle.addEventListener("pointercancel", onUp);
	};

	const nudge = (index: number) => (e: React.KeyboardEvent) => {
		if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			e.preventDefault();
			const step = (e.shiftKey ? 0.05 : 0.01) * (e.key === "ArrowLeft" ? -1 : 1);
			place(moveStop(g.stops, index, g.stops[index].pos + step));
		} else if (e.key === "Delete" || e.key === "Backspace") {
			e.preventDefault();
			setStops(removeStop(g.stops, index));
		}
	};

	return (
		<div className="gradient-picker__editor">
			<TextInput
				value={g.name}
				onChange={(e) => Gradients.update(g.id, { name: e.target.value })}
				aria-label={t("Gradient name")}
			/>
			<div className="gradient-picker__track" ref={track}>
				<div
					className="gradient-picker__track-bar"
					style={{ background: gradientCss(g.stops) }}
					title={t("Click to add a stop")}
					onClick={(e) => place(addStopAt(g.stops, posAt(e.clientX)))}
				/>
				{g.stops.map((s, i) => (
					<button
						key={i}
						type="button"
						className={clsx("gradient-picker__handle", i === selected && "is-selected")}
						style={{ left: `${s.pos * 100}%`, background: rgbCss(s.color) }}
						onPointerDown={startDrag(i)}
						onKeyDown={nudge(i)}
						onContextMenu={(e) => {
							e.preventDefault();
							setStops(removeStop(g.stops, i));
						}}
						title={t("Drag to move, right-click to remove")}
						aria-label={`${Math.round(s.pos * 100)}%`}
					/>
				))}
			</div>
			{stop && (
				<div className="gradient-picker__stop">
					<ColorPicker
						color={stop.color}
						onChange={(color) => setStops(setStopColor(g.stops, selected, color))}
					/>
					<TextInput
						className="gradient-picker__stop-pos"
						type="number"
						min={0}
						max={100}
						value={Math.round(stop.pos * 100)}
						onChange={(e) => place(moveStop(g.stops, selected, Number(e.target.value) / 100))}
						aria-label={t("Stop position")}
					/>
					<span>%</span>
					<span className="gradient-picker__spacer" />
					<Button
						variant="ghost"
						small
						disabled={g.stops.length <= MIN_STOPS}
						onClick={() => setStops(removeStop(g.stops, selected))}
					>
						{t("Remove")}
					</Button>
					<Button variant="ghost" small onClick={() => setStops(reverseStops(g.stops))}>
						{t("Reverse")}
					</Button>
				</div>
			)}
		</div>
	);
}

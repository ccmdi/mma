import { describe, it, expect, vi, afterEach } from "vitest";

// review.ts pulls in the store graph for its side-effectful API; stub it so the
// module loads in isolation.
const store = vi.hoisted(() => ({
	liveIds: [] as number[],
	mapState: { mapId: null, map: null, open: null } as Record<string, unknown>,
	active: [] as { key: string; selector: { type: string } }[],
	selected: new Set<number>(),
	asks: [] as unknown[],
}));
vi.mock("@/lib/render/scene", () => ({ Scene: { selected: () => store.selected } }));
vi.mock("@/store/store", () => ({
	Store: {
		get: () => store.mapState,
	},
}));
vi.mock("@/store/mutation", () => ({
	Mutation: {
		run: vi.fn(),
	},
}));
vi.mock("@/store/query", () => ({
	Query: {
		read: async ({ locations }: { locations: number[] }, ask: unknown) => {
			store.asks.push(ask);
			return locations.filter((id) => store.liveIds.includes(id));
		},
	},
}));
vi.mock("@/store/location", () => ({
	Location: {
		remove: vi.fn(),
	},
}));
vi.mock("@/store/editor", () => ({
	Editor: {
		open: vi.fn(),
		close: vi.fn(),
	},
}));
vi.mock("@/store/selectionList", () => ({
	SelectionList: {
		active: () => store.active,
		listed: () => [],
	},
}));
vi.mock("@/store/edit", () => ({
	Edit: {
		selections: vi.fn(),
	},
}));

vi.mock("@/lib/commands", () => ({
	cmd: {
		storeReviewEdit: vi.fn(async () => []),
		storeReviewList: vi.fn(async () => []),
	},
}));
vi.mock("@/lib/events", () => ({ subscribe: () => () => {}, emit: vi.fn() }));
vi.mock("@/store/selections", () => ({
	selectionDisplayName: () => "x",
	addSelection: vi.fn(),
	selection: (selector: unknown) => ({ selector }),
}));
vi.mock("@/lib/util/log", async () => (await import("./fixtures/mocks")).logMock());
import { Review } from "@/lib/review/review";
import { cmd } from "@/lib/commands";
import { Edit } from "@/store/edit";
import { Editor } from "@/store/editor";
import type { ReviewSession } from "@/bindings.gen";

function mk(order: number[], cursorId: number, reviewed: number[] = []): ReviewSession {
	return {
		id: "s",
		mapId: "m",
		name: "n",
		sourceKey: "k",
		sourceProps: null,
		order,
		reviewed,
		cursorId,
		status: "active",
		createdAt: "",
		updatedAt: "",
	};
}

describe("Review.prune (the desync invariant)", () => {
	it("deleting any non-cursor location never moves the cursor", () => {
		const s = mk([1, 2, 3, 4, 5], 3, [1, 2]);
		const { session, cursorMoved } = Review.prune(s, new Set([2, 4]));
		expect(cursorMoved).toBe(false);
		expect(session?.cursorId).toBe(3);
		expect(session?.order).toEqual([1, 3, 5]);
		expect(session?.reviewed).toEqual([1]);
	});

	it("returns the same reference when nothing overlaps the worklist", () => {
		const s = mk([1, 2, 3], 2);
		const r = Review.prune(s, new Set([99]));
		expect(r.session).toBe(s);
		expect(r.cursorMoved).toBe(false);
	});

	it("advances cursor to the next survivor when the cursor itself is deleted", () => {
		const s = mk([1, 2, 3, 4, 5], 3);
		const { session, cursorMoved } = Review.prune(s, new Set([3]));
		expect(cursorMoved).toBe(true);
		expect(session?.cursorId).toBe(4);
		expect(session?.order).toEqual([1, 2, 4, 5]);
	});

	it("clamps to the last item when the deleted cursor was last", () => {
		const s = mk([1, 2, 3], 3);
		const { session } = Review.prune(s, new Set([3]));
		expect(session?.cursorId).toBe(2);
	});

	it("returns null when the worklist empties", () => {
		const s = mk([1], 1, [1]);
		const { session } = Review.prune(s, new Set([1]));
		expect(session).toBeNull();
	});
});

describe("resuming a session", () => {
	it("places the cursor where a live delete would when its location died while closed", async () => {
		const s = mk([1, 2, 3, 4, 5], 3, [1, 2]);
		store.liveIds = [1, 2, 4, 5];
		await Review.resume(s);
		expect(Review.session()).toEqual(Review.prune(s, new Set([3])).session);
		Review.cancel();
	});

	it("asks for the worklist in the map's review order, or as it resolves without one", async () => {
		const mapState = store.mapState;
		store.liveIds = [1, 2];
		for (const [reviewOrder, ask] of [
			["-year", { kind: "ids", rank: "-year" }],
			[" ", { kind: "ids", rank: null }],
			[null, { kind: "ids", rank: null }],
		] as const) {
			store.mapState = { mapId: "m", map: { settings: { reviewOrder } } };
			store.asks = [];
			await Review.begin([1, 2]);
			expect(store.asks).toEqual([ask]);
			Review.cancel();
		}
		store.mapState = mapState;
	});

	it("re-reviewing a selection offers its new matches and appends them to the end", async () => {
		const mapState = store.mapState;
		store.mapState = { mapId: "m", map: { settings: {} } };
		store.liveIds = [1, 2, 3, 4, 5];
		vi.mocked(cmd.storeReviewList).mockResolvedValueOnce([mk([1, 2, 3], 2, [1])]);

		await Review.begin([1, 2, 3, 4, 5], { key: "tag:1", selector: { type: "Filter" } } as never);
		await Review.appendNewMatches();

		expect(Review.session()?.order).toEqual([1, 2, 3, 4, 5]);
		expect(Review.session()?.cursorId).toBe(2);
		await Review.appendNewMatches();
		expect(Review.session()?.order).toEqual([1, 2, 3, 4, 5]);
		Review.cancel();
		store.mapState = mapState;
	});

	it("resuming from the session list offers nothing new", async () => {
		const mapState = store.mapState;
		store.mapState = { mapId: "m", map: { settings: {} } };
		store.liveIds = [1, 2, 3, 4, 5];
		await Review.resume(mk([1, 2, 3], 1));
		await Review.appendNewMatches();
		expect(Review.session()?.order).toEqual([1, 2, 3]);
		Review.cancel();
		store.mapState = mapState;
	});
});

describe("deleting the current location", () => {
	it("moves to the location that takes its place", async () => {
		store.liveIds = [1, 2, 3, 4, 5];
		await Review.resume(mk([1, 2, 3, 4, 5], 3));
		await Review.deleteCurrent();
		expect(Review.session()?.order).toEqual([1, 2, 4, 5]);
		expect(Review.session()?.cursorId).toBe(4);
		Review.cancel();
	});

	it("ends the pass when it was the last location", async () => {
		store.liveIds = [1, 2, 3];
		await Review.resume(mk([1, 2, 3], 3));
		await Review.deleteCurrent();
		expect(Review.session()).toBeNull();
	});
});

describe("Review.reviewedIds (cross-session union)", () => {
	it("unions reviewed ids across sessions and de-duplicates", () => {
		const a = mk([1, 2, 3], 3, [1, 2]);
		const b = mk([2, 4, 5], 5, [2, 4]);
		expect(Review.reviewedIds([a, b]).sort((x, y) => x - y)).toEqual([1, 2, 4]);
	});

	it("ignores the worklist; only reviewed ids count", () => {
		const s = mk([1, 2, 3], 1, []);
		expect(Review.reviewedIds([s])).toEqual([]);
	});

	it("returns empty for no sessions", () => {
		expect(Review.reviewedIds([])).toEqual([]);
	});
});

describe("advance / retreat", () => {
	it("advance marks the current location reviewed and steps to next", () => {
		const { session, done } = Review.advance(mk([1, 2, 3], 1));
		expect(done).toBe(false);
		expect(session.cursorId).toBe(2);
		expect(session.reviewed).toContain(1);
	});

	it("next on the last location marks it reviewed and ends the pass as done", async () => {
		store.liveIds = [1, 2];
		await Review.resume(mk([1, 2], 2, [1]));
		vi.mocked(cmd.storeReviewEdit).mockClear();
		await Review.next();
		expect(Review.session()).toBeNull();
		expect(cmd.storeReviewEdit).toHaveBeenCalledWith([
			{ put: expect.objectContaining({ status: "done", reviewed: [1, 2] }) },
		]);
	});

	it("advance on the last item marks reviewed and reports done", () => {
		const { session, done } = Review.advance(mk([1, 2], 2, [1]));
		expect(done).toBe(true);
		expect(session.status).toBe("done");
		expect(session.reviewed).toContain(2);
	});

	it("advance does not duplicate an already-reviewed id", () => {
		const { session } = Review.advance(mk([1, 2, 3], 1, [1]));
		expect(session.reviewed.filter((x) => x === 1)).toHaveLength(1);
	});

	it("retreat steps back without marking reviewed, and is null at the start", () => {
		const prev = Review.retreat(mk([1, 2, 3], 2));
		expect(prev?.cursorId).toBe(1);
		expect(prev?.reviewed).toEqual([]);
		expect(Review.retreat(mk([1, 2, 3], 1))).toBeNull();
	});
});

describe("helpers", () => {
	it("reviewIndex / isAtStart / isAtEnd / isCurrentReviewed", () => {
		expect(Review.index(mk([1, 2, 3], 2))).toBe(1);
		expect(Review.isAtStart(mk([1, 2, 3], 1))).toBe(true);
		expect(Review.isAtStart(mk([1, 2, 3], 2))).toBe(false);
		expect(Review.isAtEnd(mk([1, 2, 3], 3))).toBe(true);
		expect(Review.isAtEnd(mk([1, 2, 3], 2))).toBe(false);
		expect(Review.isCurrentReviewed(mk([1, 2, 3], 2, [2]))).toBe(true);
		expect(Review.isCurrentReviewed(mk([1, 2, 3], 2, [1]))).toBe(false);
	});

	it("reviewSet splits the worklist into reviewed and still to review", () => {
		const s = mk([1, 2, 3, 4], 3, [1, 2]);
		expect(Review.ids(s, "reviewed")).toEqual([1, 2]);
		expect(Review.ids(s, "unreviewed")).toEqual([3, 4]);
	});
});

describe("worklist positions", () => {
	it("answers the same positions indexOf would", () => {
		const s = mk([7, 3, 9, 4], 9);
		for (const id of [...s.order, 99]) expect(Review.positionOf(s, id)).toBe(s.order.indexOf(id));
	});

	it("re-indexes after a prune instead of answering from the old worklist", () => {
		const s = mk([1, 2, 3, 4, 5], 5, []);
		expect(Review.positionOf(s, 5)).toBe(4);
		const { session } = Review.prune(s, new Set([1, 2]));
		expect(session).not.toBeNull();
		expect(Review.positionOf(session!, 5)).toBe(2);
		expect(Review.positionOf(session!, 1)).toBe(-1);
		expect(Review.index(session!)).toBe(2);
		expect(Review.positionOf(s, 5)).toBe(4); // the pruned-from session is untouched
	});

	it("steps a long worklist by position, not by scanning it", () => {
		const order = Array.from({ length: 50_000 }, (_, i) => i + 1);
		let s = mk(order, order[0]);
		for (let i = 0; i < 5; i += 1) s = Review.advance(s).session;
		expect(s.cursorId).toBe(6);
		expect(Review.index(s)).toBe(5);
		expect(Review.retreat(s)?.cursorId).toBe(5);
	});
});

describe("Review.beginSelected", () => {
	it("belongs to the one active selection, whatever is ghosted beside it", async () => {
		const mapState = store.mapState;
		store.mapState = { mapId: "m", map: { settings: {} } };
		store.selected = new Set([1]);
		store.active = [{ key: "tag:1", selector: { type: "Filter" } }];

		await Review.beginSelected();

		expect(cmd.storeReviewList).toHaveBeenCalledWith("m", "active", "tag:1");
		store.mapState = mapState;
		store.selected = new Set();
		store.active = [];
	});
});

describe("session persistence", () => {
	afterEach(() => {
		Review.cancel();
		vi.useRealTimers();
	});
	const saved = () =>
		vi
			.mocked(cmd.storeReviewEdit)
			.mock.calls.flatMap(([edits]) => edits.flatMap((e) => (e.put ? [e.put.cursorId] : [])));

	it("every session change schedules a save and a projection", async () => {
		store.liveIds = [1, 2, 3];
		await Review.resume(mk([1, 2, 3], 2));
		vi.useFakeTimers();
		vi.mocked(cmd.storeReviewEdit).mockClear();
		vi.mocked(Edit.selections).mockClear();
		await Review.prev();
		await vi.advanceTimersByTimeAsync(400);
		expect(saved()).toEqual([1]);
		expect(Edit.selections).toHaveBeenCalledTimes(1);
		await Review.next();
		await vi.advanceTimersByTimeAsync(400);
		expect(saved()).toEqual([1, 2]);
		expect(Edit.selections).toHaveBeenCalledTimes(2);
	});

	it("closing a session lands its pending save at once", async () => {
		store.liveIds = [1, 2, 3];
		await Review.resume(mk([1, 2, 3], 1));
		vi.useFakeTimers();
		await Review.next();
		vi.mocked(cmd.storeReviewEdit).mockClear();
		Review.cancel();
		expect(saved()).toEqual([2]);
		await vi.advanceTimersByTimeAsync(400);
		expect(saved()).toEqual([2]);
	});

	it("jumping moves the cursor to a position in the review order, clamped to it", async () => {
		store.liveIds = [1, 2, 3, 4, 5];
		await Review.resume(mk([1, 2, 3, 4, 5], 1));
		vi.useFakeTimers();
		vi.mocked(cmd.storeReviewEdit).mockClear();
		vi.mocked(Editor.open).mockClear();
		await Review.jump(3);
		expect(Review.session()?.cursorId).toBe(4);
		expect(Review.session()?.reviewed).toEqual([]);
		expect(Editor.open).toHaveBeenLastCalledWith(4, false);
		await Review.jump(99);
		expect(Review.session()?.cursorId).toBe(5);
		await Review.jump(-2);
		expect(Review.session()?.cursorId).toBe(1);
		await vi.advanceTimersByTimeAsync(400);
		expect(saved()).toEqual([1]);
	});

	it("a deleted session's pending save is dropped", async () => {
		store.liveIds = [1, 2, 3];
		await Review.resume(mk([1, 2, 3], 1));
		vi.useFakeTimers();
		await Review.next();
		vi.mocked(cmd.storeReviewEdit).mockClear();
		await Review.removeSession("s");
		await vi.advanceTimersByTimeAsync(400);
		expect(saved()).toEqual([]);
		expect(Review.session()).toBeNull();
	});
});

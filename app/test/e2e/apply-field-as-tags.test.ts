import { seedLocs, useMap, withApi } from "./helpers";

const LOCATIONS = 50_000;
const REGIONS = 24;

const dialog = () => browser.$(".modal:not(.command-palette)");
const apply = () => dialog().$("button=Apply");
const fieldPicker = () => dialog().$('.//select[option[@value="region"]]');

async function openApplyDialog() {
	await browser.$("button=Commands...").click();
	await browser.$(".command-palette__input").setValue("Apply metadata as tags");
	await browser.keys("Enter");
	await fieldPicker().waitForDisplayed();
}

const tagCounts = () =>
	withApi(async (api) => {
		const counts = api.Tag.counts();
		return Object.fromEntries(
			api.Tag.visible().map((tag) => [tag.name, counts[tag.id] ?? 0] as const),
		);
	});

describe("Apply metadata as tags", () => {
	useMap("E2E Apply Metadata As Tags");

	before(async () => {
		await seedLocs(LOCATIONS, (i) => ({
			lat: (i % 170) - 85,
			lng: (i % 350) - 175,
			extra: i % 100 === 99 ? null : { region: `r${String(i % REGIONS).padStart(2, "0")}` },
		}));
	});

	it("tags every group and the locations with no value, even when Apply is clicked twice", async () => {
		await openApplyDialog();
		await fieldPicker().selectByAttribute("value", "region");
		await dialog().$("label*=Tag locations with no value").click();
		await apply().waitForEnabled();

		await apply().click();
		await apply()
			.click()
			.catch(() => {});
		await browser.waitUntil(async () => !(await dialog().isExisting()), {
			timeoutMsg: "the apply dialog never closed",
		});

		const counts = await tagCounts();
		const missing = LOCATIONS / 100;
		expect(Object.keys(counts).length).toBe(REGIONS + 1);
		expect(counts["No Region data"]).toBe(missing);
		expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(LOCATIONS);
	});

	it("undoes the whole assignment in one step", async () => {
		await withApi(async (api) => {
			await api.History.step("undo", "edits");
		});

		expect(await tagCounts()).toEqual({});
	});
});

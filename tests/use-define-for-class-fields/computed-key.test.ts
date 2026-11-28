import { test, expect } from "@playwright/test";

import { step, stepResult } from "../../src/playwright-step-decorator";
import { collectedSteps, setupMockStep } from "../helpers";

test.describe("step decorator - useDefineForClassFields", () => {
	setupMockStep();

	test("should resolve placeholders when the first method is decorated with a named placeholder", async () => {
		class CharacterMap {
			@step("Verify the characters to copy are '{{text}}'")
			verifyCharactersToCopy(text: string): Promise<void> {
				void text;
				return stepResult();
			}

			@step("Verify the font is '{{name}}' (size [[1]])")
			verifyFont(name: string, size: number): Promise<void> {
				void name;
				void size;
				return stepResult();
			}

			@step("Select {{cell.row}},{{cell.column}}")
			selectCell(cell: { row: number; column: number }): Promise<void> {
				void cell;
				return stepResult();
			}

			@step("Search for [[0]]")
			search(query: string): Promise<void> {
				void query;
				return stepResult();
			}
		}

		const charMap = new CharacterMap();
		await charMap.verifyCharactersToCopy("abc");
		await charMap.verifyFont("Arial", 12);
		await charMap.selectCell({ row: 1, column: 2 });
		await charMap.search("Ω");

		expect(collectedSteps).toEqual([
			"Verify the characters to copy are 'abc'",
			"Verify the font is 'Arial' (size 12)",
			"Select 1,2",
			"Search for Ω",
		]);
	});

	test("should resolve placeholders on a decorated static method that comes first", async () => {
		class Launcher {
			@step("Launch {{app}}")
			static launch(app: string): Promise<void> {
				void app;
				return stepResult();
			}

			@step("Close {{app}}")
			close(app: string): Promise<void> {
				void app;
				return stepResult();
			}
		}

		await Launcher.launch("charmap");
		await new Launcher().close("charmap");
		expect(collectedSteps).toEqual(["Launch charmap", "Close charmap"]);
	});

	test("should resolve placeholders when a value selector in the computed key uses regex literals", async () => {
		class Browser {
			@step("Open {{url}} on __host__", {
				values: { host: (url: string) => url.split(/[?#\]]/u)[0].replace(/^https?:\/\//u, "") },
			})
			open(url: string): Promise<void> {
				void url;
				return stepResult();
			}

			@step("Close {{tab}}")
			close(tab: string): Promise<void> {
				void tab;
				return stepResult();
			}
		}

		await new Browser().open("https://example.com/path?q=1");
		await new Browser().close("main");
		expect(collectedSteps).toEqual(["Open https://example.com/path?q=1 on example.com/path", "Close main"]);
	});
});

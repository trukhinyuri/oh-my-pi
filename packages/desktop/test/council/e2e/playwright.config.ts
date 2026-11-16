import * as path from "node:path";
import { defineConfig } from "@playwright/test";

/** Council Playwright-Electron e2e. Run: `bun run build && bunx playwright test -c test/council/e2e/playwright.config.ts`. */
export default defineConfig({
	testDir: __dirname,
	testMatch: /.*\.e2e\.ts$/,
	fullyParallel: false,
	workers: 1,
	timeout: 120_000,
	expect: { timeout: 15_000, toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: "disabled", caret: "hide" } },
	snapshotPathTemplate: path.join(__dirname, "__screenshots__", "{arg}{ext}"),
	outputDir: path.join(__dirname, "..", "..", "..", "test-results", "council-e2e"),
	reporter: [["list"]],
});

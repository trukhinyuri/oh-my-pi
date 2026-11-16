import assert from "node:assert/strict";
import { beforeAll, describe, it } from "bun:test";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { Image } from "@oh-my-pi/pi-tui/components/image";
import { getKittyGraphics, setKittyGraphics } from "@oh-my-pi/pi-tui/kitty-graphics";
import { ImageProtocol, TERMINAL } from "@oh-my-pi/pi-tui/terminal-capabilities";
import { COMPOSER_DEFAULTS, Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { VirtualTerminal } from "./virtual-terminal";

withoutTerminalMultiplexer();
beforeAll(async () => {
	await initTheme();
});

/** A deterministic rendering cost, not a CPU spin or a timing threshold on CI. */
class ReplayBlock {
	version = 0;
	done = true;
	constructor(
		public text: string,
		readonly rendered: () => void,
	) {}
	render(width: number): string[] {
		this.rendered();
		return [`${this.text}:${width}`];
	}
	isTranscriptBlockFinalized(): boolean {
		return this.done;
	}
	getTranscriptBlockVersion(): number {
		return this.version;
	}
}

function retiredTranscript(rendered: () => void) {
	const transcript = new TranscriptContainer();
	const blocks = Array.from({ length: 24 }, (_, i) => new ReplayBlock(`ROW${String(i).padStart(3, "0")}`, rendered));
	for (const block of blocks) transcript.addChild(block);
	for (let batch; (batch = transcript.peekFlushBatch(80));) transcript.acknowledgeFinalizedBatch(batch.id);
	return { transcript, blocks };
}

function finishReplay(transcript: TranscriptContainer, width: number) {
	for (let i = 0; i < 100; i++) {
		const batch = transcript.peekReplayBatch(width);
		if (batch) return batch;
	}
	throw new Error("replay never completed");
}

class ReplayTerminal extends VirtualTerminal {
	readonly writes: string[] = [];
	override write(text: string): void {
		this.writes.push(text);
		super.write(text);
	}
}

describe("budgeted atomic transcript replay", () => {
	for (const variant of [
		"unchanged",
		"width-change",
		"version-change",
		"invalidate",
		"restart",
		"cancel",
		"clear",
		"append-live",
	] as const) {
		it(`preserves replay transaction across ${variant}`, () => {
			let clock = 0;
			let cost = 0;
			const originalNow = performance.now;
			performance.now = () => clock;
			try {
				const { transcript, blocks } = retiredTranscript(() => {
					clock += cost;
				});
				cost = 2;
				transcript.beginReplay();
				assert.equal(transcript.peekReplayBatch(80), undefined);
				assert.equal(transcript.isReplayPending, true);
				let width = 80;
				if (variant === "width-change") width = 100;
				if (variant === "version-change") {
					blocks[0]!.text = "CHANGED";
					blocks[0]!.version++;
				}
				if (variant === "invalidate") {
					blocks[0]!.text = "INVALIDATED";
					transcript.invalidate();
				}
				if (variant === "restart") {
					blocks[0]!.text = "RESTARTED";
					transcript.beginReplay();
				}
				if (variant === "cancel" || variant === "clear") {
					if (variant === "cancel") transcript.cancelReplay();
					else transcript.clear();
					assert.equal(transcript.peekReplayBatch(80), undefined);
					assert.equal(transcript.isReplayPending, false);
					return;
				}
				if (variant === "append-live") {
					const live = new ReplayBlock("LIVE", () => {
						clock += cost;
					});
					live.done = false;
					transcript.addChild(live);
				}
				const batch = finishReplay(transcript, width);
				assert.equal(batch.kind, "replay");
				assert.deepEqual(
					batch.rows.filter(Boolean),
					blocks.map(block => `${block.text}:${width}`),
				);
				assert.equal(transcript.peekReplayBatch(width)?.id, batch.id);
				transcript.acknowledgeFinalizedBatch(batch.id);
				assert.equal(transcript.peekReplayBatch(width), undefined);
				assert.equal(transcript.isReplayPending, false);
			} finally {
				performance.now = originalNow;
			}
		});
	}

	it("keeps physical history until one complete reset and handles input between slices", async () => {
		let clock = 0;
		let cost = 0;
		const originalNow = performance.now;
		performance.now = () => clock;
		const terminal = new ReplayTerminal(80, 20, 2000);
		const scheduler = new VirtualRenderScheduler();
		const composer = new Composer({
			terminal,
			tuiOptions: { renderScheduler: scheduler },
			preferences: { ...COMPOSER_DEFAULTS, quiet: true },
		});
		try {
			const { transcript } = retiredTranscript(() => {
				clock += cost;
			});
			composer.setRuntimeChildren([transcript, composer.editor]);
			composer.start({ playWelcomeIntro: false });
			await scheduler.settle(terminal);
			composer.ui.renderNow({ clearScrollback: true });
			await scheduler.settle(terminal);
			const before = terminal.getScrollBuffer();
			assert.ok(before.some(row => row.includes("ROW000")));
			const writeCount = terminal.writes.length;
			cost = 2;
			composer.ui.renderNow({ clearScrollback: true });
			assert.equal(transcript.isReplayPending, true);
			assert.equal(terminal.writes.length, writeCount);
			assert.deepEqual(terminal.getScrollBuffer(), before);
			terminal.sendInput("typed");
			assert.equal(composer.editor.getText(), "typed");
			for (let i = 0; i < 50 && transcript.isReplayPending; i++) await scheduler.advance(terminal, 40);
			await scheduler.advance(terminal, 80);
			assert.equal(transcript.isReplayPending, false);
			const seen = terminal.getScrollBuffer().flatMap(row => row.match(/ROW\d{3}/g) ?? []);
			assert.deepEqual(
				seen,
				Array.from({ length: 24 }, (_, i) => `ROW${String(i).padStart(3, "0")}`),
			);
			assert.ok(terminal.getViewport().some(row => row.includes("typed")));
			assert.equal(terminal.writes.slice(writeCount).filter(text => text.includes("\x1b[3J")).length, 1);
			composer.ui.setResizeScrollback("rebuild");
			terminal.resize(60, 20);
			await scheduler.advance(terminal, 160);
			for (let i = 0; i < 50 && transcript.isReplayPending; i++) await scheduler.advance(terminal, 40);
			await scheduler.advance(terminal, 80);
			assert.equal(transcript.isReplayPending, false);
			assert.deepEqual(
				terminal.getScrollBuffer().flatMap(row => row.match(/ROW\d{3}/g) ?? []),
				seen,
			);
			assert.ok(terminal.getViewport().some(row => row.includes("typed")));
		} finally {
			cost = 0;
			composer.stop();
			performance.now = originalNow;
		}
	});

	it("preserves image-budget order and placements when a replay encounters images after a deferred slice", async () => {
		let clock = 0;
		let cost = 0;
		const originalNow = performance.now;
		const originalProtocol = TERMINAL.imageProtocol;
		const originalGraphics = { ...getKittyGraphics() };
		performance.now = () => clock;
		Object.assign(TERMINAL, { imageProtocol: ImageProtocol.Kitty });
		setKittyGraphics({ unicodePlaceholders: false });
		const terminal = new VirtualTerminal(80, 20, 2000);
		const scheduler = new VirtualRenderScheduler();
		const composer = new Composer({
			terminal,
			tuiOptions: { renderScheduler: scheduler },
			preferences: { ...COMPOSER_DEFAULTS, quiet: true },
		});
		try {
			composer.ui.setMaxInlineImages(2);
			const transcript = new TranscriptContainer();
			for (let i = 0; i < 24; i++)
				transcript.addChild(
					new ReplayBlock(`IMAGE-PREFIX-${i}`, () => {
						clock += cost;
					}),
				);
			for (let i = 0; i < 3; i++) {
				const image = new Image(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
					"image/png",
					{ fallbackColor: text => text },
					{ maxWidthCells: 4, maxHeightCells: 4, budget: composer.ui.imageBudget, imageKey: `image-${i}` },
				);
				transcript.addChild({ render: width => image.render(width) });
			}
			composer.setRuntimeChildren([transcript, composer.editor]);
			composer.start({ playWelcomeIntro: false });
			await scheduler.advance(terminal, 500);
			composer.ui.renderNow({ clearScrollback: true });
			await scheduler.advance(terminal, 200);
			const before = terminal.getScrollBuffer();
			const placedBefore = terminal.graphicsPlacements();
			cost = 2;
			composer.ui.renderNow({ clearScrollback: true });
			assert.equal(transcript.isReplayPending, true);
			for (let i = 0; i < 50 && transcript.isReplayPending; i++) await scheduler.advance(terminal, 40);
			await scheduler.advance(terminal, 80);
			assert.equal(transcript.isReplayPending, false);
			assert.deepEqual(terminal.getScrollBuffer(), before);
			// Reset regenerates placement ids, but image identity and geometry must match.
			assert.deepEqual(
				terminal.graphicsPlacements().map(({ placementId: _id, ...placement }) => placement),
				placedBefore.map(({ placementId: _id, ...placement }) => placement),
			);
			assert.equal(placedBefore.length, 2);
		} finally {
			cost = 0;
			composer.stop();
			performance.now = originalNow;
			Object.assign(TERMINAL, { imageProtocol: originalProtocol });
			setKittyGraphics(originalGraphics);
		}
	});

	for (const disturbance of ["typing-33ms", "committed-version-churn"] as const) {
		it(`completes replay without starvation under ${disturbance}`, async () => {
			let clock = 0;
			let cost = 0;
			let nextTimerId = 0;
			let immediates: (() => void)[] = [];
			let timers: { at: number; run: () => void; id: number }[] = [];
			const scheduler = {
				now: () => clock,
				scheduleImmediate(run: () => void) {
					immediates.push(run);
				},
				scheduleRender(run: () => void, delayMs: number) {
					const timer = { at: clock + Math.max(0, delayMs), run, id: nextTimerId++ };
					timers.push(timer);
					return {
						cancel: () => {
							timers = timers.filter(item => item !== timer);
						},
					};
				},
				step(): boolean {
					if (immediates.length > 0) {
						const pending = immediates;
						immediates = [];
						for (const run of pending) run();
						return true;
					}
					timers.sort((a, b) => a.at - b.at || a.id - b.id);
					const timer = timers.shift();
					if (!timer) return false;
					clock = Math.max(clock, timer.at);
					timer.run();
					return true;
				},
			};
			const originalNow = performance.now;
			performance.now = () => clock;
			const terminal = new VirtualTerminal(80, 20, 4000);
			const composer = new Composer({
				terminal,
				tuiOptions: { renderScheduler: scheduler },
				preferences: { ...COMPOSER_DEFAULTS, quiet: true },
			});
			try {
				const transcript = new TranscriptContainer();
				const blocks = Array.from(
					{ length: 120 },
					(_, i) =>
						new ReplayBlock(`ROW${String(i).padStart(3, "0")}`, () => {
							clock += cost;
						}),
				);
				for (const block of blocks) transcript.addChild(block);
				for (let batch; (batch = transcript.peekFlushBatch(80));) transcript.acknowledgeFinalizedBatch(batch.id);
				composer.setRuntimeChildren([transcript, composer.editor]);
				composer.start({ playWelcomeIntro: false });
				for (let i = 0; i < 1000 && scheduler.step(); i++) await terminal.flush();
				composer.ui.renderNow({ clearScrollback: true });
				for (let i = 0; i < 1000 && scheduler.step(); i++) await terminal.flush();
				cost = 4;
				const started = clock;
				composer.ui.renderNow({ clearScrollback: true });
				assert.equal(transcript.isReplayPending, true);
				terminal.sendInput("QZX");
				assert.equal(composer.editor.getText(), "QZX");
				let lastType = Number.NEGATIVE_INFINITY;
				for (let step = 0; step < 200 && transcript.isReplayPending; step++) {
					assert.ok(!terminal.getViewport().join("\n").includes("QZX"));
					if (disturbance === "typing-33ms" && clock - lastType >= 33) {
						terminal.sendInput("x");
						lastType = clock;
					}
					if (disturbance === "committed-version-churn" && step % 20 === 19) {
						blocks[0]!.version++;
						blocks[0]!.text = `ROW000v${blocks[0]!.version}`;
					}
					assert.equal(scheduler.step(), true);
					await terminal.flush();
				}
				assert.equal(transcript.isReplayPending, false);
				const passes = disturbance === "committed-version-churn" ? 2 : 1;
				assert.ok(clock - started <= blocks.length * cost * passes + 1000 / 30);
				assert.ok(terminal.getViewport().join("\n").includes("QZX"));
				const seen = terminal.getScrollBuffer().flatMap(row => row.match(/ROW\d{3}/g) ?? []);
				assert.deepEqual(
					seen,
					blocks.map((_, i) => `ROW${String(i).padStart(3, "0")}`),
				);
			} finally {
				cost = 0;
				composer.stop();
				performance.now = originalNow;
			}
		});
	}
});

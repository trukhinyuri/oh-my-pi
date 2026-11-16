/**
 * Council Playwright-Electron e2e against the protocol-conformant test daemon:
 * onboarding (≤ 3 steps, permissions explained first), chat send/stream (presence attached, ticks, verdict chip then
 * streamed say), call controls reflected from daemon state, PiP, studio, memory forget, privacy dashboard,
 * auto-reconnect, light/dark visual snapshots, axe-core 0 serious, cold-start perf trace.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import {
	axeSerious,
	daemonCalls,
	type LaunchOptions,
	launchApp,
	launchSecondInstance,
	makeSandbox,
	openCouncil,
	type Sandbox,
	shot,
	startDaemon,
	stopDaemon,
} from "./harness";

let sb: Sandbox;
let app: ElectronApplication;
let page: Page;

async function boot(name: string, daemonArgs: string[] = [], launch: LaunchOptions = {}): Promise<void> {
	sb = makeSandbox(name);
	await startDaemon(sb, ["--log-calls", "--epoch-today", ...daemonArgs]);
	({ app, page } = await launchApp(sb, launch));
	await openCouncil(page);
}

test.afterEach(async () => {
	await app?.close().catch(() => {});
	await stopDaemon(sb);
});

async function setTheme(theme: "light" | "dark"): Promise<void> {
	await page.getByTestId("nav-settings").click();
	await page.getByTestId(`theme-${theme}`).click();
	await expect(page.getByTestId("council-root")).toHaveAttribute("data-council-theme", theme);
}

test("onboarding: first persona from a template in 3 steps, permissions explained before capture", async () => {
	await boot("onboarding", ["--empty"]);
	await expect(page.getByTestId("onboarding-start")).toBeVisible();
	await shot(page, "onboarding-empty");
	await page.getByTestId("onboarding-start").click();
	const wizard = page.getByTestId("studio-wizard");
	await expect(wizard.locator(".c-step")).toHaveCount(3);
	await page.getByTestId("template-tpl-sre").click();
	await page.getByTestId("studio-name").fill("Ника");
	await page.getByTestId("studio-next").click();
	await expect(page.getByTestId("permissions-explainer")).toBeVisible();
	await shot(page, "onboarding-permissions");
	expect(await axeSerious(page)).toEqual([]);
	await page.getByTestId("permissions-ok").click();
	await page.getByTestId("studio-create").click();
	await expect(page.getByTestId("chat-view")).toBeVisible();
	await expect(page.getByTestId("chat-view").locator(".c-chat-header-title strong")).toContainText("Ника");
	expect(daemonCalls(sb).some(c => c.method === "council.persona.upsert")).toBe(true);
});

test("chat: send, ticks, verdict chip then streamed say, group verdicts side by side", async () => {
	await boot("chat");
	await page.getByTestId("chat-row-chat-vera").click();
	await expect(page.getByTestId("chat-view")).toBeVisible();
	await expect(page.locator('[data-testid="evidence-O"]').first()).toBeVisible();
	await expect(page.getByText("Позиция не изменилась", { exact: false })).toBeVisible();
	await shot(page, "chat-history-dark");
	const composer = page.getByTestId("composer");
	await composer.fill("Хватит ли места до марта?");
	await composer.press("Enter");
	const mine = page.locator('.c-msg[data-author="yuri"]').filter({ hasText: "Хватит ли места до марта?" });
	await expect(mine).toBeVisible();
	const reply = page.locator('.c-msg[data-author="persona"]').filter({ hasText: "Проверила расчётом" });
	await expect(reply.getByTestId("verdict-chip")).toBeVisible();
	await expect(reply).toContainText("Что изменит вывод");
	await expect(mine.locator(".c-tick")).toHaveAttribute("data-status", "processed");
	const send = daemonCalls(sb).find(c => c.method === "council.chat.send");
	expect(send?.presence).toBe(true);
	await shot(page, "chat-streamed-dark");

	await page.getByTestId("chat-row-chat-room").click();
	await expect(page.getByTestId("group-verdicts")).toBeVisible();
	await expect(page.getByTestId("group-verdicts").locator(".c-verdict-card")).toHaveCount(2);
	const group = page.getByTestId("composer");
	await group.fill("@Ве");
	await expect(page.getByRole("option", { name: /Вера/ })).toBeVisible();
	await group.press("Enter");
	await expect(group).toHaveValue("@Вера ");
	await shot(page, "group-room-dark");
});

test("call: controls reflect daemon state; captions; PiP; post-call rating", async () => {
	await boot("call");
	await page.getByTestId("chat-row-chat-vera").click();
	await page.getByTestId("start-call").click();
	const call = page.getByTestId("call-screen");
	await expect(call).toHaveAttribute("data-call-state", "active");
	expect(daemonCalls(sb).find(c => c.method === "council.call.start")?.presence).toBe(true);
	await expect(page.getByTestId("pill-screen")).toHaveAttribute("data-on", "true");
	await expect(page.getByTestId("pill-mic")).toHaveAttribute("data-on", "true");
	await expect(page.getByTestId("captions")).not.toBeEmpty();
	await shot(page, "call-active-dark");
	expect(await axeSerious(page)).toEqual([]);

	await page.getByTestId("call-mute").click();
	await expect(page.getByTestId("call-mute")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("pill-mic")).toHaveAttribute("data-on", "false");
	await page.getByTestId("call-audio").click();
	await expect(page.getByTestId("call-audio")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("captions")).toContainText("Звук персоны выключен");
	await page.getByTestId("call-screen-toggle").click();
	await expect(page.getByTestId("call-screen-toggle")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByTestId("pill-screen")).toHaveAttribute("data-on", "false");
	await shot(page, "call-controls-off-dark");

	// Relaxing (true → false) is relax_privacy: presence proof + polkit (pkcheck stubbed to /usr/bin/true here).
	await page.getByTestId("call-mute").click();
	await expect(page.getByTestId("call-mute")).toHaveAttribute("aria-pressed", "false");
	await expect(page.getByTestId("pill-mic")).toHaveAttribute("data-on", "true");
	const relax = daemonCalls(sb).filter(c => c.method === "council.controls.set");
	expect(relax.at(-1)?.presence).toBe(true);

	await page.getByTestId("call-proactivity").click();
	await expect(page.getByTestId("proactivity-slider")).toBeVisible();
	await page.getByTestId("call-proactivity").click();

	const pipPromise = app.waitForEvent("window");
	await page.getByTestId("call-pip").click();
	const pip = await pipPromise;
	await expect(pip.getByTestId("pip")).toBeVisible();
	const title = await app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows().map((w: { getTitle(): string }) => w.getTitle()),
	);
	expect(title.some((t: string) => t.startsWith("Council PiP — Вера"))).toBe(true);
	await pip.screenshot({ path: path.join(path.dirname(await shot(page, "call-pip-main")), "call-pip.png") });
	await pip.getByRole("button", { name: "Развернуть" }).click();
	await expect(page.getByTestId("call-screen")).toBeVisible();

	await page.getByTestId("call-end").click();
	await expect(page.getByTestId("post-call")).toBeVisible();
	await page.getByTestId("rate-good").click();
	await expect(page.getByTestId("post-call")).toContainText("Спасибо");
	await shot(page, "call-post-dark");
	expect(await axeSerious(page)).toEqual([]);
	expect(daemonCalls(sb).some(c => c.method === "council.call.rate")).toBe(true);
	await page.getByTestId("post-call-back").click();
	await expect(page.getByTestId("chat-view")).toBeVisible();
});

test("chat actions: voice note speed, reaction, star, pin limit, thread, reply, edit, search, media, disappearing", async () => {
	await boot("actions");
	await page.getByTestId("chat-row-chat-vera").click();
	const voice = page.getByTestId("voice-note");
	await expect(voice.locator("canvas")).toBeVisible();
	const speed = page.getByTestId("voice-speed");
	await expect(speed).toHaveText("1×");
	await speed.click();
	await expect(speed).toHaveText("1.5×");
	await speed.click();
	await expect(speed).toHaveText("2×");
	await page.getByRole("button", { name: "Показать расшифровку" }).click();
	await expect(page.getByText("Предлагаю заказать третий узел")).toBeVisible();

	const m2 = page.getByTestId("msg-m2");
	await m2.hover();
	await m2.getByRole("button", { name: "Реакция" }).click();
	await m2.getByRole("menuitemradio", { name: "👍" }).click();
	await expect(m2.locator(".c-reaction")).toHaveText("👍");
	await m2.hover();
	await m2.getByRole("button", { name: "Реакция" }).click();
	await m2.getByRole("menuitemradio", { name: "❤️" }).click();
	await expect(m2.locator(".c-reaction")).toHaveCount(1);
	await expect(m2.locator(".c-reaction")).toHaveText("❤️");

	await m2.hover();
	await m2.getByRole("button", { name: "В избранное" }).click();
	await expect(m2.getByRole("button", { name: "Убрать из избранного" })).toBeAttached();

	for (const id of ["m1", "m4"]) {
		const msg = page.getByTestId(`msg-${id}`);
		await msg.hover();
		await msg.getByRole("button", { name: "Закрепить" }).click();
		await msg.getByRole("menuitem", { name: /7 дней/ }).click();
		await expect(msg.getByRole("button", { name: "Открепить" })).toBeAttached();
	}
	const fourth = page.getByTestId("msg-m3");
	await fourth.hover();
	await fourth.getByRole("button", { name: "Закрепить" }).click();
	await fourth.getByRole("menuitem", { name: /7 дней/ }).click();
	await expect(page.locator(".c-toast")).toContainText("не больше трёх");
	await expect(page.getByTestId("pinned-bar")).toContainText("3/3");

	await m2.hover();
	await m2.getByRole("button", { name: "Ответить в ветке" }).click();
	const thread = page.getByTestId("thread-panel");
	await expect(thread).toBeVisible();
	await thread.getByTestId("composer").fill("Уточни по узлам");
	await thread.getByTestId("composer").press("Enter");
	await expect(thread.getByText("Уточни по узлам")).toBeVisible();
	await thread.getByRole("button", { name: "Закрыть" }).click();
	await expect(m2.getByRole("button", { name: /ответ/ })).toBeVisible();

	await m2.hover();
	await m2.getByRole("button", { name: "Ответить", exact: true }).click();
	const composer = page.getByTestId("composer");
	await composer.fill("Согласен, заказываем");
	await composer.press("Enter");
	const replyMsg = page.locator('.c-msg[data-author="yuri"]').filter({ hasText: "Согласен, заказываем" });
	await expect(replyMsg.locator(".c-quote")).toContainText("Нет, без третьего узла");
	await expect(replyMsg.locator(".c-tick")).toHaveAttribute("data-status", /sent|delivered|processed/);
	await replyMsg.hover();
	await replyMsg.getByRole("button", { name: "Изменить" }).click();
	await composer.fill("Согласен, заказываем сегодня");
	await composer.press("Enter");
	await expect(page.locator('.c-msg[data-author="yuri"]').filter({ hasText: "заказываем сегодня" })).toContainText(
		"изменено",
	);

	await page.getByRole("button", { name: "Поиск в чате" }).click();
	await page.getByLabel("Искать в этом чате").fill("снапшоты");
	await expect(page.locator(".c-side .c-link-row")).toHaveCount(2);
	await page.getByRole("button", { name: "Медиа и ссылки" }).first().click();
	await page.getByRole("menuitem", { name: "Медиа и ссылки" }).click();
	await expect(page.getByTestId("media-panel")).toContainText("grafana.example.com");
	await expect(page.getByTestId("media-panel")).toContainText("capacity-plan.md");
	await shot(page, "chat-actions-dark");

	await page.getByRole("button", { name: "Медиа и ссылки" }).first().click();
	await page.getByRole("menuitemradio", { name: /24 часа/ }).click();
	await expect(page.getByText("Сообщения исчезают через 24 часа")).toBeVisible();
	const methods = daemonCalls(sb).map(c => c.method);
	for (const m of [
		"council.chat.react",
		"council.chat.star",
		"council.chat.pin",
		"council.chat.edit",
		"council.chat.settings",
	]) {
		expect(methods).toContain(m);
	}
});

test("VRM avatars: real download with SHA-256, select, call renders VRM with visemes, blink, gaze, licence; fps", async () => {
	test.setTimeout(240_000);
	await boot("vrm", [], { gl: process.env.COUNCIL_E2E_GL === "swiftshader" ? "swiftshader" : "gpu" });
	await page.getByTestId("nav-studio").click();
	await page
		.getByRole("button", { name: /Вера/ })
		.first()
		.click();
	const editor = page.getByTestId("persona-editor");
	await editor.getByRole("tab", { name: "Голос и аватар" }).click();
	const catalog = editor.getByTestId("avatar-catalog");
	await expect(catalog.getByTestId("avatar-seed-san")).toContainText("VRM Public License 1.0");
	await expect(catalog.getByTestId("avatar-pm-erika")).toContainText("CC0 1.0");
	for (const id of ["seed-san", "pm-erika"]) {
		await catalog.getByTestId(`avatar-download-${id}`).click();
		await expect(catalog.getByTestId(`avatar-select-${id}`)).toBeVisible({ timeout: 120_000 });
		await expect(catalog.getByTestId(`avatar-${id}`)).toContainText("SHA-256");
	}
	await shot(page, "studio-avatar-catalog-dark");
	expect(await axeSerious(page)).toEqual([]);
	await catalog.getByTestId("avatar-select-seed-san").click();
	await page.getByTestId("studio-save").click();
	await expect(page.locator(".c-toast")).toContainText("Сохранено");

	await page.getByTestId("nav-chats").click();
	await page.getByTestId("chat-row-chat-vera").click();
	await page.getByTestId("start-call").click();
	const vrm = page.getByTestId("vrm-avatar");
	await expect(vrm).toHaveAttribute("data-loaded", "1", { timeout: 60_000 });
	await expect(vrm).toHaveAttribute("data-vrm-version", "1");
	await expect(page.getByTestId("vrm-licence")).toContainText("VirtualCast, Inc.");
	await expect(page.getByTestId("vrm-licence")).toContainText("VRM Public License 1.0");
	// Visemes from the daemon's call events drive the mouth expressions.
	await expect.poll(async () => vrm.getAttribute("data-viseme"), { timeout: 10_000 }).not.toBe("sil");
	await expect.poll(async () => Number(await vrm.getAttribute("data-blinks")), { timeout: 15_000 }).toBeGreaterThan(0);
	await page.mouse.move(20, 20);
	await expect.poll(async () => vrm.getAttribute("data-gaze")).toMatch(/^-0\.9\d,0\.9\d$/);
	await page.mouse.move(1400, 880);
	await expect.poll(async () => vrm.getAttribute("data-gaze")).toMatch(/^0\.9\d,-0\.9\d$/);
	const fpsSamples: number[] = [];
	for (let i = 0; i < 5; i++) {
		await expect.poll(async () => Number(await vrm.getAttribute("data-fps")), { timeout: 5_000 }).toBeGreaterThan(0);
		fpsSamples.push(Number(await vrm.getAttribute("data-fps")));
		await page
			.waitForFunction(
				prev => Number(document.querySelector('[data-testid="vrm-avatar"]')?.getAttribute("data-fps")) !== prev,
				fpsSamples.at(-1),
				{ timeout: 5_000 },
			)
			.catch(() => {});
	}
	const gpu = await page.evaluate(() => {
		const gl = document.createElement("canvas").getContext("webgl2");
		const info = gl?.getExtension("WEBGL_debug_renderer_info");
		return info && gl ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "unknown";
	});
	console.log(`[council-vrm] seed-san fps samples ${JSON.stringify(fpsSamples)} renderer ${gpu}`);
	fs.mkdirSync(path.join(process.cwd(), "test-results"), { recursive: true });
	fs.writeFileSync(
		path.join(process.cwd(), "test-results", "council-vrm-fps.json"),
		JSON.stringify({ model: "seed-san", fpsSamples, renderer: gpu }, null, "\t"),
	);
	await shot(page, "call-vrm-seed-san-dark");
	expect(await axeSerious(page)).toEqual([]);
	await page.getByTestId("call-end").click();
	await page.getByTestId("post-call-back").click();

	// VRM 0.x (CC0) path on a second persona.
	await page.getByTestId("nav-studio").click();
	await page
		.getByRole("button", { name: /Макс/ })
		.first()
		.click();
	await page.getByTestId("persona-editor").getByRole("tab", { name: "Голос и аватар" }).click();
	await page.getByTestId("avatar-select-pm-erika").click();
	await page.getByTestId("studio-save").click();
	await expect(page.locator(".c-toast")).toContainText("Сохранено");
	await page.getByTestId("nav-chats").click();
	await page.getByTestId("chat-row-chat-max").click();
	await page.getByTestId("start-call").click();
	await expect(page.getByTestId("vrm-avatar")).toHaveAttribute("data-loaded", "1", { timeout: 60_000 });
	await expect(page.getByTestId("vrm-avatar")).toHaveAttribute("data-vrm-version", "0");
	await expect(page.getByTestId("vrm-licence")).toContainText("Polygonal Mind");
	await expect
		.poll(async () => page.getByTestId("vrm-avatar").getAttribute("data-viseme"), { timeout: 10_000 })
		.not.toBe("sil");
	await shot(page, "call-vrm-erika-dark");
});

test("studio: edit and save a persona; templates listed", async () => {
	await boot("studio");
	await page.getByTestId("nav-studio").click();
	await page
		.getByRole("button", { name: /Вера/ })
		.first()
		.click();
	const editor = page.getByTestId("persona-editor");
	await expect(editor).toBeVisible();
	await editor.getByLabel("Роль").fill("Главный инженер по надёжности");
	await page.getByTestId("studio-save").click();
	await expect(page.locator(".c-toast")).toContainText("Сохранено");
	await editor.getByRole("tab", { name: "Характер" }).click();
	await expect(editor.getByLabel(/Открытость/)).toBeVisible();
	await shot(page, "studio-editor-dark");
	await editor.getByRole("tab", { name: "Согласие" }).click();
	await expect(editor.getByLabel("Кого изображает")).toBeVisible();
	expect(daemonCalls(sb).some(c => c.method === "council.persona.upsert")).toBe(true);
});

test("memory: provenance shown; forget removes the item at the daemon", async () => {
	await boot("memory");
	await page.getByTestId("nav-memory").click();
	await expect(page.getByTestId("memory-table")).toBeVisible();
	await expect(page.getByTestId("memory-mem1")).toContainText("Проверено инструментом");
	await expect(page.getByTestId("memory-mem4")).toContainText("Без подписи");
	await shot(page, "memory-dark");
	await page.getByTestId("memory-forget-mem1").click();
	await page.getByTestId("memory-forget-confirm-mem1").click();
	await expect(page.getByTestId("memory-mem1")).toHaveCount(0);
	expect(daemonCalls(sb).some(c => c.method === "council.memory.forget")).toBe(true);
	await page.getByTestId("nav-chats").click();
	await page.getByTestId("nav-memory").click();
	await expect(page.getByTestId("memory-mem3")).toBeVisible();
	await expect(page.getByTestId("memory-mem1")).toHaveCount(0);
});

test("archive: encrypted export with passphrase rules shows path + SHA-256; import council/ChatGPT with warnings", async () => {
	await boot("archive");
	await page.getByTestId("nav-memory").click();
	await expect(page.getByTestId("memory-export-hint")).toContainText("AES-256-GCM");
	const target = path.join(sb.root, "export", "council-archive.ocar");
	fs.mkdirSync(path.dirname(target), { recursive: true });
	// Native file dialogs cannot be driven headless: stub them in the Electron main process for this run.
	await app.evaluate(({ dialog }, file) => {
		dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as typeof dialog.showSaveDialog;
		dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof dialog.showOpenDialog;
	}, target);

	await page.getByTestId("memory-export").click();
	const exportDialog = page.getByTestId("export-dialog");
	await exportDialog.getByLabel("Парольная фраза").fill("короткая");
	await expect(page.getByTestId("passphrase-strength")).toContainText("не меньше 12");
	await expect(page.getByTestId("export-submit")).toBeDisabled();
	await exportDialog.getByLabel("Парольная фраза").fill("aaaaaaaaaaaaaaa");
	await expect(page.getByTestId("passphrase-strength")).toContainText("однообразно");
	const passphrase = "Сова-ночь 2026 тихий лес";
	await exportDialog.getByLabel("Парольная фраза").fill(passphrase);
	await exportDialog.getByLabel("Повторите фразу").fill(`${passphrase}!`);
	await expect(exportDialog).toContainText("Фразы не совпадают");
	await exportDialog.getByLabel("Повторите фразу").fill(passphrase);
	await expect(page.getByTestId("passphrase-strength")).toContainText("Сильная");
	expect(await axeSerious(page)).toEqual([]);
	await page.getByTestId("export-submit").click();
	const result = page.getByTestId("export-result");
	await expect(result).toContainText(target);
	const sha = (await page.getByTestId("export-sha256").textContent())?.trim() ?? "";
	expect(sha).toMatch(/^[0-9a-f]{64}$/);
	expect(createHash("sha256").update(fs.readFileSync(target)).digest("hex")).toBe(sha);
	await shot(page, "archive-export-dark");
	await result.getByRole("button", { name: "Закрыть" }).click();

	await page.getByTestId("memory-import").click();
	const importDialog = page.getByTestId("import-dialog");
	await importDialog.getByLabel("Парольная фраза").fill(passphrase);
	await page.getByTestId("import-submit").click();
	await expect(page.getByTestId("import-result")).toContainText("Импортировано записей: 12");
	await expect(page.getByTestId("import-warnings")).toContainText("external_unsigned");
	await page.getByTestId("import-result").getByRole("button", { name: "Закрыть" }).click();

	await page.getByTestId("memory-import").click();
	await page.getByTestId("import-source-chatgpt").click();
	await expect(page.getByTestId("import-dialog").getByRole("checkbox", { name: /Вера/ })).toBeChecked();
	await shot(page, "archive-import-chatgpt-dark");
	await page.getByTestId("import-submit").click();
	await expect(page.getByTestId("import-warnings")).toContainText("vera");
	const calls = daemonCalls(sb);
	expect(calls.find(c => c.method === "council.memory.export")?.presence).toBe(true);
	expect(calls.filter(c => c.method === "council.memory.import").every(c => c.presence)).toBe(true);
});

test("open requests: `--council` on first launch and via second instance; `--hidden` starts without a window", async () => {
	sb = makeSandbox("open");
	await startDaemon(sb, ["--log-calls", "--epoch-today"]);
	({ app, page } = await launchApp(sb, { appArgs: ["--council"] }));
	await expect(page.getByTestId("council-root")).toBeVisible();
	// A12: every window maps with app_id = desktop name minus ".desktop" (Electron GetXdgAppId reads CHROME_DESKTOP);
	// presence.test.ts ties this name to COUNCIL_GUI_WINDOW_CLASS, the class the computer-use denies block.
	expect(await app.evaluate(() => process.env.CHROME_DESKTOP)).toBe("omp-desktop.desktop");
	await page.getByRole("button", { name: "Home", exact: true }).click();
	await expect(page.getByTestId("council-section")).toHaveCount(0);
	expect(await launchSecondInstance(sb, ["--council"])).toBe(0);
	await expect(page.getByTestId("council-root")).toBeVisible();
	await app.close();

	// Login autostart: hidden, then `omp council open` (= `omp-desktop --council`) shows the Council section.
	({ app, page } = await launchApp(sb, { appArgs: ["--hidden"] }));
	await page.waitForLoadState("domcontentloaded");
	const visible = () =>
		app.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows().some((w: { isVisible(): boolean }) => w.isVisible()),
		);
	expect(await visible()).toBe(false);
	expect(await launchSecondInstance(sb, ["--council"])).toBe(0);
	await expect.poll(visible).toBe(true);
	await expect(page.getByTestId("council-root")).toBeVisible();
});

test("persona actions: chatless persona listed and chat created on open; studio cards Message / Call", async () => {
	await boot("persona-actions", ["--chatless", "max"]);
	const header = page.getByTestId("chat-view").locator(".c-chat-header-title strong");
	const row = page.getByTestId("persona-row-max");
	await expect(row).toContainText("Макс");
	await expect(row).toContainText("Ещё нет переписки");
	await shot(page, "chatlist-chatless-dark");
	await row.click();
	await expect(header).toContainText("Макс");
	await expect(row).toHaveCount(0);
	const create = daemonCalls(sb).find(c => c.method === "council.chat.create");
	expect(create).toBeDefined();

	await page.getByTestId("nav-studio").click();
	await expect(page.getByTestId("persona-card-vera")).toBeVisible();
	await shot(page, "studio-cards-dark");
	expect(await axeSerious(page)).toEqual([]);
	await page.getByTestId("persona-write-vera").click();
	await expect(header).toContainText("Вера");

	await page.getByTestId("nav-studio").click();
	await page.getByTestId("persona-call-ira").click();
	await expect(page.getByTestId("call-screen")).toBeVisible();
	expect(daemonCalls(sb).find(c => c.method === "council.call.start")?.presence).toBe(true);
	await page.getByTestId("call-end").click();
	await page.getByTestId("post-call-back").click();
	// One direct chat per persona: Message on a persona that already has one does not create another.
	expect(daemonCalls(sb).filter(c => c.method === "council.chat.create")).toHaveLength(1);
});

test("language: onboarding offers RU/EN/Auto up front; one-time banner until a choice is made", async () => {
	await boot("language-onboarding", ["--empty"]);
	await expect(page.getByTestId("onboarding-language")).toBeVisible();
	await page.getByTestId("onboarding-locale-en").click();
	await expect(page.getByTestId("onboarding-start")).toHaveText("Create the first persona");
	await page.getByTestId("onboarding-locale-ru").click();
	await expect(page.getByTestId("onboarding-start")).toHaveText("Создать первую персону");
	await app.close();
	await stopDaemon(sb);

	sb = makeSandbox("language-banner");
	await startDaemon(sb, ["--log-calls", "--epoch-today"]);
	({ app, page } = await launchApp(sb, { locale: "en-US" }));
	await openCouncil(page, { languageBanner: true });
	const banner = page.getByTestId("language-banner");
	await expect(banner).toContainText("Interface language");
	await shot(page, "language-banner-dark");
	expect(await axeSerious(page)).toEqual([]);
	await page.getByTestId("banner-locale-ru").click();
	await expect(banner).toHaveCount(0);
	await page.getByTestId("nav-settings").click();
	await expect(page.getByTestId("locale-ru")).toHaveAttribute("aria-checked", "true");
});

test("privacy dashboard: captured data, redaction, delete all; settings cost meter", async () => {
	await boot("privacy");
	await page.getByTestId("nav-privacy").click();
	const table = page.getByTestId("privacy-table");
	await expect(table.locator("tbody tr")).toHaveCount(3);
	await expect(table).toContainText("Скрыто");
	await shot(page, "privacy-dark");
	await page.getByTestId("privacy-delete-all").click();
	await expect(page.getByText("Ничего не захвачено").first()).toBeVisible();
	await page.getByTestId("nav-settings").click();
	await expect(page.getByTestId("cost-meter")).toContainText("$3.18");
	await shot(page, "settings-dark");
});

test("auto-reconnect: offline banner with cached data, recovers when the daemon returns", async () => {
	await boot("reconnect");
	await page.getByTestId("chat-row-chat-vera").click();
	await stopDaemon(sb);
	await expect(page.getByTestId("connection-banner")).toHaveAttribute("data-status", "offline");
	await expect(page.getByTestId("chat-row-chat-vera")).toBeVisible();
	await shot(page, "offline-dark");
	await startDaemon(sb, ["--log-calls", "--epoch-today"]);
	await expect(page.getByTestId("connection-banner")).toHaveCount(0, { timeout: 20_000 });
});

/**
 * Sends in the open chat and watches it update with no further input: the persona thinks, the reply streams in and
 * the header leaves "thinking". No reselect, no reload.
 */
async function sendAndWatch(text: string, { thinking = true }: { thinking?: boolean } = {}): Promise<void> {
	const composer = page.getByTestId("composer");
	await composer.fill(text);
	await composer.press("Enter");
	if (thinking) await expect(page.getByTestId("chat-status")).toHaveText(/думает|thinking/, { timeout: 5000 });
	const reply = page.locator('.c-msg[data-author="persona"]').last();
	await expect(reply).toContainText(/Что изменит вывод/, { timeout: 30_000 });
	await expect(page.getByTestId("chat-status")).not.toHaveText(/думает|отвечает|thinking|replying/);
	await expect(page.locator(".c-stop-now")).toHaveCount(0);
}

test("live: the open chat applies reply, activity and the first assessment without reselect, also after GUI and daemon restarts", async () => {
	const daemonArgs = ["--reply-delay-ms", "1500"];
	await boot("live", daemonArgs);
	await page.getByTestId("chat-row-chat-vera").click();
	await sendAndWatch("Сколько рабочих дней со 2 по 13 ноября?");
	const first = page.locator('[data-kind="position"][data-delta="initial"]').last();
	await expect(first).toHaveText("Первая оценка: Не стоит · основание: 2 доказательства");
	await expect(page.getByTestId("chat-view")).not.toContainText("позиция изменилась (initial)");
	await shot(page, "chat-live-first-assessment");

	await app.close();
	({ app, page } = await launchApp(sb));
	await openCouncil(page);
	await page.getByTestId("chat-row-chat-vera").click();
	await sendAndWatch("А после перезапуска окна?");

	await stopDaemon(sb);
	await expect(page.getByTestId("connection-banner")).toHaveAttribute("data-status", "offline");
	await startDaemon(sb, ["--log-calls", "--epoch-today", ...daemonArgs]);
	await expect(page.getByTestId("connection-banner")).toHaveCount(0, { timeout: 20_000 });
	await sendAndWatch("А после перезапуска демона?");
});

test("live: events lost after sending, the open chat converges and resubscribes by itself", async () => {
	await boot("live-lost", ["--drop-events-after-send", "1"]);
	await page.getByTestId("chat-row-chat-vera").click();
	// The daemon stops delivering events to this connection right after the send: nothing streams in.
	await sendAndWatch("Сколько рабочих дней?", { thinking: false });
	await expect(page.locator('[data-kind="position"][data-delta="initial"]').last()).toContainText("Первая оценка");
	expect(daemonCalls(sb).filter(c => c.method === "council.events.subscribe").length).toBeGreaterThanOrEqual(2);
	// The rebuilt subscription streams the next reply live again.
	await sendAndWatch("А теперь?");
});

test("real daemon: the reply and its first assessment apply live in English, also after a GUI restart", async () => {
	sb = makeSandbox("real-daemon");
	await startDaemon(sb, ["--reply-delay-ms", "2000"], "real");
	({ app, page } = await launchApp(sb, { locale: "en-US" }));
	await openCouncil(page);
	await page.locator('[data-testid^="chat-row-"]').filter({ hasText: "Вера" }).first().click();
	await sendAndWatch("Vera, how many working days from 2 to 13 November 2026 inclusive?");
	const first = page.locator('[data-kind="position"][data-delta="initial"]').last();
	await expect(first).toHaveText("First assessment: Десять рабочих дней · basis: 1 evidence item");
	await expect(page.getByTestId("chat-view")).not.toContainText("Position changed");
	await app.close();
	({ app, page } = await launchApp(sb, { locale: "en-US" }));
	await openCouncil(page);
	await page.locator('[data-testid^="chat-row-"]').filter({ hasText: "Вера" }).first().click();
	await sendAndWatch("And again?");
});

test("visual snapshots light/dark and axe-core: 0 serious violations", async () => {
	await boot("visual");
	const views: Array<{ name: string; go: () => Promise<void> }> = [
		{
			name: "chat",
			go: async () => {
				await page.getByTestId("nav-chats").click();
				await page.getByTestId("chat-row-chat-vera").click();
				await expect(page.getByTestId("chat-view")).toBeVisible();
			},
		},
		{
			name: "studio",
			go: async () => {
				await page.getByTestId("nav-studio").click();
				await expect(page.getByText("Студия персон").first()).toBeVisible();
			},
		},
		{
			name: "memory",
			go: async () => {
				await page.getByTestId("nav-memory").click();
				await expect(page.getByTestId("memory-table")).toBeVisible();
			},
		},
		{
			name: "controls",
			go: async () => {
				await page.getByTestId("nav-controls").click();
				await expect(page.getByTestId("controls-page")).toBeVisible();
			},
		},
		{
			name: "privacy",
			go: async () => {
				await page.getByTestId("nav-privacy").click();
				await expect(page.getByTestId("privacy-table")).toBeVisible();
			},
		},
		{
			name: "settings",
			go: async () => {
				await page.getByTestId("nav-settings").click();
				await expect(page.getByTestId("cost-meter")).toBeVisible();
			},
		},
	];
	const report: Record<string, unknown> = {};
	for (const theme of ["dark", "light"] as const) {
		await setTheme(theme);
		for (const view of views) {
			await view.go();
			await page.mouse.move(1, 1);
			await shot(page, `${view.name}-${theme}`);
			const serious = await axeSerious(page);
			report[`${view.name}-${theme}`] = serious;
			expect(serious, `${view.name} ${theme}: ${JSON.stringify(serious, null, 1)}`).toEqual([]);
		}
		await views[0].go();
		await expect(page.getByTestId("council-root")).toHaveScreenshot(`council-chat-${theme}.png`, {
			mask: [page.locator(".c-chat-time"), page.locator("time")],
		});
	}
	fs.mkdirSync(path.join(process.cwd(), "test-results"), { recursive: true });
	fs.writeFileSync(path.join(process.cwd(), "test-results", "council-axe.json"), JSON.stringify(report, null, "\t"));
});

test("perf: cold start paints the chat list from the IPC cache ≤ 2 s while the daemon is slow", async () => {
	sb = makeSandbox("perf");
	await startDaemon(sb, ["--epoch-today"]);
	({ app, page } = await launchApp(sb));
	await openCouncil(page);
	await expect(page.getByTestId("chat-row-chat-vera")).toBeVisible();
	await app.close();
	await stopDaemon(sb);
	// Second launch: the daemon answers every call 4 s late; the chat list must still paint from the cache.
	await startDaemon(sb, ["--epoch-today", "--delay-ms", "4000"]);
	const trace = path.join(process.cwd(), "test-results", "council-cold-start.trace.json");
	fs.mkdirSync(path.dirname(trace), { recursive: true });
	fs.rmSync(`${trace}.marks.json`, { force: true });
	({ app, page } = await launchApp(sb, { perfTrace: trace }));
	await expect(page.getByTestId("chat-row-chat-vera")).toBeVisible();
	await expect.poll(() => fs.existsSync(`${trace}.marks.json`), { timeout: 20_000 }).toBe(true);
	const marks = JSON.parse(fs.readFileSync(`${trace}.marks.json`, "utf8")) as {
		marks: Array<{ name: string; sinceProcessStartMs: number }>;
	};
	const painted = marks.marks.find(m => m.name === "chatlist-painted");
	expect(painted).toBeDefined();
	console.log(
		`[council-perf] chatlist-painted ${painted?.sinceProcessStartMs} ms after process start; trace ${trace}`,
	);
	expect(painted?.sinceProcessStartMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2000);
	await shot(page, "cold-start-cached");
});

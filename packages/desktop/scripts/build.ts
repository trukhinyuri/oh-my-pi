import * as fs from "node:fs/promises";
import * as path from "node:path";

const desktopDir = path.resolve(import.meta.dir, "..");
const srcEntry = path.join(desktopDir, "src", "main.tsx");
const cssEntry = path.join(desktopDir, "src", "styles", "codex-theme.css");
const distDir = path.join(desktopDir, "dist");
const outJs = path.join(distDir, "app.js");
const outCss = path.join(distDir, "app.css");

export async function buildDesktopBundle(): Promise<{ jsBytes: number; cssBytes: number; elapsedMs: number }> {
	const startedAt = performance.now();
	await fs.mkdir(distDir, { recursive: true });

	const buildResult = await Bun.build({
		entrypoints: [srcEntry],
		outdir: distDir,
		naming: {
			entry: "app.[ext]",
			chunk: "[name]-[hash].[ext]",
			asset: "[name].[ext]",
		},
		target: "browser",
		format: "esm",
		// Lazy chunks (council VRM avatar: three.js) load on demand instead of on cold start.
		splitting: true,
		minify: false,
		sourcemap: "inline",
		define: {
			"process.env.NODE_ENV": JSON.stringify("production"),
		},
	});

	if (!buildResult.success) {
		const messages = buildResult.logs.map(log => `${log.level}: ${log.message}`).join("\n");
		throw new Error(`Bun.build failed for omp-desktop:\n${messages}`);
	}

	let cssContent = "";
	try {
		cssContent = await fs.readFile(cssEntry, "utf8");
	} catch {
		// If codex-theme.css was emitted by Bun.build as app.css, keep existing dist/app.css
		try {
			cssContent = await fs.readFile(outCss, "utf8");
		} catch {
			cssContent = "";
		}
	}

	if (cssContent.length > 0) {
		await fs.writeFile(outCss, cssContent, "utf8");
	}

	const [jsStat, cssStat] = await Promise.all([
		fs.stat(outJs).catch(() => ({ size: 0 })),
		fs.stat(outCss).catch(() => ({ size: 0 })),
	]);

	const elapsedMs = Math.round(performance.now() - startedAt);
	return {
		jsBytes: jsStat.size,
		cssBytes: cssStat.size,
		elapsedMs,
	};
}

if (import.meta.main) {
	const stats = await buildDesktopBundle();
	console.log(
		`[omp-desktop] Built dist/app.js (${(stats.jsBytes / 1024).toFixed(1)} KB) + dist/app.css (${(stats.cssBytes / 1024).toFixed(1)} KB) in ${stats.elapsedMs}ms`,
	);
}

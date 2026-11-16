/**
 * Builds the PWA and embeds it into the daemon gateway:
 *   packages/coding-agent/src/council/gateway/pwa/*            (static files, committed)
 *   packages/coding-agent/src/council/gateway/pwa-assets.generated.ts  (`with { type: "file" }` imports, so the
 *   compiled omp binary carries the app without a separate install step)
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";

const pkgDir = path.resolve(import.meta.dir, "..");
const gatewayDir = path.resolve(pkgDir, "../coding-agent/src/council/gateway");
const outDir = path.join(gatewayDir, "pwa");
const generatedModule = path.join(gatewayDir, "pwa-assets.generated.ts");

// ── PNG icons (no image dependencies) ───────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function crc32(data: Uint8Array): number {
	let c = 0xffffffff;
	for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
	return Buffer.concat([head, data, crc]);
}

function encodePng(size: number, rgba: Uint8Array): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	const raw = Buffer.alloc((size * 4 + 1) * size);
	for (let y = 0; y < size; y++) {
		raw[y * (size * 4 + 1)] = 0;
		Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
		chunk("IEND", new Uint8Array(0)),
	]);
}

/** Three overlapping discs ("council") on a dark tile; `safe` shrinks the motif into the maskable safe zone. */
function drawIcon(size: number, safe: number): Buffer {
	const bg = [0x12, 0x12, 0x12];
	const discs: Array<{ x: number; y: number; r: number; color: number[] }> = [
		{ x: 0.5, y: 0.36, r: 0.2, color: [0x2f, 0x80, 0xed] },
		{ x: 0.36, y: 0.6, r: 0.2, color: [0x27, 0xae, 0x60] },
		{ x: 0.64, y: 0.6, r: 0.2, color: [0xf2, 0xc9, 0x4c] },
	];
	const rgba = new Uint8Array(size * size * 4);
	const ss = 4;
	for (let py = 0; py < size; py++) {
		for (let px = 0; px < size; px++) {
			let r = 0;
			let g = 0;
			let b = 0;
			for (let sy = 0; sy < ss; sy++) {
				for (let sx = 0; sx < ss; sx++) {
					const u = 0.5 + ((px + (sx + 0.5) / ss) / size - 0.5) / safe;
					const v = 0.5 + ((py + (sy + 0.5) / ss) / size - 0.5) / safe;
					let color = bg;
					for (const d of discs) if ((u - d.x) ** 2 + (v - d.y) ** 2 <= d.r ** 2) color = d.color;
					r += color[0]!;
					g += color[1]!;
					b += color[2]!;
				}
			}
			const i = (py * size + px) * 4;
			rgba[i] = Math.round(r / (ss * ss));
			rgba[i + 1] = Math.round(g / (ss * ss));
			rgba[i + 2] = Math.round(b / (ss * ss));
			rgba[i + 3] = 255;
		}
	}
	return encodePng(size, rgba);
}

// ── bundle ──────────────────────────────────────────────────────────────────

function fail(what: string, result: Bun.BuildOutput): never {
	throw new Error(`${what} failed:\n${result.logs.map(l => `${l.level}: ${l.message}`).join("\n")}`);
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".png": "image/png",
};

export async function buildCouncilPwa(): Promise<string[]> {
	await fs.rm(outDir, { recursive: true, force: true });
	await fs.mkdir(outDir, { recursive: true });

	const app = await Bun.build({
		entrypoints: [path.join(pkgDir, "src", "main.tsx")],
		outdir: outDir,
		target: "browser",
		format: "esm",
		minify: true,
		// The VRM avatar (three.js) is a lazy import in the shared components; keep it out of the entry chunk.
		splitting: true,
		naming: { entry: "app.[hash].[ext]", chunk: "chunk.[hash].[ext]", asset: "[name].[hash].[ext]" },
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
	});
	if (!app.success) fail("app bundle", app);
	const appFiles = app.outputs.map(o => path.basename(o.path));
	const appJs = appFiles.find(f => f.startsWith("app.") && f.endsWith(".js"));
	const appCss = appFiles.find(f => f.endsWith(".css"));
	if (!appJs || !appCss) throw new Error(`unexpected bundle outputs: ${appFiles.join(", ")}`);

	const html = (await fs.readFile(path.join(pkgDir, "index.html"), "utf8"))
		.replace("%APP_JS%", `/${appJs}`)
		.replace("%APP_CSS%", `/${appCss}`);
	await fs.writeFile(path.join(outDir, "index.html"), html);
	await fs.copyFile(path.join(pkgDir, "public", "manifest.webmanifest"), path.join(outDir, "manifest.webmanifest"));
	await fs.writeFile(path.join(outDir, "icon-192.png"), drawIcon(192, 1));
	await fs.writeFile(path.join(outDir, "icon-512.png"), drawIcon(512, 1));
	await fs.writeFile(path.join(outDir, "icon-maskable-512.png"), drawIcon(512, 0.8));

	const shell = [
		"/index.html",
		"/manifest.webmanifest",
		"/icon-192.png",
		"/icon-512.png",
		"/icon-maskable-512.png",
		...appFiles.map(f => `/${f}`),
	];
	const buildId = crypto.createHash("sha256").update(shell.join("\n")).update(html).digest("hex").slice(0, 12);
	const sw = await Bun.build({
		entrypoints: [path.join(pkgDir, "src", "sw.ts")],
		outdir: outDir,
		target: "browser",
		format: "esm",
		minify: true,
		naming: { entry: "sw.[ext]" },
		define: { __COUNCIL_SHELL__: JSON.stringify(shell), __COUNCIL_BUILD__: JSON.stringify(buildId) },
	});
	if (!sw.success) fail("service worker bundle", sw);

	const files = (await fs.readdir(outDir)).sort();
	// Stored as `<name>.asset` so the type checker sees one ambient module type (pwa-assets.d.ts) instead of
	// resolving the bundled JS/HTML as source; the URL keeps the original name.
	for (const f of files) await fs.rename(path.join(outDir, f), path.join(outDir, `${f}.asset`));
	const lines = [
		'/// <reference path="./pwa-assets.d.ts" />',
		"// Auto-generated by packages/council-mobile/scripts/build.ts - DO NOT EDIT",
		...files.map((f, i) => `import f${i} from "./pwa/${f}.asset" with { type: "file" };`),
		"",
		"/** Embedded PWA files served by the gateway, keyed by URL path. */",
		"export const PWA_ASSETS: Record<string, { file: string; type: string }> = {",
		...files.map(
			(f, i) =>
				`\t"/${f}": { file: f${i}, type: ${JSON.stringify(MIME[path.extname(f)] ?? "application/octet-stream")} },`,
		),
		"};",
		"",
	];
	await fs.writeFile(generatedModule, lines.join("\n"));
	return files;
}

if (import.meta.main) {
	const files = await buildCouncilPwa();
	console.log(`council-mobile: ${files.length} files → ${path.relative(process.cwd(), outDir)}`);
}

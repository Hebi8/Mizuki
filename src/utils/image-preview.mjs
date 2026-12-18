import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	copyFile,
	mkdir,
	readFile,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { XMLParser } from "fast-xml-parser";
import { glob } from "glob";
import { parse } from "node-html-parser";
import sharp from "sharp";
import remotePreviews from "../data/image-previews.json" with { type: "json" };

export const PREVIEW_PATH = "/_image-previews/";
export const previewDirectory = path.resolve(
	"node_modules/.cache/mizuki-previews",
);
const PREVIEW_FILENAME_PATTERN = /^[a-f0-9]{24}\.jpg$/;
const xmlFeedParser = new XMLParser({
	ignoreAttributes: true,
	parseTagValue: false,
	processEntities: true,
});
const pending = new Map();
let resolvedPreviewBase = "/";
let hasResolvedPreviewBase = false;

export function getPreviewBase() {
	return resolvedPreviewBase;
}

/** Server-only: create a separate JPEG; the caller keeps the original link. */
export async function getImagePreview(src, { basePath = "/" } = {}) {
	if (!src || /^(?:data:|blob:)/i.test(src)) return { src };
	if (/^https?:\/\//i.test(src) || src.startsWith("//")) {
		return remotePreviews[src] ?? { src };
	}
	try {
		const pathname = decodeURIComponent(src.split(/[?#]/)[0]);
		const directory = path.resolve(
			process.cwd(),
			src.startsWith("/") ? "public" : "src",
		);
		const source = path.resolve(
			directory,
			...(src.startsWith("/") ? [] : [basePath.replace(/^\/+/, "")]),
			pathname.replace(/^\/+/, ""),
		);
		if (!source.startsWith(`${directory}${path.sep}`))
			throw new Error("Image path escapes its root");
		const info = await stat(source);
		const version = `${info.mtimeMs}:${info.size}`;
		// SVGs stay vectors; HEIC keeps the existing browser conversion flow.
		if (/\.(?:svg|heic|heif)(?:[?#]|$)/i.test(source)) return { src };
		const activeBase = hasResolvedPreviewBase
			? resolvedPreviewBase
			: (import.meta.env?.BASE_URL ?? resolvedPreviewBase);
		const key = `${source}:${version}:${activeBase}`;
		const existingPromise = pending.get(key);
		if (existingPromise) {
			const cached = await existingPromise;
			const cachedName = extractLocalPreviewFilename(cached?.src, {
				base: activeBase,
			});
			if (!cachedName || existsSync(path.join(previewDirectory, cachedName))) {
				return cached;
			}
			const latestPromise = pending.get(key);
			if (latestPromise && latestPromise !== existingPromise) {
				return await latestPromise;
			}
			if (latestPromise === existingPromise) {
				pending.delete(key);
			}
		}
		if (!pending.has(key)) {
			pending.set(
				key,
				(async () => {
					const input = await readFile(source);
					const hash = createHash("sha256")
						.update("jpeg-preview-v1-800-70")
						.update(input)
						.digest("hex")
						.slice(0, 24);
					const filename = `${hash}.jpg`;
					const output = path.join(previewDirectory, filename);
					let metadata;
					try {
						metadata = await sharp(output).metadata();
					} catch {
						const result = await sharp(input, { page: 0, pages: 1 })
							.rotate()
							.resize({
								width: 800,
								height: 800,
								fit: "inside",
								withoutEnlargement: true,
							})
							.flatten({ background: "#ffffff" })
							.jpeg({ quality: 70, progressive: true })
							.toBuffer({ resolveWithObject: true });
						await mkdir(previewDirectory, { recursive: true });
						await writeFile(output, result.data);
						metadata = result.info;
					}
					return {
						src: `${String(activeBase).replace(/\/$/, "")}${PREVIEW_PATH}${filename}`,
						width: metadata.width,
						height: metadata.height,
					};
				})().catch((error) => {
					// Keep the original URL if a local image cannot be converted.
					console.warn(
						`[image-preview] Using original image: ${error.message}`,
					);
					return { src };
				}),
			);
		}
		return await pending.get(key);
	} catch (error) {
		console.warn(`[image-preview] Using original image: ${error.message}`);
		return { src };
	}
}

export function extractLocalPreviewFilename(
	rawUrl,
	{ base = resolvedPreviewBase, site } = {},
) {
	if (typeof rawUrl !== "string") return null;
	const trimmed = rawUrl.trim();
	if (!trimmed || trimmed.startsWith("//")) return null;

	const previewPrefix = `${String(base || "/").replace(/\/$/, "")}${PREVIEW_PATH}`;
	let pathname = "";

	if (trimmed.startsWith("/")) {
		pathname = trimmed.split(/[?#]/)[0];
	} else if (/^https?:\/\//i.test(trimmed) && site) {
		try {
			const parsed = new URL(trimmed);
			const siteOrigin = new URL(site).origin;
			if (parsed.origin !== siteOrigin) return null;
			pathname = parsed.pathname;
		} catch {
			return null;
		}
	} else {
		return null;
	}

	if (!pathname.startsWith(previewPrefix)) return null;
	const filename = pathname.slice(previewPrefix.length);
	return PREVIEW_FILENAME_PATTERN.test(filename) ? filename : null;
}

export function collectHtmlPreviewFilenames(
	html,
	{ base = resolvedPreviewBase, site } = {},
) {
	if (typeof html !== "string" || !html.includes(PREVIEW_PATH)) return [];

	const used = new Set();
	const root = parse(html);

	for (const element of root.querySelectorAll("img[src], source[src]")) {
		const filename = extractLocalPreviewFilename(element.getAttribute("src"), {
			base,
			site,
		});
		if (filename) used.add(filename);
	}

	for (const element of root.querySelectorAll("img[srcset], source[srcset]")) {
		const srcset = element.getAttribute("srcset") || "";
		for (const candidate of srcset.split(",")) {
			const [candidateUrl] = candidate.trim().split(/\s+/);
			const filename = extractLocalPreviewFilename(candidateUrl, {
				base,
				site,
			});
			if (filename) used.add(filename);
		}
	}

	return [...used];
}

export function collectXmlFeedPreviewFilenames(
	xml,
	{ base = resolvedPreviewBase, site } = {},
) {
	if (typeof xml !== "string" || !xml.includes(PREVIEW_PATH)) return [];

	let parsed;
	try {
		parsed = xmlFeedParser.parse(xml);
	} catch {
		return [];
	}

	const htmlPayloads = [];
	for (const item of toArray(parsed?.rss?.channel?.item)) {
		if (typeof item?.["content:encoded"] === "string") {
			htmlPayloads.push(item["content:encoded"]);
		}
		if (typeof item?.description === "string") {
			htmlPayloads.push(item.description);
		}
	}
	for (const entry of toArray(parsed?.feed?.entry)) {
		if (typeof entry?.content === "string") {
			htmlPayloads.push(entry.content);
		}
		if (typeof entry?.summary === "string") {
			htmlPayloads.push(entry.summary);
		}
	}

	const used = new Set();
	for (const payload of htmlPayloads) {
		for (const filename of collectHtmlPreviewFilenames(payload, {
			base,
			site,
		})) {
			used.add(filename);
		}
	}

	return [...used];
}

export async function invalidateStalePreviewDataStore(
	dataStorePath,
	{ base = resolvedPreviewBase, previewDir = previewDirectory, site } = {},
) {
	if (!dataStorePath || !existsSync(dataStorePath)) return false;

	let raw = "";
	try {
		raw = await readFile(dataStorePath, "utf8");
	} catch {
		return false;
	}
	if (!raw.includes(PREVIEW_PATH)) return false;

	let entries;
	try {
		entries = JSON.parse(raw);
	} catch {
		return false;
	}
	if (!Array.isArray(entries)) return false;

	const referenced = new Set();
	for (const item of entries) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		if (!("rendered" in item)) continue;

		const renderedObj =
			typeof item.rendered === "number"
				? entries[item.rendered]
				: item.rendered;
		const html =
			typeof renderedObj?.html === "number"
				? entries[renderedObj.html]
				: renderedObj?.html;
		if (typeof html !== "string" || !html.includes(PREVIEW_PATH)) continue;

		for (const filename of collectHtmlPreviewFilenames(html, { base, site })) {
			referenced.add(filename);
		}
	}

	for (const filename of referenced) {
		if (!existsSync(path.join(previewDir, filename))) {
			await unlink(dataStorePath).catch(() => {});
			return true;
		}
	}

	return false;
}

function toArray(value) {
	if (!value) return [];
	return Array.isArray(value) ? value : [value];
}

export function imagePreviews() {
	let base = "/";
	let site;
	return {
		name: "mizuki-image-previews",
		hooks: {
			"astro:config:done": async ({ config }) => {
				base = config.base;
				site = config.site;
				resolvedPreviewBase = config.base;
				hasResolvedPreviewBase = true;

				const candidateStores = new Set([
					config.cacheDir
						? fileURLToPath(new URL("data-store.json", config.cacheDir))
						: path.resolve("node_modules/.astro/data-store.json"),
					config.root
						? fileURLToPath(new URL(".astro/data-store.json", config.root))
						: path.resolve(".astro/data-store.json"),
				]);
				for (const storePath of candidateStores) {
					await invalidateStalePreviewDataStore(storePath, {
						base,
						previewDir: previewDirectory,
						site,
					});
				}
			},
			"astro:server:setup": ({ server }) => {
				server.middlewares.use(
					`${base.replace(/\/$/, "")}${PREVIEW_PATH}`,
					async (req, res, next) => {
						const filename = req.url?.split("?")[0].replace(/^\//, "");
						if (!PREVIEW_FILENAME_PATTERN.test(filename ?? "")) return next();
						try {
							const data = await readFile(
								path.join(previewDirectory, filename),
							);
							res.setHeader("Content-Type", "image/jpeg");
							res.setHeader(
								"Cache-Control",
								"public, max-age=31536000, immutable",
							);
							res.end(data);
						} catch {
							next();
						}
					},
				);
			},
			// Previews are created while pages render, after Astro copies public/.
			"astro:build:done": async ({ dir }) => {
				const output = fileURLToPath(dir);
				const used = new Set();
				for (const file of await glob(["**/*.html", "**/*.xml"], {
					cwd: output,
					absolute: true,
				})) {
					const content = await readFile(file, "utf8");
					const filenames = file.endsWith(".xml")
						? collectXmlFeedPreviewFilenames(content, { base, site })
						: collectHtmlPreviewFilenames(content, { base, site });
					for (const filename of filenames) {
						used.add(filename);
					}
				}
				// Never publish cached images belonging to removed or hidden content.
				if (used.size) {
					const destination = path.join(output, PREVIEW_PATH.slice(1));
					let directoryCreated = false;
					for (const filename of used) {
						const sourcePath = path.join(previewDirectory, filename);
						if (!existsSync(sourcePath)) {
							console.warn(
								`[image-preview] Skipping missing cached preview: ${filename}`,
							);
							continue;
						}
						if (!directoryCreated) {
							await mkdir(destination, { recursive: true });
							directoryCreated = true;
						}
						await copyFile(sourcePath, path.join(destination, filename));
					}
				}
			},
		},
	};
}

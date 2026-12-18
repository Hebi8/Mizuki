import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "node-html-parser";
import sharp from "sharp";
import { visit } from "unist-util-visit";
import {
	getPreviewBase,
	PREVIEW_PATH,
	previewDirectory,
} from "../utils/image-preview.mjs";
import {
	createChannelResource,
	createPostResource,
	extractTelegramProfileHandle,
	getReadableTelegramText,
	isBoilerplateTelegramDescription,
	normalizeTelegramResourceUrl,
	parseTelegramResourceUrl,
} from "./telegram-card-utils.mjs";

const TELEGRAM_DIRECTIVE_NAMES = new Set(["telegram", "tg"]);
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_HTML_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const AVATAR_MAX_DIMENSION = 256;
const MEDIA_MAX_DIMENSION = 800;
const MAX_TELEGRAM_REDIRECTS = 3;
const MAX_IMAGE_REDIRECTS = 2;
const MAX_CONCURRENT_TELEGRAM_CARDS = 2;
const MAX_CACHE_ENTRIES = 256;
const SUCCESS_CACHE_TTL_MS = 60 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 30 * 1000;
const DEFAULT_USER_AGENT =
	"MizukiTelegramCard/1.0 (+https://github.com/LyraVoid/Mizuki)";

const telegramMetadataCache = new Map();
const telegramImageCache = new Map();
const warnedTelegramFailures = new Set();
const cardFetchQueue = [];
let activeCardFetches = 0;

export function resolveTelegramFetchEnabled(options = {}) {
	if (options.fetch !== undefined) {
		return Boolean(options.fetch);
	}

	for (const key of [
		"TELEGRAM_CARD_FETCH_METADATA",
		"SITE_CARD_FETCH_METADATA",
	]) {
		const envValue = process.env[key];
		if (envValue !== undefined) {
			return ["1", "true", "yes", "on"].includes(envValue.toLowerCase());
		}
	}

	return process.env.CI !== "true" && process.env.GITHUB_ACTIONS !== "true";
}

export function remarkTelegramMetadata(options = {}) {
	const timeoutMs = getTimeoutMs(options.timeoutMs);
	const htmlMaxBytes = options.maxBytes ?? DEFAULT_HTML_MAX_BYTES;
	const imageMaxBytes = options.imageMaxBytes ?? DEFAULT_IMAGE_MAX_BYTES;
	const shouldWarn = options.warn ?? true;
	const shouldFetch = resolveTelegramFetchEnabled(options);
	const shouldCacheImages = options.cacheImages ?? true;
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const cacheDir = options.cacheDir
		? path.resolve(options.cacheDir)
		: previewDirectory;
	const userAgent = getUserAgent(options.userAgent);

	return async (tree, file) => {
		const telegramNodes = [];
		const publicPreviewPath = resolvePublicPreviewPath(
			options.publicPreviewPath,
			options.base ?? getPreviewBase(),
		);
		const inlineImages = Boolean(
			options.inlineImages ?? isEncryptedMarkdownFile(file),
		);

		visit(tree, (node) => {
			if (
				(node.type === "leafDirective" ||
					node.type === "containerDirective" ||
					node.type === "textDirective") &&
				TELEGRAM_DIRECTIVE_NAMES.has(node.name)
			) {
				node.attributes = node.attributes || {};
				if (node.type !== "leafDirective") {
					node.attributes["fetch-status"] = "invalid-directive";
					return;
				}

				telegramNodes.push(node);
			}
		});

		await Promise.all(
			telegramNodes.map(async (node) => {
				const normalizedUrl = normalizeTelegramResourceUrl(node.attributes.url);
				if (!normalizedUrl) {
					node.attributes["fetch-status"] = "invalid-url";
					return;
				}

				node.attributes.url = normalizedUrl;
				const fallbackMetadata = createFallbackTelegramMetadata(normalizedUrl);

				if (!shouldFetch) {
					applyMetadata(
						node.attributes,
						prepareMetadataForNode(
							{ ...fallbackMetadata, status: "skipped" },
							node.attributes,
						),
					);
					return;
				}

				const imageTargetKey = inlineImages ? "inline" : publicPreviewPath;
				const cacheKey = `${cacheDir}|${imageTargetKey}|${shouldCacheImages ? "1" : "0"}|${normalizedUrl}`;
				const remoteMetadata = await getCachedTelegramMetadata(
					cacheKey,
					normalizedUrl,
					{
						cacheDir,
						fetchImpl,
						htmlMaxBytes,
						imageMaxBytes,
						inlineImages,
						publicPreviewPath,
						shouldCacheImages,
						shouldWarn,
						timeoutMs,
						userAgent,
					},
				);
				const metadata = prepareMetadataForNode(
					mergeTelegramMetadata(fallbackMetadata, remoteMetadata),
					node.attributes,
				);
				const canonicalUrl = normalizeTelegramResourceUrl(metadata.canonical);
				if (canonicalUrl) {
					node.attributes.url = canonicalUrl;
				}

				applyMetadata(node.attributes, metadata);

				if (shouldWarn && metadata.status === "error") {
					warnFailure(normalizedUrl, remoteMetadata.error);
				}
			}),
		);
	};
}

function isEncryptedMarkdownFile(file) {
	const frontmatter = file?.data?.astro?.frontmatter;
	return Boolean(
		frontmatter &&
			(frontmatter.encrypted === true ||
				String(frontmatter.password ?? "").trim() !== ""),
	);
}

function hasCachedAssetOnDisk(assetUrl, cacheDir) {
	if (
		!assetUrl ||
		assetUrl.startsWith("data:") ||
		/^https?:\/\//i.test(assetUrl)
	) {
		return true;
	}
	const filename = path.basename(assetUrl.split(/[?#]/)[0]);
	return Boolean(filename) && existsSync(path.join(cacheDir, filename));
}

function applyMetadata(attributes, metadata) {
	attributes["fetch-status"] = metadata.status;

	if (!hasAttribute(attributes, "kind") && metadata.kind) {
		attributes.kind = metadata.kind;
	}

	if (!hasAttribute(attributes, "title") && metadata.title) {
		attributes.title = metadata.title;
	}

	if (
		!hasAnyAttribute(attributes, ["text", "content", "description", "desc"])
	) {
		if (metadata.kind === "channel") {
			if (metadata.description) {
				attributes.description = metadata.description;
			}
		} else if (metadata.text) {
			attributes.text = metadata.text;
		} else if (metadata.description) {
			attributes.description = metadata.description;
		}
	}

	if (!hasAttribute(attributes, "stats") && metadata.stats) {
		attributes.stats = metadata.stats;
	}

	if (
		metadata.kind === "channel" &&
		!hasAnyAttribute(attributes, ["avatar", "image"]) &&
		metadata.avatar
	) {
		attributes.avatar = metadata.avatar;
	}

	if (
		metadata.kind === "post" &&
		!hasAttribute(attributes, "image") &&
		metadata.image
	) {
		attributes.image = metadata.image;
	}

	if (!hasAttribute(attributes, "author") && metadata.author) {
		attributes.author = metadata.author;
	}

	if (!hasAttribute(attributes, "handle") && metadata.handle) {
		attributes.handle = metadata.handle;
	}

	if (!hasAttribute(attributes, "date") && metadata.date) {
		attributes.date = metadata.date;
	}

	if (!hasAttribute(attributes, "canonical") && metadata.canonical) {
		attributes.canonical = metadata.canonical;
	}
}

function prepareMetadataForNode(metadata, attributes) {
	const hasManualMetadata = hasAnyAttribute(attributes, [
		"title",
		"text",
		"content",
		"description",
		"desc",
		"stats",
		"avatar",
		"image",
	]);
	const status =
		metadata.status === "error" && hasManualMetadata
			? "manual"
			: metadata.status;
	const requestedKind = cleanText(attributes.kind).toLowerCase();
	const kind = ["channel", "post"].includes(requestedKind)
		? requestedKind
		: metadata.kind;

	return {
		...metadata,
		kind,
		status,
	};
}

function mergeTelegramMetadata(fallbackMetadata, metadata) {
	if (metadata.status === "error") {
		return {
			...fallbackMetadata,
			error: metadata.error,
			status: "error",
		};
	}

	return {
		...fallbackMetadata,
		...metadata,
		author: metadata.author || fallbackMetadata.author,
		avatar: metadata.avatar || "",
		canonical: metadata.canonical || fallbackMetadata.canonical,
		date: metadata.date || "",
		description: metadata.description || "",
		handle: metadata.handle || fallbackMetadata.handle,
		image: metadata.image || "",
		kind: metadata.kind || fallbackMetadata.kind,
		stats: metadata.stats || "",
		text:
			metadata.kind === "channel" ? "" : metadata.text || fallbackMetadata.text,
		title: metadata.title || fallbackMetadata.title,
	};
}

async function getCachedTelegramMetadata(cacheKey, url, options) {
	const now = Date.now();
	const cached = telegramMetadataCache.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		const resolved = await cached.promise;
		if (
			options.inlineImages ||
			!options.shouldCacheImages ||
			(hasCachedAssetOnDisk(resolved?.avatar, options.cacheDir) &&
				hasCachedAssetOnDisk(resolved?.image, options.cacheDir))
		) {
			return resolved;
		}
		const latest = telegramMetadataCache.get(cacheKey);
		if (latest && latest !== cached) {
			return getCachedTelegramMetadata(cacheKey, url, options);
		}
		if (latest === cached) {
			telegramMetadataCache.delete(cacheKey);
		}
	} else if (cached && telegramMetadataCache.get(cacheKey) === cached) {
		telegramMetadataCache.delete(cacheKey);
	}

	const entry = {
		expiresAt: Number.POSITIVE_INFINITY,
		promise: null,
	};
	entry.promise = withTelegramCardSlot(() =>
		fetchTelegramMetadata(url, options),
	).catch((error) => ({
		status: "error",
		error: formatError(error),
	}));
	telegramMetadataCache.set(cacheKey, entry);
	pruneCache(telegramMetadataCache);

	void entry.promise.then((metadata) => {
		entry.expiresAt =
			Date.now() +
			(metadata.cacheTtlMs ??
				(metadata.status === "ok"
					? SUCCESS_CACHE_TTL_MS
					: FAILURE_CACHE_TTL_MS));
	});

	return entry.promise;
}

function pruneCache(map) {
	while (map.size > MAX_CACHE_ENTRIES) {
		const oldestKey = map.keys().next().value;
		map.delete(oldestKey);
	}
}

async function fetchTelegramMetadata(
	url,
	{
		cacheDir,
		fetchImpl,
		htmlMaxBytes,
		imageMaxBytes,
		inlineImages,
		publicPreviewPath,
		shouldCacheImages,
		shouldWarn,
		timeoutMs,
		userAgent,
	},
) {
	if (typeof fetchImpl !== "function") {
		return { status: "error", error: "fetch is not available" };
	}

	const resource = parseTelegramResourceUrl(url);
	if (!resource) {
		return { status: "error", error: "invalid Telegram resource URL" };
	}

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	timeout.unref?.();

	try {
		const extracted =
			resource.kind === "post"
				? await fetchTelegramPostMetadata(resource, {
						fetchImpl,
						maxBytes: htmlMaxBytes,
						signal: controller.signal,
						userAgent,
					})
				: await fetchTelegramChannelMetadata(resource, {
						fetchImpl,
						maxBytes: htmlMaxBytes,
						signal: controller.signal,
						userAgent,
					});

		let hadImageFailure = false;
		let avatar = "";
		let image = "";

		if (extracted.remoteAvatarUrl) {
			if (shouldCacheImages) {
				avatar = await localizeTelegramImage(extracted.remoteAvatarUrl, {
					cacheDir,
					fetchImpl,
					inlineImages,
					maxBytes: imageMaxBytes,
					maxDimension: AVATAR_MAX_DIMENSION,
					publicPreviewPath,
					shouldWarn,
					signal: controller.signal,
					userAgent,
				});
				if (!avatar) {
					hadImageFailure = true;
				}
			} else if (!inlineImages) {
				avatar = extracted.remoteAvatarUrl;
			}
		}

		if (extracted.remoteImageUrl) {
			if (shouldCacheImages) {
				image = await localizeTelegramImage(extracted.remoteImageUrl, {
					cacheDir,
					fetchImpl,
					inlineImages,
					maxBytes: imageMaxBytes,
					maxDimension: MEDIA_MAX_DIMENSION,
					publicPreviewPath,
					shouldWarn,
					signal: controller.signal,
					userAgent,
				});
				if (!image) {
					hadImageFailure = true;
				}
			} else if (!inlineImages) {
				image = extracted.remoteImageUrl;
			}
		}

		return {
			...extracted,
			avatar,
			cacheTtlMs: hadImageFailure ? FAILURE_CACHE_TTL_MS : SUCCESS_CACHE_TTL_MS,
			image,
			status: "ok",
		};
	} catch (error) {
		return {
			status: "error",
			error:
				error?.name === "AbortError"
					? `timeout after ${timeoutMs}ms`
					: formatError(error),
		};
	} finally {
		clearTimeout(timeout);
	}
}

async function fetchTelegramChannelMetadata(
	resource,
	{ fetchImpl, maxBytes, signal, userAgent },
) {
	let currentUrl = resource.previewUrl;

	for (
		let redirectCount = 0;
		redirectCount <= MAX_TELEGRAM_REDIRECTS;
		redirectCount++
	) {
		const response = await fetchImpl(currentUrl, {
			headers: {
				accept: "text/html,application/xhtml+xml",
				"user-agent": userAgent,
			},
			redirect: "manual",
			signal,
		});

		if (isRedirectResponse(response)) {
			if (redirectCount === MAX_TELEGRAM_REDIRECTS) {
				throw new Error("too many Telegram redirects");
			}

			const location = response.headers.get("location");
			const nextUrl = location ? new URL(location, currentUrl).href : "";
			const redirected = parseTelegramResourceUrl(nextUrl);
			if (
				redirected?.kind !== "channel" ||
				redirected.handle.toLowerCase() !== resource.handle.toLowerCase()
			) {
				throw new Error("Telegram redirected outside the requested channel");
			}

			const parsedNextUrl = new URL(nextUrl);
			currentUrl =
				parsedNextUrl.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ===
				"s"
					? redirected.previewUrl
					: redirected.pageUrl;
			continue;
		}

		if (!response.ok) {
			throw new Error(`Telegram HTTP ${response.status}`);
		}
		assertContentType(response, "text/html", "Telegram channel page");

		const html = await readLimitedText(response, maxBytes);
		return extractChannelMetadata(html, resource, currentUrl);
	}

	throw new Error("Telegram channel metadata request failed");
}

async function fetchTelegramPostMetadata(
	resource,
	{ fetchImpl, maxBytes, signal, userAgent },
) {
	let currentUrl = resource.embedUrl;

	for (
		let redirectCount = 0;
		redirectCount <= MAX_TELEGRAM_REDIRECTS;
		redirectCount++
	) {
		const response = await fetchImpl(currentUrl, {
			headers: {
				accept: "text/html,application/xhtml+xml",
				"user-agent": userAgent,
			},
			redirect: "manual",
			signal,
		});

		if (isRedirectResponse(response)) {
			if (redirectCount === MAX_TELEGRAM_REDIRECTS) {
				throw new Error("too many Telegram redirects");
			}

			const location = response.headers.get("location");
			const nextUrl = location ? new URL(location, currentUrl).href : "";
			const redirected = parseTelegramResourceUrl(nextUrl);
			if (
				redirected?.kind !== "post" ||
				redirected.handle.toLowerCase() !== resource.handle.toLowerCase() ||
				redirected.id !== resource.id
			) {
				throw new Error("Telegram redirected outside the requested post");
			}

			currentUrl = redirected.embedUrl;
			continue;
		}

		if (!response.ok) {
			throw new Error(`Telegram HTTP ${response.status}`);
		}
		assertContentType(response, "text/html", "Telegram post embed");

		const html = await readLimitedText(response, maxBytes);
		return extractPostMetadata(html, resource, currentUrl);
	}

	throw new Error("Telegram post metadata request failed");
}

function extractChannelMetadata(html, resource, baseUrl) {
	const root = parse(html);
	const channelInfo = root.querySelector(".tgme_channel_info");

	if (channelInfo) {
		const title = cleanText(
			channelInfo.querySelector(".tgme_channel_info_header_title")?.textContent,
		);
		if (!title) {
			throw new Error("Telegram channel preview did not expose a title");
		}

		const usernameText = cleanText(
			channelInfo.querySelector(".tgme_channel_info_header_username")
				?.textContent,
		);
		const extractedHandle = extractTelegramProfileHandle(usernameText);
		if (
			extractedHandle &&
			extractedHandle.toLowerCase() !== resource.handle.toLowerCase()
		) {
			throw new Error("Telegram channel preview returned a different channel");
		}

		const handle = extractedHandle || resource.handle;
		const canonicalResource = createChannelResource(handle);
		const rawDescription = extractMultilineText(
			channelInfo.querySelector(".tgme_channel_info_description"),
		);
		const description = isBoilerplateTelegramDescription(rawDescription)
			? ""
			: rawDescription;
		const counters = channelInfo
			.querySelectorAll(
				".tgme_channel_info_counters .tgme_channel_info_counter",
			)
			.map((counter) => cleanText(counter.textContent))
			.filter(Boolean);
		const stats = counters.join(" · ");
		const remoteAvatarUrl = resolveTrustedTelegramImage(
			channelInfo
				.querySelector(".tgme_channel_info_header .tgme_page_photo_image img")
				?.getAttribute("src"),
			baseUrl,
		);

		return {
			author: title,
			canonical: canonicalResource.url,
			description,
			handle,
			kind: "channel",
			remoteAvatarUrl,
			remoteImageUrl: "",
			stats,
			text: "",
			title,
		};
	}

	const title = cleanText(root.querySelector(".tgme_page_title")?.textContent);
	const extra = cleanText(root.querySelector(".tgme_page_extra")?.textContent);
	if (!title || !/\bsubscribers?\b/i.test(extra)) {
		throw new Error("Telegram resource is not an active public channel");
	}

	const rawDescription = extractMultilineText(
		root.querySelector(".tgme_page_description"),
	);
	const description = isBoilerplateTelegramDescription(rawDescription)
		? ""
		: rawDescription;
	const avatarImg =
		root.querySelector("img.tgme_page_photo_image") ||
		root.querySelector(".tgme_page_photo img");
	const remoteAvatarUrl = resolveTrustedTelegramImage(
		avatarImg?.getAttribute("src"),
		baseUrl,
	);
	const canonicalResource = createChannelResource(resource.handle);

	return {
		author: title,
		canonical: canonicalResource.url,
		description,
		handle: resource.handle,
		kind: "channel",
		remoteAvatarUrl,
		remoteImageUrl: "",
		stats: extra,
		text: "",
		title,
	};
}

function extractPostMetadata(html, resource, baseUrl) {
	const root = parse(html);
	const message = root.querySelector(".tgme_widget_message");
	if (!message) {
		throw new Error("Telegram post embed did not expose a message widget");
	}

	const classes = (message.getAttribute("class") || "")
		.split(/\s+/)
		.filter(Boolean);
	const errorText = cleanText(
		message.querySelector(".tgme_widget_message_error")?.textContent,
	);
	if (classes.includes("err_message") || errorText) {
		throw new Error(errorText || "Telegram post is unavailable");
	}

	const dataPost = cleanText(message.getAttribute("data-post"));
	let dataPostHandle = "";
	if (dataPost) {
		const [postHandle, postId, ...rest] = dataPost.split("/");
		if (
			rest.length > 0 ||
			!postHandle ||
			postHandle.toLowerCase() !== resource.handle.toLowerCase() ||
			postId !== resource.id
		) {
			throw new Error("Telegram post embed returned a different post");
		}
		dataPostHandle = postHandle;
	}

	const ownerLink = message.querySelector(".tgme_widget_message_owner_name");
	const author = cleanText(ownerLink?.textContent) || resource.handle;
	const ownerHandle = extractTelegramProfileHandle(
		ownerLink?.getAttribute("href"),
	);
	const handle =
		(ownerHandle && ownerHandle.toLowerCase() === resource.handle.toLowerCase()
			? ownerHandle
			: "") ||
		dataPostHandle ||
		resource.handle;
	const canonicalResource = createPostResource(handle, resource.id);
	const rawDatetime = cleanText(
		message
			.querySelector(".tgme_widget_message_footer time[datetime]")
			?.getAttribute("datetime") ||
			message.querySelector("time[datetime]")?.getAttribute("datetime"),
	);
	const date = normalizeIsoDate(rawDatetime);

	// Exclude replied-to message context before reading post text and media.
	for (const replyNode of message.querySelectorAll(
		".tgme_widget_message_reply",
	)) {
		replyNode.remove();
	}

	const primaryText = extractMultilineText(
		message.querySelector(".js-message_text") ||
			message.querySelector(".tgme_widget_message_text"),
	);
	const secondaryText =
		cleanText(
			message.querySelector(".tgme_widget_message_document_title")?.textContent,
		) ||
		cleanText(
			message.querySelector(".tgme_widget_message_poll_question")?.textContent,
		) ||
		[
			cleanText(
				message.querySelector(
					".tgme_widget_message_link_preview .link_preview_title",
				)?.textContent,
			),
			cleanText(
				message.querySelector(
					".tgme_widget_message_link_preview .link_preview_description",
				)?.textContent,
			),
		]
			.filter(Boolean)
			.join(" — ");
	const remoteImageUrl =
		extractBackgroundImageUrl(
			message.querySelector(".tgme_widget_message_photo_wrap"),
			baseUrl,
		) ||
		extractBackgroundImageUrl(
			message.querySelector(".tgme_widget_message_video_thumb"),
			baseUrl,
		) ||
		extractBackgroundImageUrl(
			message.querySelector(
				".tgme_widget_message_link_preview .link_preview_image",
			),
			baseUrl,
		) ||
		resolveTrustedTelegramImage(
			message
				.querySelector(".tgme_widget_message_video_player img")
				?.getAttribute("src"),
			baseUrl,
		);
	const text =
		primaryText ||
		secondaryText ||
		getReadableTelegramText(canonicalResource.url);

	return {
		author,
		canonical: canonicalResource.url,
		date,
		description: "",
		handle,
		kind: "post",
		remoteAvatarUrl: "",
		remoteImageUrl,
		stats: "",
		text,
		title: "",
	};
}

async function localizeTelegramImage(
	remoteUrl,
	{
		cacheDir,
		fetchImpl,
		inlineImages,
		maxBytes,
		maxDimension,
		publicPreviewPath,
		shouldWarn,
		signal,
		userAgent,
	},
) {
	const targetKey = inlineImages ? "inline" : publicPreviewPath;
	const cacheKey = `${cacheDir}|${targetKey}|${maxDimension}|${remoteUrl}`;
	const existing = telegramImageCache.get(cacheKey);
	if (existing) {
		const resolved = await existing;
		if (inlineImages || hasCachedAssetOnDisk(resolved, cacheDir)) {
			return resolved;
		}
		const latest = telegramImageCache.get(cacheKey);
		if (latest && latest !== existing) {
			return localizeTelegramImage(remoteUrl, {
				cacheDir,
				fetchImpl,
				inlineImages,
				maxBytes,
				maxDimension,
				publicPreviewPath,
				shouldWarn,
				signal,
				userAgent,
			});
		}
		if (latest === existing) {
			telegramImageCache.delete(cacheKey);
		}
	}

	const promise = downloadAndCacheTelegramImage(remoteUrl, {
		cacheDir,
		fetchImpl,
		inlineImages,
		maxBytes,
		maxDimension,
		publicPreviewPath,
		signal,
		userAgent,
	}).catch((error) => {
		if (telegramImageCache.get(cacheKey) === promise) {
			telegramImageCache.delete(cacheKey);
		}
		if (shouldWarn) {
			warnFailure(remoteUrl, error);
		}
		return "";
	});

	telegramImageCache.set(cacheKey, promise);
	pruneCache(telegramImageCache);
	return promise;
}

async function downloadAndCacheTelegramImage(
	remoteUrl,
	{
		cacheDir,
		fetchImpl,
		inlineImages,
		maxBytes,
		maxDimension,
		publicPreviewPath,
		signal,
		userAgent,
	},
) {
	let currentUrl = resolveTrustedTelegramImage(remoteUrl);
	if (!currentUrl) {
		throw new Error("untrusted Telegram image URL");
	}

	let response = null;
	for (
		let redirectCount = 0;
		redirectCount <= MAX_IMAGE_REDIRECTS;
		redirectCount++
	) {
		response = await fetchImpl(currentUrl, {
			headers: {
				accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
				"user-agent": userAgent,
			},
			redirect: "manual",
			signal,
		});

		if (isRedirectResponse(response)) {
			if (redirectCount === MAX_IMAGE_REDIRECTS) {
				throw new Error("too many Telegram image redirects");
			}

			const location = response.headers.get("location");
			const nextUrl = resolveTrustedTelegramImage(location, currentUrl);
			if (!nextUrl) {
				throw new Error("Telegram image redirected to an untrusted URL");
			}

			currentUrl = nextUrl;
			continue;
		}

		break;
	}

	if (!response?.ok) {
		throw new Error(`Telegram image HTTP ${response?.status ?? "unknown"}`);
	}
	assertContentType(response, "image/", "Telegram image");

	const inputBuffer = await readLimitedBytes(response, maxBytes);
	if (inputBuffer.byteLength === 0) {
		throw new Error("Telegram image response was empty");
	}

	if (inlineImages) {
		const jpegBuffer = await encodeTelegramPreviewJpeg(
			inputBuffer,
			maxDimension,
		);
		return `data:image/jpeg;base64,${jpegBuffer.toString("base64")}`;
	}

	const hash = createHash("sha256")
		.update(`telegram-card-v1:${maxDimension}:80`)
		.update(inputBuffer)
		.digest("hex")
		.slice(0, 24);
	const filename = `${hash}.jpg`;
	const outputPath = path.join(cacheDir, filename);

	const alreadyExists = await stat(outputPath)
		.then((info) => info.size > 0)
		.catch(() => false);
	if (!alreadyExists) {
		const jpegBuffer = await encodeTelegramPreviewJpeg(
			inputBuffer,
			maxDimension,
		);

		await mkdir(cacheDir, { recursive: true });
		const tempPath = `${outputPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			await writeFile(tempPath, jpegBuffer);
			await rename(tempPath, outputPath);
		} catch (error) {
			await unlink(tempPath).catch(() => {});
			throw error;
		}
	}

	return `${publicPreviewPath}${filename}`;
}

function encodeTelegramPreviewJpeg(inputBuffer, maxDimension) {
	return sharp(inputBuffer, { page: 0, pages: 1 })
		.rotate()
		.resize({
			width: maxDimension,
			height: maxDimension,
			fit: "inside",
			withoutEnlargement: true,
		})
		.flatten({ background: "#ffffff" })
		.jpeg({ quality: 80, progressive: true })
		.toBuffer();
}

function extractBackgroundImageUrl(element, baseUrl) {
	const style = element?.getAttribute("style") || "";
	if (!style) {
		return "";
	}

	const match = style.match(
		/background-image\s*:\s*url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/i,
	);
	const rawUrl = match?.[1] || match?.[2] || match?.[3] || "";
	return resolveTrustedTelegramImage(rawUrl, baseUrl);
}

function resolveTrustedTelegramImage(value, baseUrl) {
	if (!value) {
		return "";
	}

	const trimmed = String(value).trim();
	const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;

	try {
		const url = baseUrl ? new URL(candidate, baseUrl) : new URL(candidate);
		const hostname = url.hostname.toLowerCase();
		const pathname = url.pathname.toLowerCase();
		const isTrustedHost =
			hostname === "t.me" ||
			hostname === "telegram.org" ||
			hostname === "telegram.me" ||
			hostname.endsWith(".telesco.pe") ||
			hostname.endsWith(".telegram.org") ||
			hostname.endsWith(".tg.dev");

		if (
			url.protocol !== "https:" ||
			!isTrustedHost ||
			url.username ||
			url.password ||
			url.port ||
			pathname.includes("/img/emoji/")
		) {
			return "";
		}

		return url.href;
	} catch {
		return "";
	}
}

function extractMultilineText(element) {
	if (!element) {
		return "";
	}

	const html = element.innerHTML.replace(/<br\s*\/?>/gi, "\n");
	const rawText = parse(`<div>${html}</div>`).textContent.replace(
		/\u00a0/g,
		" ",
	);
	const lines = rawText
		.split(/\r?\n/)
		.map((line) => line.replace(/[ \t]+/g, " ").trim());

	return lines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function normalizeIsoDate(value) {
	if (!value) {
		return "";
	}

	const directMatch = value.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s]|$)/);
	if (directMatch) {
		return directMatch[1];
	}

	const timestamp = Date.parse(value);
	return Number.isNaN(timestamp)
		? ""
		: new Date(timestamp).toISOString().slice(0, 10);
}

function resolvePublicPreviewPath(explicitPath, base = "/") {
	if (explicitPath) {
		return `${String(explicitPath).replace(/\/+$/, "")}/`;
	}

	const normalizedBase = String(base || "/").replace(/\/$/, "");
	return `${normalizedBase}${PREVIEW_PATH}`;
}

function getUserAgent(explicitUserAgent) {
	const candidate = cleanText(
		explicitUserAgent ?? process.env.TELEGRAM_CARD_USER_AGENT,
	);
	return candidate || DEFAULT_USER_AGENT;
}

function isRedirectResponse(response) {
	return response.status >= 300 && response.status < 400;
}

function assertContentType(response, expectedType, label) {
	const contentType = response.headers.get("content-type") || "";
	if (!contentType.toLowerCase().includes(expectedType)) {
		throw new Error(`${label} returned unexpected content type`);
	}
}

async function readLimitedText(response, maxBytes) {
	const bytes = await readLimitedBytes(response, maxBytes);
	return new TextDecoder().decode(bytes);
}

async function readLimitedBytes(response, maxBytes) {
	const limit = getByteLimit(maxBytes, DEFAULT_HTML_MAX_BYTES);
	const contentLength = Number.parseInt(
		response.headers.get("content-length") || "",
		10,
	);
	if (Number.isFinite(contentLength) && contentLength > limit) {
		throw new Error(`response exceeded ${limit} bytes`);
	}

	if (!response.body?.getReader) {
		const arrayBuffer = await response.arrayBuffer();
		if (arrayBuffer.byteLength > limit) {
			throw new Error(`response exceeded ${limit} bytes`);
		}
		return Buffer.from(arrayBuffer);
	}

	const reader = response.body.getReader();
	const chunks = [];
	let receivedBytes = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}

		receivedBytes += value.byteLength;
		if (receivedBytes > limit) {
			await reader.cancel();
			throw new Error(`response exceeded ${limit} bytes`);
		}
		chunks.push(Buffer.from(value));
	}

	return Buffer.concat(chunks, receivedBytes);
}

function getByteLimit(value, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function withTelegramCardSlot(task) {
	await acquireTelegramCardSlot();
	try {
		return await task();
	} finally {
		releaseTelegramCardSlot();
	}
}

function acquireTelegramCardSlot() {
	if (activeCardFetches < MAX_CONCURRENT_TELEGRAM_CARDS) {
		activeCardFetches += 1;
		return Promise.resolve();
	}

	return new Promise((resolve) => cardFetchQueue.push(resolve));
}

function releaseTelegramCardSlot() {
	const next = cardFetchQueue.shift();
	if (next) {
		next();
		return;
	}

	activeCardFetches -= 1;
}

function createFallbackTelegramMetadata(url) {
	const resource = parseTelegramResourceUrl(url);
	const normalizedUrl = resource?.url || url;
	const kind = resource?.kind || "channel";
	const handle = resource?.handle || "";

	return {
		status: "fallback",
		author: handle,
		canonical: normalizedUrl,
		handle,
		kind,
		text: kind === "post" ? getReadableTelegramText(normalizedUrl) : "",
		title: kind === "channel" ? `@${handle}` : "",
	};
}

function getTimeoutMs(optionValue) {
	const rawValue =
		optionValue ??
		process.env.TELEGRAM_CARD_FETCH_TIMEOUT_MS ??
		process.env.SITE_CARD_FETCH_TIMEOUT_MS;
	const timeoutMs = Number.parseInt(rawValue, 10);
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return DEFAULT_TIMEOUT_MS;
	}

	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, timeoutMs));
}

function hasAnyAttribute(attributes, keys) {
	return keys.some((key) => hasAttribute(attributes, key));
}

function hasAttribute(attributes, key) {
	const value = attributes[key];
	return value !== undefined && value !== null && String(value).trim() !== "";
}

function warnFailure(target, error) {
	if (warnedTelegramFailures.has(target)) {
		return;
	}

	warnedTelegramFailures.add(target);
	console.warn(
		`[telegram-card] Failed to fetch metadata for ${target}: ${formatError(error)}`,
	);
}

function formatError(error) {
	const messages = [
		error?.message,
		error?.cause?.message,
		error?.code,
		error?.cause?.code,
	]
		.filter(Boolean)
		.map(String);

	return [...new Set(messages)].join("; ") || String(error);
}

function cleanText(value) {
	return value ? String(value).replace(/\s+/g, " ").trim() : "";
}

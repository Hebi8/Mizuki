const TELEGRAM_HOSTNAMES = new Set(["t.me", "telegram.me", "telegram.dog"]);
const RESERVED_SEGMENTS = new Set([
	"addemoji",
	"addlist",
	"addstickers",
	"addtheme",
	"bg",
	"boost",
	"c",
	"contact",
	"giftcode",
	"iv",
	"joinchat",
	"login",
	"nft",
	"proxy",
	"s",
	"setlanguage",
	"share",
	"socks",
]);
const DISALLOWED_CHANNEL_QUERY_KEYS = new Set([
	"boost",
	"domain",
	"game",
	"livestream",
	"phone",
	"start",
	"startapp",
	"startgroup",
	"text",
	"videochat",
	"voicechat",
]);
const DISALLOWED_POST_QUERY_KEYS = new Set(["comment", "thread"]);
const TELEGRAM_HANDLE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{2,31}$/;
const TELEGRAM_POST_ID_PATTERN = /^[1-9]\d{0,14}$/;

export function parseTelegramResourceUrl(value) {
	const url = parseTelegramUrl(value);
	if (!url) {
		return null;
	}

	const rawSegments = url.pathname.split("/").filter(Boolean);
	if (rawSegments.length === 0) {
		return null;
	}

	const segments =
		rawSegments[0].toLowerCase() === "s" ? rawSegments.slice(1) : rawSegments;
	if (segments.length !== 1 && segments.length !== 2) {
		return null;
	}

	const [handle, postId] = segments;
	if (!isValidTelegramHandle(handle)) {
		return null;
	}

	if (segments.length === 1) {
		if (hasAnyQueryKey(url.searchParams, DISALLOWED_CHANNEL_QUERY_KEYS)) {
			return null;
		}

		return createChannelResource(handle);
	}

	if (
		!TELEGRAM_POST_ID_PATTERN.test(postId || "") ||
		hasAnyQueryKey(url.searchParams, DISALLOWED_POST_QUERY_KEYS)
	) {
		return null;
	}

	return createPostResource(handle, postId);
}

export function normalizeTelegramResourceUrl(value) {
	return parseTelegramResourceUrl(value)?.url || "";
}

export function getTelegramResourceKind(value) {
	return parseTelegramResourceUrl(value)?.kind || "channel";
}

export function extractTelegramHandle(value) {
	return parseTelegramResourceUrl(value)?.handle || "";
}

export function getReadableTelegramText(value) {
	const resource = parseTelegramResourceUrl(value);
	if (!resource) {
		return "";
	}

	return resource.kind === "post"
		? `Telegram post @${resource.handle}/${resource.id}`
		: `Telegram channel @${resource.handle}`;
}

export function extractTelegramProfileHandle(value) {
	const cleaned = cleanText(value).replace(/^@/, "");
	if (isValidTelegramHandle(cleaned)) {
		return cleaned;
	}

	const resource = parseTelegramResourceUrl(cleaned);
	return resource?.kind === "channel" ? resource.handle : "";
}

export function normalizeTelegramAuthor(value) {
	const cleaned = cleanText(value);
	if (!cleaned) {
		return "";
	}

	if (/^[a-z][a-z\d+.-]*:\/\//i.test(cleaned)) {
		return extractTelegramProfileHandle(cleaned);
	}

	if (cleaned.startsWith("@")) {
		const handle = extractTelegramProfileHandle(cleaned);
		return handle || cleaned.slice(1);
	}

	return cleaned;
}

export function isBoilerplateTelegramDescription(value) {
	const cleaned = cleanText(value);
	if (!cleaned) {
		return false;
	}

	return (
		/^You can view and join @[a-zA-Z0-9_]+ right away\.?$/i.test(cleaned) ||
		/^You can contact @[a-zA-Z0-9_]+ right away\.?$/i.test(cleaned) ||
		/^If you have Telegram, you can view and join\b[\s\S]*?\bright away\.?$/i.test(
			cleaned,
		) ||
		/^If you have Telegram, you can contact @[a-zA-Z0-9_]+ right away\.?$/i.test(
			cleaned,
		)
	);
}

export function createChannelResource(handle) {
	return {
		handle,
		id: "",
		kind: "channel",
		pageUrl: `https://t.me/${handle}`,
		previewUrl: `https://t.me/s/${handle}`,
		url: `https://t.me/${handle}`,
	};
}

export function createPostResource(handle, id) {
	return {
		embedUrl: `https://t.me/${handle}/${id}?embed=1&mode=tme`,
		handle,
		id,
		kind: "post",
		url: `https://t.me/${handle}/${id}`,
	};
}

function isValidTelegramHandle(value) {
	return (
		Boolean(value) &&
		TELEGRAM_HANDLE_PATTERN.test(value) &&
		!RESERVED_SEGMENTS.has(value.toLowerCase())
	);
}

function hasAnyQueryKey(searchParams, disallowedKeys) {
	for (const key of searchParams.keys()) {
		if (disallowedKeys.has(key.toLowerCase())) {
			return true;
		}
	}

	return false;
}

function parseTelegramUrl(value) {
	const rawValue = cleanText(value);
	if (!rawValue) {
		return null;
	}

	const candidates = rawValue.startsWith("//")
		? [`https:${rawValue}`]
		: [rawValue, `https://${rawValue}`];

	for (const candidate of candidates) {
		try {
			const url = new URL(candidate);
			const hostname = url.hostname.toLowerCase().replace(/^www\./, "");
			if (
				(url.protocol === "http:" || url.protocol === "https:") &&
				TELEGRAM_HOSTNAMES.has(hostname) &&
				!url.username &&
				!url.password &&
				!url.port
			) {
				return url;
			}
		} catch {
			// Try the next candidate.
		}
	}

	return null;
}

function cleanText(value) {
	return value ? String(value).replace(/\s+/g, " ").trim() : "";
}

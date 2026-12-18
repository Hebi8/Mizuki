/// <reference types="mdast" />
import { h } from "hastscript";
import {
	extractTelegramHandle,
	extractTelegramProfileHandle,
	getReadableTelegramText,
	getTelegramResourceKind,
	isBoilerplateTelegramDescription,
	normalizeTelegramAuthor,
	normalizeTelegramResourceUrl,
} from "./telegram-card-utils.mjs";

export function TelegramCardComponent(properties, children) {
	const fetchStatus = pick(properties, ["fetchStatus", "fetch-status"]);
	if (fetchStatus === "invalid-directive") {
		return createInvalidDirectiveMessage();
	}

	if (Array.isArray(children) && children.length !== 0) {
		return createInvalidDirectiveMessage();
	}

	const url = normalizeTelegramResourceUrl(pick(properties, ["url"]));
	if (!url) {
		return h("div", { class: "hidden" }, [
			'Invalid Telegram URL. ("url" must point to a public Telegram channel or post)',
		]);
	}

	if (fetchStatus === "error") {
		return createFallbackLink(url);
	}

	const kind = normalizeKind(pick(properties, ["kind"]), url);
	const handle =
		cleanHandle(pick(properties, ["handle"])) || extractTelegramHandle(url);

	if (kind === "channel") {
		return renderChannelCard({ fetchStatus, handle, properties, url });
	}

	return renderPostCard({ fetchStatus, handle, properties, url });
}

function renderChannelCard({ fetchStatus, handle, properties, url }) {
	const avatar = sanitizeAssetUrl(pick(properties, ["avatar", "image"]));
	const title =
		pick(properties, ["title"]) ||
		cleanAuthor(pick(properties, ["author"])) ||
		(handle ? `@${handle}` : "Telegram Channel");
	const rawDescription = pick(properties, [
		"description",
		"desc",
		"text",
		"content",
	]);
	const description = isBoilerplateTelegramDescription(rawDescription)
		? ""
		: rawDescription;
	const stats = pick(properties, ["stats"]);
	const className = [
		"card-telegram",
		"no-styling",
		"telegram-channel",
		avatar ? "has-avatar" : "no-avatar",
		fetchStatus === "error" ? "fetch-error" : "",
	]
		.filter(Boolean)
		.join(" ");

	return h(
		"a",
		{
			class: className,
			href: url,
			rel: "nofollow noopener noreferrer",
			target: "_blank",
		},
		[
			avatar ? createChannelAvatar(avatar) : null,
			h(
				"div",
				{ class: "tgc-body" },
				[
					h(
						"div",
						{ class: "tgc-meta" },
						[
							h("span", { class: "tgc-logo", "aria-hidden": "true" }, "TG"),
							handle ? h("span", { class: "tgc-handle" }, `@${handle}`) : null,
							h("span", { class: "tgc-kind" }, "Channel"),
						].filter(Boolean),
					),
					h("div", { class: "tgc-title" }, title),
					description ? h("div", { class: "tgc-text" }, description) : null,
					stats ? h("div", { class: "tgc-stats" }, stats) : null,
					h("div", { class: "tgc-url" }, formatDisplayUrl(url)),
				].filter(Boolean),
			),
		].filter(Boolean),
	);
}

function renderPostCard({ fetchStatus, handle, properties, url }) {
	const title = pick(properties, ["title"]);
	const rawText = pick(properties, ["text", "content", "description", "desc"]);
	const text =
		(isBoilerplateTelegramDescription(rawText) ? "" : rawText) ||
		getReadableTelegramText(url);
	const image = sanitizeAssetUrl(pick(properties, ["image"]));
	const author = cleanAuthor(pick(properties, ["author"]));
	const date = cleanDate(pick(properties, ["date"]));
	const className = [
		"card-telegram",
		"no-styling",
		"telegram-post",
		image ? "has-image" : "no-image",
		fetchStatus === "error" ? "fetch-error" : "",
	]
		.filter(Boolean)
		.join(" ");

	return h(
		"a",
		{
			class: className,
			href: url,
			rel: "nofollow noopener noreferrer",
			target: "_blank",
		},
		[
			image ? createPostImage(image) : null,
			h(
				"div",
				{ class: "tgc-body" },
				[
					h(
						"div",
						{ class: "tgc-meta" },
						[
							h("span", { class: "tgc-logo", "aria-hidden": "true" }, "TG"),
							h("span", { class: "tgc-author" }, formatAuthor(author, handle)),
							handle ? h("span", { class: "tgc-handle" }, `@${handle}`) : null,
							h("span", { class: "tgc-kind" }, formatPostKind(date)),
						].filter(Boolean),
					),
					title ? h("div", { class: "tgc-title" }, title) : null,
					text ? h("div", { class: "tgc-text" }, text) : null,
					h("div", { class: "tgc-url" }, formatDisplayUrl(url)),
				].filter(Boolean),
			),
		].filter(Boolean),
	);
}

function createInvalidDirectiveMessage() {
	return h("div", { class: "hidden" }, [
		'Invalid directive. ("telegram" directive must be leaf type "::telegram{url="https://t.me/channel"}")',
	]);
}

function createFallbackLink(url) {
	return h(
		"a",
		{
			href: url,
			rel: "nofollow noopener noreferrer",
			target: "_blank",
		},
		formatDisplayUrl(url),
	);
}

function createChannelAvatar(avatar) {
	return h("div", { class: "tgc-avatar-wrap" }, [
		h("img", {
			alt: "",
			class: "tgc-avatar",
			decoding: "async",
			loading: "lazy",
			src: avatar,
		}),
	]);
}

function createPostImage(image) {
	return h("div", { class: "tgc-media" }, [
		h("img", {
			alt: "",
			class: "tgc-image",
			decoding: "async",
			loading: "lazy",
			src: image,
		}),
	]);
}

function pick(properties, keys) {
	for (const key of keys) {
		const value = properties?.[key];
		if (value !== undefined && value !== null && String(value).trim() !== "") {
			return String(value).trim();
		}
	}

	return "";
}

function normalizeKind(value, url) {
	const kind = value.toLowerCase();
	if (kind === "channel" || kind === "post") {
		return kind;
	}

	return getTelegramResourceKind(url);
}

function sanitizeAssetUrl(value) {
	if (!value) {
		return "";
	}

	const trimmedValue = value.trim();

	if (
		(trimmedValue.startsWith("/") && !trimmedValue.startsWith("//")) ||
		trimmedValue.startsWith("./") ||
		trimmedValue.startsWith("../") ||
		trimmedValue.startsWith("data:image/")
	) {
		return trimmedValue;
	}

	try {
		const url = new URL(trimmedValue);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.href
			: "";
	} catch {
		return "";
	}
}

function formatAuthor(author, handle) {
	return author || handle || "Telegram";
}

function cleanAuthor(value) {
	return normalizeTelegramAuthor(value);
}

function cleanHandle(value) {
	return extractTelegramProfileHandle(value);
}

function cleanDate(value) {
	return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

function formatPostKind(date) {
	return date ? `Post · ${date}` : "Post";
}

function formatDisplayUrl(value) {
	try {
		const url = new URL(value);
		return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return value;
	}
}

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import sharp from "sharp";

import { TelegramCardComponent } from "../src/plugins/rehype-component-telegram-card.mjs";
import {
	remarkTelegramMetadata,
	resolveTelegramFetchEnabled,
} from "../src/plugins/remark-telegram-metadata.mjs";
import {
	isBoilerplateTelegramDescription,
	normalizeTelegramResourceUrl,
	parseTelegramResourceUrl,
} from "../src/plugins/telegram-card-utils.mjs";
import {
	collectHtmlPreviewFilenames,
	collectXmlFeedPreviewFilenames,
	extractLocalPreviewFilename,
	getImagePreview,
	imagePreviews,
	invalidateStalePreviewDataStore,
} from "../src/utils/image-preview.mjs";

const testCacheDir = path.resolve(
	`node_modules/.cache/mizuki-telegram-test-${process.pid}`,
);
let samplePngBytes;

before(async () => {
	samplePngBytes = await sharp({
		create: {
			background: { alpha: 1, b: 220, g: 140, r: 40 },
			channels: 4,
			height: 600,
			width: 900,
		},
	})
		.png()
		.toBuffer();
});

after(async () => {
	await rm(testCacheDir, { force: true, recursive: true });
});

describe("telegram-card-utils", () => {
	it("normalizes public channel and channel post URLs across Telegram domains", () => {
		assert.equal(
			normalizeTelegramResourceUrl("https://t.me/inkks1996"),
			"https://t.me/inkks1996",
		);
		assert.equal(
			normalizeTelegramResourceUrl("https://t.me/s/inkks1996?before=544"),
			"https://t.me/inkks1996",
		);
		assert.equal(
			normalizeTelegramResourceUrl("telegram.me/inkks1996/560?single"),
			"https://t.me/inkks1996/560",
		);
		assert.equal(
			normalizeTelegramResourceUrl("https://www.telegram.dog/s/inkks1996/558"),
			"https://t.me/inkks1996/558",
		);

		const channel = parseTelegramResourceUrl("https://t.me/inkks1996");
		assert.equal(channel?.kind, "channel");
		assert.equal(channel?.previewUrl, "https://t.me/s/inkks1996");

		const post = parseTelegramResourceUrl("https://t.me/inkks1996/560");
		assert.equal(post?.kind, "post");
		assert.equal(post?.embedUrl, "https://t.me/inkks1996/560?embed=1&mode=tme");
	});

	it("rejects private invites, bot deep links, discussion comments, and reserved paths", () => {
		for (const invalid of [
			"https://t.me/+9-Cy-yue1PJiMWY9",
			"https://t.me/joinchat/AAAAAE0",
			"https://t.me/c/123456789/42",
			"https://t.me/share/url?url=https://example.com",
			"https://t.me/addstickers/Animals",
			"https://t.me/SomeBot?start=payload",
			"https://t.me/inkks1996/560?comment=999",
			"https://t.me:8443/inkks1996",
			"https://user:pass@t.me/inkks1996",
			"https://x.com/inkks1996/status/123",
		]) {
			assert.equal(parseTelegramResourceUrl(invalid), null, invalid);
		}
	});

	it("identifies Telegram boilerplate join/contact descriptions", () => {
		assert.equal(
			isBoilerplateTelegramDescription(
				"You can view and join @inkks1996 right away.",
			),
			true,
		);
		assert.equal(
			isBoilerplateTelegramDescription(
				"If you have Telegram, you can view and join inkks的日常记录 right away.",
			),
			true,
		);
		assert.equal(
			isBoilerplateTelegramDescription("Founder/CEO/Owner of Telegram."),
			false,
		);
	});
});

describe("remarkTelegramMetadata & TelegramCardComponent", () => {
	it("extracts public channel metadata and caches the avatar as a local JPEG preview", async () => {
		const avatarRemoteUrl = "https://cdn5.telesco.pe/file/avatar-inkks.jpg";
		const { calls, fetchImpl } = createFetchRouter({
			"https://t.me/s/inkks1996": htmlResponse(`
				<div class="tgme_channel_info">
					<div class="tgme_channel_info_header">
						<i class="tgme_page_photo_image"><img src="${avatarRemoteUrl}"></i>
						<div class="tgme_channel_info_header_title_wrap">
							<div class="tgme_channel_info_header_title"><span>inkks的日常记录</span></div>
							<div class="tgme_channel_info_header_labels"><i class="verified-icon"> ✔</i></div>
						</div>
						<div class="tgme_channel_info_header_username"><a href="https://t.me/inkks1996">@inkks1996</a></div>
					</div>
					<div class="tgme_channel_info_counters">
						<div class="tgme_channel_info_counter"><span class="counter_value">3</span> <span class="counter_type">subscribers</span></div>
						<div class="tgme_channel_info_counter"><span class="counter_value">28</span> <span class="counter_type">photos</span></div>
						<div class="tgme_channel_info_counter"><span class="counter_value">466</span> <span class="counter_type">links</span></div>
					</div>
					<div class="tgme_channel_info_description">You can view and join @inkks1996 right away.</div>
				</div>
			`),
			[avatarRemoteUrl]: imageResponse(samplePngBytes),
		});

		const attributes = await transform(
			{ url: "https://t.me/s/inkks1996" },
			{ fetchImpl },
		);

		assert.equal(attributes["fetch-status"], "ok");
		assert.equal(attributes.kind, "channel");
		assert.equal(attributes.url, "https://t.me/inkks1996");
		assert.equal(attributes.title, "inkks的日常记录");
		assert.equal(attributes.handle, "inkks1996");
		assert.equal(attributes.stats, "3 subscribers · 28 photos · 466 links");
		assert.equal(attributes.description, undefined);
		assert.match(attributes.avatar, /^\/_image-previews\/[a-f0-9]{24}\.jpg$/);
		assert.equal(calls.length, 2);

		const cachedFilename = path.basename(attributes.avatar);
		const cachedFile = path.join(testCacheDir, cachedFilename);
		const fileStat = await stat(cachedFile);
		assert.ok(fileStat.size > 0);
		const meta = await sharp(cachedFile).metadata();
		assert.equal(meta.format, "jpeg");
		assert.ok(meta.width <= 256 && meta.height <= 256);

		const card = TelegramCardComponent(attributes, []);
		assert.equal(card.tagName, "a");
		assert.match(card.properties.className.join(" "), /card-telegram/);
		assert.match(
			card.properties.className.join(" "),
			/telegram-channel has-avatar/,
		);
		assert.equal(card.properties.href, "https://t.me/inkks1996");
		assert.match(collectText(card), /inkks的日常记录/);
		assert.match(collectText(card), /3 subscribers · 28 photos · 466 links/);
		assert.doesNotMatch(collectText(card), /You can view and join/);
	});

	it("follows preview redirect to t.me/<channel> when web preview is disabled and rejects non-channel profiles", async () => {
		const { fetchImpl: validChannelFetch } = createFetchRouter({
			"https://t.me/s/previewoff": redirectResponse("https://t.me/previewoff"),
			"https://t.me/previewoff": htmlResponse(`
				<div class="tgme_page">
					<div class="tgme_page_title"><span>Preview Off Channel</span></div>
					<div class="tgme_page_extra">128 subscribers</div>
					<div class="tgme_page_description">Quiet notes.<br/>Updated weekly.</div>
				</div>
			`),
		});

		const validAttrs = await transform(
			{ url: "https://t.me/previewoff" },
			{ fetchImpl: validChannelFetch },
		);
		assert.equal(validAttrs["fetch-status"], "ok");
		assert.equal(validAttrs.title, "Preview Off Channel");
		assert.equal(validAttrs.stats, "128 subscribers");
		assert.equal(validAttrs.description, "Quiet notes.\nUpdated weekly.");

		const { fetchImpl: missingHandleFetch } = createFetchRouter({
			"https://t.me/s/ghosthandle": redirectResponse(
				"https://t.me/ghosthandle",
			),
			"https://t.me/ghosthandle": htmlResponse(`
				<div class="tgme_page">
					<div class="tgme_page_icon"><i class="tgme_icon_user"></i></div>
					<div class="tgme_page_description">If you have Telegram, you can contact @ghosthandle right away.</div>
				</div>
			`),
		});

		const missingAttrs = await transform(
			{ url: "https://t.me/ghosthandle" },
			{ fetchImpl: missingHandleFetch, warn: false },
		);
		assert.equal(missingAttrs["fetch-status"], "error");
		const fallbackLink = TelegramCardComponent(missingAttrs, []);
		assert.equal(fallbackLink.tagName, "a");
		assert.equal(fallbackLink.properties.className, undefined);
		assert.equal(collectText(fallbackLink), "t.me/ghosthandle");
	});

	it("extracts post text, isolates reply quotes/media, and caches post media previews", async () => {
		const replyThumbUrl = "https://cdn5.telesco.pe/file/reply-must-ignore.jpg";
		const postPhotoUrl = "https://cdn5.telesco.pe/file/post-own-photo.jpg";
		const { fetchImpl } = createFetchRouter({
			"https://t.me/inkks1996/560?embed=1&mode=tme": htmlResponse(`
				<div class="tgme_widget_message js-widget_message" data-post="inkks1996/560">
					<div class="tgme_widget_message_bubble">
						<div class="tgme_widget_message_author"><a class="tgme_widget_message_owner_name" href="https://t.me/inkks1996"><span>inkks的日常记录</span></a></div>
						<a class="tgme_widget_message_reply" href="https://t.me/inkks1996/558">
							<i class="tgme_widget_message_reply_thumb" style="background-image:url('${replyThumbUrl}')"></i>
							<div class="tgme_widget_message_text js-message_reply_text">Quoted reply text that must be excluded</div>
						</a>
						<a class="tgme_widget_message_photo_wrap" href="https://t.me/inkks1996/560" style="width:800px;background-image:url('${postPhotoUrl}')"></a>
						<div class="tgme_widget_message_text js-message_text"><i class="emoji"><b>🤣</b></i><br/><a href="https://share.gemini.google/pD8L4fYDaYI8">https://share.gemini.google/pD8L4fYDaYI8</a></div>
						<div class="tgme_widget_message_footer">
							<a class="tgme_widget_message_date" href="https://t.me/inkks1996/560"><time datetime="2026-12-18T07:56:45+00:00">Dec 18 at 07:56</time></a>
						</div>
					</div>
				</div>
			`),
			[postPhotoUrl]: imageResponse(samplePngBytes),
		});

		const attributes = await transform(
			{ url: "https://t.me/inkks1996/560?single" },
			{ directiveName: "tg", fetchImpl },
		);

		assert.equal(attributes["fetch-status"], "ok");
		assert.equal(attributes.kind, "post");
		assert.equal(attributes.url, "https://t.me/inkks1996/560");
		assert.equal(attributes.author, "inkks的日常记录");
		assert.equal(attributes.handle, "inkks1996");
		assert.equal(attributes.date, "2026-12-18");
		assert.equal(
			attributes.text,
			"🤣\nhttps://share.gemini.google/pD8L4fYDaYI8",
		);
		assert.match(attributes.image, /^\/_image-previews\/[a-f0-9]{24}\.jpg$/);

		const card = TelegramCardComponent(attributes, []);
		assert.match(
			card.properties.className.join(" "),
			/card-telegram no-styling telegram-post has-image/,
		);
		assert.doesNotMatch(collectText(card), /Quoted reply text/);
		assert.match(collectText(card), /Post · 2026-12-18/);
	});

	it("degrades cleanly to a text-only post card when media download fails", async () => {
		const brokenPhotoUrl = "https://cdn5.telesco.pe/file/expired-photo.jpg";
		const { fetchImpl } = createFetchRouter({
			"https://t.me/inkks1996/561?embed=1&mode=tme": htmlResponse(`
				<div class="tgme_widget_message js-widget_message" data-post="inkks1996/561">
					<div class="tgme_widget_message_bubble">
						<div class="tgme_widget_message_author"><a class="tgme_widget_message_owner_name" href="https://t.me/inkks1996"><span>inkks的日常记录</span></a></div>
						<a class="tgme_widget_message_photo_wrap" style="background-image:url('${brokenPhotoUrl}')"></a>
						<div class="tgme_widget_message_text js-message_text">Post text survives CDN image 404</div>
						<div class="tgme_widget_message_footer"><time datetime="2026-12-18T09:00:00+00:00">Dec 18</time></div>
					</div>
				</div>
			`),
			[brokenPhotoUrl]: new Response("Not Found", { status: 404 }),
		});

		const attributes = await transform(
			{ url: "https://t.me/inkks1996/561" },
			{ fetchImpl, warn: false },
		);

		assert.equal(attributes["fetch-status"], "ok");
		assert.equal(attributes.image, undefined);
		const card = TelegramCardComponent(attributes, []);
		assert.match(card.properties.className.join(" "), /telegram-post no-image/);
		assert.match(collectText(card), /Post text survives CDN image 404/);
	});

	it("supports offline skipped mode, manual overrides, and invalid directive guards", async () => {
		const offlineChannel = await transform(
			{ url: "https://t.me/inkks1996" },
			{ fetch: false },
		);
		assert.equal(offlineChannel["fetch-status"], "skipped");
		assert.equal(offlineChannel.kind, "channel");
		assert.equal(offlineChannel.title, "@inkks1996");

		const offlineCard = TelegramCardComponent(offlineChannel, []);
		assert.match(
			offlineCard.properties.className.join(" "),
			/telegram-channel no-avatar/,
		);

		const containerTree = {
			type: "root",
			children: [
				{
					type: "containerDirective",
					name: "telegram",
					attributes: { url: "https://t.me/inkks1996" },
					children: [{ type: "paragraph", children: [] }],
				},
			],
		};
		await remarkTelegramMetadata({ fetch: false })(containerTree);
		assert.equal(
			containerTree.children[0].attributes["fetch-status"],
			"invalid-directive",
		);
		const invalidNode = TelegramCardComponent(
			containerTree.children[0].attributes,
			[],
		);
		assert.deepEqual(invalidNode.properties.className, ["hidden"]);
	});

	it("honors custom Astro base paths, inline encrypted post previews, and deduplicated disk cache eviction", async () => {
		const encryptedOnlyCacheDir = path.join(testCacheDir, "encrypted-only");
		const sharedPhotoUrl = "https://cdn5.telesco.pe/file/post-562.jpg";
		const { calls, fetchImpl } = createFetchRouter({
			"https://t.me/inkks1996/562?embed=1&mode=tme": htmlResponse(`
				<div class="tgme_widget_message js-widget_message" data-post="inkks1996/562">
					<div class="tgme_widget_message_bubble">
						<div class="tgme_widget_message_author"><a class="tgme_widget_message_owner_name" href="https://t.me/inkks1996"><span>inkks的日常记录</span></a></div>
						<a class="tgme_widget_message_photo_wrap" style="background-image:url('${sharedPhotoUrl}')"></a>
						<div class="tgme_widget_message_text js-message_text">Encrypted and subpath preview check</div>
					</div>
				</div>
			`),
			[sharedPhotoUrl]: imageResponse(samplePngBytes),
		});

		const encryptedAttrs = await transform(
			{ url: "https://t.me/inkks1996/562" },
			{
				base: "/blog/",
				cacheDir: encryptedOnlyCacheDir,
				fetchImpl,
				frontmatter: { encrypted: true, password: "secret" },
			},
		);
		assert.equal(encryptedAttrs["fetch-status"], "ok");
		assert.match(
			encryptedAttrs.image,
			/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/,
		);
		assert.equal(existsSync(encryptedOnlyCacheDir), false);

		const encryptedCard = TelegramCardComponent(encryptedAttrs, []);
		assert.match(
			encryptedCard.properties.className.join(" "),
			/telegram-post has-image/,
		);

		const publicSubpathAttrs = await transform(
			{ url: "https://t.me/inkks1996/562" },
			{
				base: "/blog/",
				cacheDir: encryptedOnlyCacheDir,
				fetchImpl,
				frontmatter: { encrypted: false },
			},
		);
		assert.match(
			publicSubpathAttrs.image,
			/^\/blog\/_image-previews\/[a-f0-9]{24}\.jpg$/,
		);
		const diskFile = path.join(
			encryptedOnlyCacheDir,
			path.basename(publicSubpathAttrs.image),
		);
		assert.equal(existsSync(diskFile), true);

		// Simulate clearing the preview cache directory while concurrent directives regenerate.
		await unlink(diskFile);
		assert.equal(existsSync(diskFile), false);
		const callCountBeforeRegen = calls.length;

		const [regenA, regenB] = await Promise.all([
			transform(
				{ url: "https://t.me/inkks1996/562" },
				{
					base: "/blog/",
					cacheDir: encryptedOnlyCacheDir,
					fetchImpl,
				},
			),
			transform(
				{ url: "https://t.me/inkks1996/562" },
				{
					base: "/blog/",
					cacheDir: encryptedOnlyCacheDir,
					fetchImpl,
				},
			),
		]);
		assert.equal(regenA.image, publicSubpathAttrs.image);
		assert.equal(regenB.image, publicSubpathAttrs.image);
		assert.equal(existsSync(diskFile), true);
		assert.equal(
			calls.length - callCountBeforeRegen,
			2,
			"concurrent regeneration should deduplicate into 1 HTML + 1 image request",
		);
	});

	it("resolves fetch mode consistently from explicit options and environment flags", () => {
		const previousTelegram = process.env.TELEGRAM_CARD_FETCH_METADATA;
		const previousSite = process.env.SITE_CARD_FETCH_METADATA;
		const previousCi = process.env.CI;
		const previousGha = process.env.GITHUB_ACTIONS;

		try {
			delete process.env.TELEGRAM_CARD_FETCH_METADATA;
			delete process.env.SITE_CARD_FETCH_METADATA;
			process.env.CI = "true";
			delete process.env.GITHUB_ACTIONS;
			assert.equal(resolveTelegramFetchEnabled(), false);

			process.env.TELEGRAM_CARD_FETCH_METADATA = "true";
			assert.equal(resolveTelegramFetchEnabled(), true);
			assert.equal(resolveTelegramFetchEnabled({ fetch: false }), false);

			process.env.TELEGRAM_CARD_FETCH_METADATA = "false";
			assert.equal(resolveTelegramFetchEnabled(), false);
		} finally {
			restoreEnv("TELEGRAM_CARD_FETCH_METADATA", previousTelegram);
			restoreEnv("SITE_CARD_FETCH_METADATA", previousSite);
			restoreEnv("CI", previousCi);
			restoreEnv("GITHUB_ACTIONS", previousGha);
		}
	});
});

describe("image-preview discovery & stale data-store invalidation", () => {
	it("discovers only real local and site-origin image preview attributes across HTML, RSS (with trailing <content:encoded/> items), and Atom (with <details><summary> inside CDATA)", () => {
		const validHashA = "0123456789abcdef01234567.jpg";
		const validHashB = "fedcba9876543210fedcba98.jpg";
		const fakeProseHash = "aaaaaaaaaaaaaaaaaaaaaaaa.jpg";
		const externalImgHash = "bbbbbbbbbbbbbbbbbbbbbbbb.jpg";
		const codeSnippetHash = "cccccccccccccccccccccccc.jpg";

		const html = `
			<article class="custom-md">
				<p>Mentioning https://dreaife.tokyo/_image-previews/${fakeProseHash} and /_image-previews/${fakeProseHash} in prose must not match.</p>
				<p><a href="/_image-previews/${fakeProseHash}">Download link</a></p>
				<pre><code>&lt;img src="/_image-previews/${codeSnippetHash}"&gt;</code></pre>
				<img src="https://example.com/_image-previews/${externalImgHash}" alt="">
				<a class="card-telegram" href="https://t.me/inkks1996">
					<img class="tgc-avatar" src="/blog/_image-previews/${validHashA}" alt="">
				</a>
			</article>
		`;
		assert.deepEqual(
			collectHtmlPreviewFilenames(html, {
				base: "/blog/",
				site: "https://dreaife.tokyo/",
			}),
			[validHashA],
		);
		assert.equal(
			extractLocalPreviewFilename(
				`https://example.com/blog/_image-previews/${externalImgHash}`,
				{ base: "/blog/", site: "https://dreaife.tokyo/" },
			),
			null,
		);

		const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
			<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
				<channel>
					<item>
						<content:encoded>&lt;details&gt;&lt;summary&gt;Note&lt;/summary&gt;Info&lt;/details&gt;&lt;p&gt;https://example.com/_image-previews/${fakeProseHash}&lt;/p&gt;&lt;pre&gt;&lt;code&gt;&amp;lt;img src="https://dreaife.tokyo/blog/_image-previews/${codeSnippetHash}"&amp;gt;&lt;/code&gt;&lt;/pre&gt;&lt;img src="https://dreaife.tokyo/blog/_image-previews/${validHashA}"&gt;&lt;img src="https://example.com/blog/_image-previews/${externalImgHash}"&gt;</content:encoded>
					</item>
					<item><title>Iframe 1</title><content:encoded/></item>
					<item><title>Iframe 2</title><content:encoded/></item>
					<item><title>Iframe 3</title><content:encoded/></item>
				</channel>
			</rss>`;
		assert.deepEqual(
			collectXmlFeedPreviewFilenames(rssXml, {
				base: "/blog/",
				site: "https://dreaife.tokyo/",
			}),
			[validHashA],
		);

		const atomXml = `<?xml version="1.0" encoding="utf-8"?>
			<feed xmlns="http://www.w3.org/2005/Atom">
				<entry>
					<summary>Post summary</summary>
					<content type="html"><![CDATA[<details><summary>Folded</summary><p>Literal </content> ]]]]><![CDATA[> text inside CDATA and /_image-previews/${fakeProseHash}</p></details><img src="https://dreaife.tokyo/blog/_image-previews/${validHashB}" alt="">]]></content>
				</entry>
			</feed>`;
		assert.deepEqual(
			collectXmlFeedPreviewFilenames(atomXml, {
				base: "/blog/",
				site: "https://dreaife.tokyo/",
			}),
			[validHashB],
		);
	});

	it("invalidates data-store.json only from rendered.html assets (ignoring raw Markdown body fenced HTML) and honors resolved base in getImagePreview", async () => {
		const previewSubDir = path.join(testCacheDir, "preview-store-check");
		await mkdir(previewSubDir, { recursive: true });
		const presentHash = "111111111111111111111111.jpg";
		const fencedBodyHash = "222222222222222222222222.jpg";
		await writeFile(path.join(previewSubDir, presentHash), "jpeg-bytes");

		const storePath = path.join(previewSubDir, "data-store.json");
		const storePayload = JSON.stringify([
			["Map", 1, 2],
			"posts",
			["Map", 3, 4],
			"sample-post",
			{ body: 5, id: 3, rendered: 6 },
			`\`\`\`html\n<img src="/_image-previews/${fencedBodyHash}">\n\`\`\``,
			{ html: 7, metadata: 8 },
			`<pre><code>&#x3C;img src="/_image-previews/${fencedBodyHash}"></code></pre><img src="/_image-previews/${presentHash}">`,
			{},
		]);
		await writeFile(storePath, storePayload);

		const invalidatedWhenWarm = await invalidateStalePreviewDataStore(
			storePath,
			{
				base: "/",
				previewDir: previewSubDir,
				site: "https://dreaife.tokyo/",
			},
		);
		assert.equal(invalidatedWhenWarm, false);
		assert.equal(existsSync(storePath), true);

		await unlink(path.join(previewSubDir, presentHash));
		const invalidatedWhenMissing = await invalidateStalePreviewDataStore(
			storePath,
			{
				base: "/",
				previewDir: previewSubDir,
				site: "https://dreaife.tokyo/",
			},
		);
		assert.equal(invalidatedWhenMissing, true);
		assert.equal(existsSync(storePath), false);

		// Verify getImagePreview honors resolved integration base over default "/"
		const hooks = imagePreviews().hooks;
		const emptyCacheDirUrl = pathToFileURL(`${previewSubDir}/`);
		try {
			await hooks["astro:config:done"]({
				config: {
					base: "/blog/",
					cacheDir: emptyCacheDirUrl,
					root: emptyCacheDirUrl,
					site: "https://dreaife.tokyo/",
				},
			});
			const localPreview = await getImagePreview(
				"/assets/projects/mizuki.webp",
			);
			assert.match(
				localPreview.src,
				/^\/blog\/_image-previews\/[a-f0-9]{24}\.jpg$/,
			);
		} finally {
			await hooks["astro:config:done"]({
				config: {
					base: "/",
					cacheDir: emptyCacheDirUrl,
					root: emptyCacheDirUrl,
					site: "https://dreaife.tokyo/",
				},
			});
		}
	});

	it("excludes .card-telegram images from Fancybox article image binding", async () => {
		const swupConfigSource = await readFile(
			path.resolve("src/scripts/core/swup-config.ts"),
			"utf8",
		);
		assert.match(
			swupConfigSource,
			/albumImages:\s*"[^"]*:not\(\.card-telegram img\)/,
		);
	});
});

async function transform(
	attributes,
	{
		base,
		cacheDir = testCacheDir,
		directiveName = "telegram",
		fetch = true,
		fetchImpl,
		frontmatter,
		warn = false,
	} = {},
) {
	const node = {
		type: "leafDirective",
		name: directiveName,
		attributes: { ...attributes },
		children: [],
	};
	const tree = { type: "root", children: [node] };
	const file = frontmatter ? { data: { astro: { frontmatter } } } : undefined;

	await remarkTelegramMetadata({
		base,
		cacheDir,
		fetch,
		fetchImpl,
		warn,
	})(tree, file);

	return node.attributes;
}

function restoreEnv(key, value) {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

function createFetchRouter(routes) {
	const calls = [];
	const fetchImpl = async (input) => {
		const url = typeof input === "string" ? input : input.href || String(input);
		calls.push(url);
		const handler = routes[url];
		if (!handler) {
			return new Response("Not Found", { status: 404 });
		}

		const response = typeof handler === "function" ? await handler() : handler;
		return response.clone();
	};

	return { calls, fetchImpl };
}

function htmlResponse(html, status = 200) {
	return new Response(html, {
		headers: { "content-type": "text/html; charset=utf-8" },
		status,
	});
}

function imageResponse(buffer) {
	return new Response(buffer, {
		headers: { "content-type": "image/png" },
		status: 200,
	});
}

function redirectResponse(location, status = 302) {
	return new Response("", {
		headers: { location },
		status,
	});
}

function collectText(node) {
	if (!node) return "";
	if (node.type === "text") return node.value || "";
	return (node.children || []).map(collectText).join(" ");
}

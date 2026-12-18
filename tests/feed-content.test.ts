import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { XMLValidator } from "fast-xml-parser";

import { prepareFeedHtml } from "../src/utils/feed-content.ts";
import { buildAtomFeed } from "../src/utils/feed-xml.ts";

describe("feed content post-processing", () => {
	it("keeps static semantics while removing executable and interactive markup", () => {
		const html = `
			<script>window.bad = true</script>
			<blockquote class="admonition bdm-note"><div class="bdm-title">NOTE</div><p>Readable callout</p></blockquote>
			<div class="rehype-code-group">
				<div role="tablist"><button role="tab">TypeScript</button><button role="tab">Shell</button></div>
				<div role="tabpanel" id="one"><pre><code>const target = "feed"</code></pre></div>
				<div role="tabpanel" id="two" hidden><pre><code>pnpm build</code></pre></div>
			</div>
			<a class="card-wiki-link" href="../guide/"><div class="wlc-title">Guide</div><div class="wlc-description">Wiki summary</div></a>
			<a class="card-telegram no-styling telegram-channel has-avatar" href="https://t.me/inkks1996"><div class="tgc-avatar-wrap"><img class="tgc-avatar" src="/_image-previews/0123456789abcdef01234567.jpg" alt=""></div><div class="tgc-body"><div class="tgc-meta"><span class="tgc-logo" aria-hidden="true">TG</span><span class="tgc-handle">@inkks1996</span><span class="tgc-kind">Channel</span></div><div class="tgc-title">inkks的日常记录</div><div class="tgc-stats">3 subscribers</div><div class="tgc-url">t.me/inkks1996</div></div></a>
			<span class="katex"><math><mrow><mi>E</mi><mo>=</mo><mi>m</mi></mrow></math></span>
			<img src="/images/fixture.webp" alt="Fixture" onerror="alert(1)">
			<a href="/about/" data-content-link-kind="internal" onclick="alert(1)">About</a>
		`;

		const result = prepareFeedHtml({
			html,
			site: new URL("https://example.com/"),
			postUrl: new URL("https://example.com/posts/fixture/"),
		});

		assert.match(result, /Readable callout/);
		assert.match(result, /TypeScript/);
		assert.match(result, /Shell/);
		assert.match(result, /const target = "feed"/);
		assert.match(result, /pnpm build/);
		assert.match(result, /Wiki summary/);
		assert.match(result, /inkks的日常记录/);
		assert.match(
			result,
			/src="https:\/\/example\.com\/_image-previews\/0123456789abcdef01234567\.jpg"/,
		);
		assert.match(result, /href="https:\/\/t\.me\/inkks1996"/);
		assert.match(result, /<math>/);
		assert.match(result, /href="https:\/\/example\.com\/posts\/guide\/"/);
		assert.match(result, /src="https:\/\/example\.com\/images\/fixture\.webp"/);
		assert.match(result, /href="https:\/\/example\.com\/about\/"/);
		assert.match(result, /data-content-link-kind="internal"/);
		assert.doesNotMatch(
			result,
			/<script|<button|\shidden(?:=|\s|>)|\son(?:click|error)=/i,
		);
	});

	it("flattens rendered code, math and heading anchors for feed readers", () => {
		const html = `
			<h2 id="setup">Setup<a class="anchor" href="#setup"><span class="anchor-icon">#</span></a></h2>
			<figure class="frame"><pre data-language="ts" style="--ecMaxLine:16ch"><code><div class="ec-line"><div class="gutter"><div class="ln" aria-hidden="true">1</div></div><div class="code"><span style="--0:#24292e">if (a &lt; b) {</span></div></div><div class="ec-line"><div class="gutter"><div class="ln" aria-hidden="true">2</div></div><div class="code"><span class="indent"><span>  </span></span><span>run()</span></div></div></code></pre><div class="copy-btn-icon"></div></figure>
			<span class="katex"><span class="katex-mathml"><math><mi>x</mi></math></span><span class="katex-html" aria-hidden="true"><span class="mord">x</span></span></span>
		`;

		const result = prepareFeedHtml({
			html,
			site: new URL("https://example.com/"),
			postUrl: new URL("https://example.com/posts/fixture/"),
		});

		assert.match(
			result,
			/<pre data-language="ts"><code>if \(a &lt; b\) \{\n {2}run\(\)<\/code><\/pre>/,
		);
		assert.match(result, /<math><mi>x<\/mi><\/math>/);
		assert.match(result, /<h2 id="setup">Setup<\/h2>/);
		assert.doesNotMatch(result, /gutter|class="ln"|katex-html|copy-btn|anchor/);
	});
});

describe("Atom XML generation", () => {
	it("escapes metadata and safely splits CDATA terminators", () => {
		const xml = buildAtomFeed({
			title: "Mizuki & Friends",
			subtitle: "<Static> content",
			language: "en",
			author: 'Dawn "黎明"',
			site: new URL("https://example.com/"),
			items: [
				{
					title: "MD & MDX <fixture>",
					description: "Summary & details",
					pubDate: new Date("2026-08-08T00:00:00.000Z"),
					updated: new Date("2026-08-09T00:00:00.000Z"),
					link: "https://example.com/posts/fixture/",
					content: "<p>before ]]> after</p>",
					category: 'Examples & "Tests"',
				},
			],
		});

		assert.equal(XMLValidator.validate(xml), true);
		assert.match(xml, /Mizuki &amp; Friends/);
		assert.match(
			xml,
			/<!\[CDATA\[<p>before \]\]\]\]><!\[CDATA\[> after<\/p>\]\]>/,
		);
		assert.match(xml, /<updated>2026-08-09T00:00:00\.000Z<\/updated>/);
	});
});

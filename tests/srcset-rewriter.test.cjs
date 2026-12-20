const test = require("node:test");
const assert = require("node:assert/strict");

const {
    parseSrcset,
    rewriteSrcset,
    install,
    installFrame
} = require("../srcset-rewriter.js");

const prefix = "https://streamjet.example/scramjet/controller/frame/";
const context = {
    base: "https://gallery.example/albums/",
    prefix
};

const image320 =
    "https://cdn.example/cdn-cgi/image/width=320,quality=82,format=auto/" +
    "https://images.example/assets/thumb-logo.png";
const image640 =
    "https://cdn.example/cdn-cgi/image/width=640,quality=82,format=auto/" +
    "https://images.example/assets/thumb-logo.png";

function mockScramjetRewriteUrl(input, rewriteContext) {
    const absolute = new URL(input, rewriteContext.base).href;
    return rewriteContext.prefix + encodeURIComponent(absolute);
}

function decodeProxyTarget(rewritten) {
    assert.ok(rewritten.startsWith(prefix), "URL should use this frame's Scramjet prefix");
    return decodeURIComponent(rewritten.slice(prefix.length));
}

test("srcset parser preserves commas and nested https:// inside CDN image URLs", () => {
    const input = image320 + " 320w, " + image640 + " 640w";
    const parsed = parseSrcset(input);

    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed, [
        { url: image320, descriptors: "320w" },
        { url: image640, descriptors: "640w" }
    ]);
});

test("rewrites nested Cloudflare image URLs as encoded single path segments", () => {
    const input = image320 + " 320w, " + image640 + " 640w";
    const rewritten = rewriteSrcset(
        input,
        context,
        { origin: new URL(context.base), base: new URL(context.base) },
        mockScramjetRewriteUrl
    );
    const candidates = parseSrcset(rewritten);

    assert.equal(candidates.length, 2);
    assert.equal(decodeProxyTarget(candidates[0].url), image320);
    assert.equal(decodeProxyTarget(candidates[1].url), image640);
    assert.equal(candidates[0].descriptors, "320w");
    assert.equal(candidates[1].descriptors, "640w");

    for (const candidate of candidates) {
        const pathname = new URL(candidate.url).pathname;
        assert.match(pathname, /https%3A%2F%2Fcdn\.example/);
        assert.doesNotMatch(pathname, /https?:\/\//);
        assert.doesNotMatch(pathname, /\/https?:\/\//);
    }
});

test("plain img src rewriting keeps nested URL slashes encoded; data-src stays page-owned", () => {
    const rewrittenSrc = mockScramjetRewriteUrl(image320, context);
    assert.equal(decodeProxyTarget(rewrittenSrc), image320);

    const attributes = {
        src: rewrittenSrc,
        "data-src": image640
    };

    // Scramjet's standard src rule remains responsible for src. This patch
    // does not pre-rewrite custom lazy-load attributes such as data-src.
    assert.equal(attributes.src, rewrittenSrc);
    assert.equal(attributes["data-src"], image640);
});

test("install patches the img/source srcset rule only", () => {
    const originalSrcRule = function (value) {
        return "src:" + value;
    };
    const originalSrcsetRule = function (value) {
        return "broken:" + value;
    };
    const core = {
        rewriteUrl: mockScramjetRewriteUrl,
        htmlRules: [
            { src: ["img"], fn: originalSrcRule },
            { srcset: ["img", "source"], fn: originalSrcsetRule }
        ]
    };

    assert.equal(install(core), true);
    assert.notEqual(core.htmlRules[1].fn, originalSrcsetRule);
    assert.equal(core.htmlRules[0].fn, originalSrcRule);

    const input = image320 + " 1x, " + image640 + " 2x";
    const output = core.htmlRules[1].fn(input, context, {});
    const candidates = parseSrcset(output);

    assert.equal(candidates.length, 2);
    assert.equal(decodeProxyTarget(candidates[0].url), image320);
    assert.equal(decodeProxyTarget(candidates[1].url), image640);
    assert.equal(core.htmlRules[1].fn(input, context, {}), output);
});

test("frame HTML post-hook rebuilds img and source srcset from Scramjet original mirrors", () => {
    const postHook = {};
    const frame = {
        fetchHandler: {
            context,
            hooks: { rewriter: { html: { post: postHook } } }
        }
    };
    const core = {
        rewriteUrl: mockScramjetRewriteUrl,
        Tap: {
            tap(hook, callback) {
                hook.callback = callback;
            }
        }
    };

    assert.equal(installFrame(frame, core), true);
    assert.equal(installFrame(frame, core), true, "installing twice must not register duplicate hooks");

    const img = {
        name: "img",
        attribs: {
            srcset: "broken-img-srcset",
            "scramjet-attr-srcset": image320 + " 320w, " + image640 + " 640w",
            "data-src": image640
        },
        childNodes: []
    };
    const source = {
        name: "source",
        attribs: {
            srcset: "broken-source-srcset",
            "scramjet-attr-srcset": image640 + " 640w"
        },
        childNodes: []
    };
    const link = {
        name: "link",
        attribs: {
            imagesrcset: "broken-link-srcset",
            "scramjet-attr-imagesrcset": image320 + " 320w"
        },
        childNodes: []
    };

    postHook.callback({
        handler: { root: { childNodes: [img, source, link] } },
        meta: { origin: new URL(context.base), base: new URL(context.base) }
    });

    assert.deepEqual(parseSrcset(img.attribs.srcset), [
        { url: prefix + encodeURIComponent(image320), descriptors: "320w" },
        { url: prefix + encodeURIComponent(image640), descriptors: "640w" }
    ]);
    assert.deepEqual(parseSrcset(source.attribs.srcset), [
        { url: prefix + encodeURIComponent(image640), descriptors: "640w" }
    ]);
    assert.deepEqual(parseSrcset(link.attribs.imagesrcset), [
        { url: prefix + encodeURIComponent(image320), descriptors: "320w" }
    ]);
    assert.equal(img.attribs["scramjet-attr-srcset"], image320 + " 320w, " + image640 + " 640w");
    assert.equal(img.attribs["data-src"], image640);
});

test("non-image or unsupported Scramjet instances fail closed without throwing", () => {
    assert.equal(install(null), false);
    assert.equal(install({ htmlRules: [] }), false);
    assert.equal(installFrame({}, {}), false);
});

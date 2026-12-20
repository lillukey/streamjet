const test = require("node:test");
const assert = require("node:assert/strict");

const {
    parseSrcset,
    rewriteSrcset,
    install,
    installClient,
    installFrame
} = require("../srcset-rewriter.js");

const prefix = "https://streamjet.example/scramjet/controller/frame/";
const context = {
    base: "https://gallery.example/albums/",
    prefix
};
const meta = {
    origin: new URL(context.base),
    base: new URL(context.base)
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

function makeCore() {
    return {
        rewriteUrl: mockScramjetRewriteUrl,
        htmlRules: [{
            fn(value, rewriteContext, rewriteMeta) {
                return rewriteSrcset(value, rewriteContext, rewriteMeta, mockScramjetRewriteUrl);
            },
            srcset: ["img", "source"],
            imagesrcset: ["link"]
        }],
        Tap: {
            tap(hook, callback) {
                if (!Array.isArray(hook.callbacks)) hook.callbacks = [];
                hook.callbacks.push(callback);
            }
        }
    };
}

function makeRealm(core) {
    class MockElement {
        constructor(tagName) {
            this.tagName = tagName.toUpperCase();
            this.attribs = {};
        }

        setAttribute(name, value) {
            const normalizedName = String(name).toLowerCase();
            const stringValue = String(value);
            const rule = core.htmlRules.find(candidate => {
                const targets = candidate[normalizedName];
                return Array.isArray(targets) &&
                    targets.includes(this.tagName.toLowerCase());
            });

            if (!rule) {
                this.attribs[normalizedName] = stringValue;
                return;
            }

            this.attribs["scramjet-attr-" + normalizedName] = stringValue;
            this.attribs[normalizedName] = rule.fn(
                stringValue,
                context,
                meta
            );
        }

        getAttribute(name) {
            const normalizedName = String(name).toLowerCase();
            const original = this.attribs["scramjet-attr-" + normalizedName];
            if (original !== undefined) return original;
            return this.attribs[normalizedName] ?? null;
        }
    }

    class HTMLImageElement extends MockElement {
        constructor() { super("img"); }
    }
    Object.defineProperty(HTMLImageElement.prototype, "srcset", {
        configurable: true,
        get() { return this.attribs.srcset || ""; },
        set(value) { this.attribs.srcset = String(value); }
    });

    class HTMLSourceElement extends MockElement {
        constructor() { super("source"); }
    }
    Object.defineProperty(HTMLSourceElement.prototype, "srcset", {
        configurable: true,
        get() { return this.attribs.srcset || ""; },
        set(value) { this.attribs.srcset = String(value); }
    });

    class HTMLLinkElement extends MockElement {
        constructor() { super("link"); }
    }
    Object.defineProperty(HTMLLinkElement.prototype, "imageSrcset", {
        configurable: true,
        get() { return this.attribs.imagesrcset || ""; },
        set(value) { this.attribs.imagesrcset = String(value); }
    });

    return {
        HTMLImageElement,
        HTMLSourceElement,
        HTMLLinkElement,
        $scramjet: core
    };
}

function makeClient(global) {
    const client = {
        global,
        context,
        hooks: { rewriter: { html: { post: {} } } },
        init: {},
        Trap(path, handler) {
            const parts = path.split(".prototype.");
            const constructor = global[parts[0]];
            const property = parts[1];
            assert.ok(constructor?.prototype, "missing constructor for " + path);
            const prototype = constructor.prototype;
            const original = Object.getOwnPropertyDescriptor(prototype, property);
            assert.ok(original, "missing native property descriptor for " + path);

            Object.defineProperty(prototype, property, {
                configurable: true,
                enumerable: original.enumerable,
                get() {
                    return handler.get({
                        this: this,
                        get: () => original.get.call(this)
                    });
                },
                set(value) {
                    return handler.set({
                        this: this,
                        set: next => original.set.call(this, next)
                    }, value);
                }
            });
        }
    };

    client.init.hookSubcontext = childGlobal => makeClient(childGlobal);
    return client;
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
    const rewritten = rewriteSrcset(input, context, meta, mockScramjetRewriteUrl);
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

test("parser handles newline and tab whitespace between candidates", () => {
    const input = image320 + "\n 320w,\t" + image640 + "\t640w";
    assert.deepEqual(parseSrcset(input), [
        { url: image320, descriptors: "320w" },
        { url: image640, descriptors: "640w" }
    ]);
});

test("parser preserves commas in query parameters", () => {
    const queryUrl = "https://cdn.example/image.webp?variant=small,large&format=auto";
    const input = queryUrl + " 1x, https://cdn.example/image@2x.webp 2x";
    assert.deepEqual(parseSrcset(input), [
        { url: queryUrl, descriptors: "1x" },
        { url: "https://cdn.example/image@2x.webp", descriptors: "2x" }
    ]);

    const rewritten = rewriteSrcset(input, context, meta, mockScramjetRewriteUrl);
    const candidates = parseSrcset(rewritten);
    assert.equal(decodeProxyTarget(candidates[0].url), queryUrl);
    assert.equal(decodeProxyTarget(candidates[1].url), "https://cdn.example/image@2x.webp");
});

test("descriptor-less srcset candidates preserve commas and delimiters", () => {
    const single = "https://cdn.example.com/a,b.png";
    assert.deepEqual(parseSrcset(single), [
        { url: single, descriptors: "" }
    ]);

    const multiple = single + ", https://cdn.example.com/c,d.png";
    assert.deepEqual(parseSrcset(multiple), [
        { url: single, descriptors: "" },
        { url: "https://cdn.example.com/c,d.png", descriptors: "" }
    ]);
});

test("plain img src rewriting keeps nested URL slashes encoded; data-src stays page-owned", () => {
    const rewrittenSrc = mockScramjetRewriteUrl(image320, context);
    assert.equal(decodeProxyTarget(rewrittenSrc), image320);

    const attributes = {
        src: rewrittenSrc,
        "data-src": image640
    };

    assert.equal(attributes.src, rewrittenSrc);
    assert.equal(attributes["data-src"], image640);
});

test("install patches the shared img/source srcset and link imagesrcset rule", () => {
    const originalRule = function (value) {
        return "broken:" + value;
    };
    const core = {
        rewriteUrl: mockScramjetRewriteUrl,
        htmlRules: [{
            fn: originalRule,
            srcset: ["img", "source"],
            imagesrcset: ["link"]
        }]
    };

    assert.equal(install(core), true);
    assert.notEqual(core.htmlRules[0].fn, originalRule);

    const input = image320 + " 1x, " + image640 + " 2x";
    const output = core.htmlRules[0].fn(input, context, meta);
    const candidates = parseSrcset(output);

    assert.equal(candidates.length, 2);
    assert.equal(decodeProxyTarget(candidates[0].url), image320);
    assert.equal(decodeProxyTarget(candidates[1].url), image640);
    assert.equal(core.htmlRules[0].fn(input, context, meta), output);
});

test("frame HTML post-hook rebuilds img, source, and link candidates from original mirrors", () => {
    const htmlPostHook = {};
    const initPostHook = {};
    const frame = {
        fetchHandler: {
            context,
            hooks: { rewriter: { html: { post: htmlPostHook } } }
        },
        hooks: { init: { post: initPostHook } }
    };
    const taps = new Map();
    const core = {
        rewriteUrl: mockScramjetRewriteUrl,
        htmlRules: [{
            fn(value, rewriteContext, rewriteMeta) {
                return rewriteSrcset(value, rewriteContext, rewriteMeta, mockScramjetRewriteUrl);
            },
            srcset: ["img", "source"],
            imagesrcset: ["link"]
        }],
        Tap: {
            tap(hook, callback) {
                taps.set(hook, callback);
            }
        }
    };

    assert.equal(installFrame(frame, core), true);
    assert.equal(installFrame(frame, core), true, "installing twice must not register duplicate hooks");
    assert.equal(taps.size, 2);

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

    taps.get(htmlPostHook)({
        handler: { root: { childNodes: [img, source, link] } },
        meta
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

    // The Controller Frame init hook installs the live property and
    // client-side HTML hooks before the proxied page begins running scripts.
    const pageRealm = makeRealm(core);
    const pageClient = makeClient(pageRealm);
    taps.get(initPostHook)({ client: pageClient, window: pageRealm });
    const dynamicImage = new pageRealm.HTMLImageElement();
    dynamicImage.srcset = image640 + " 640w";
    assert.equal(
        decodeProxyTarget(parseSrcset(dynamicImage.attribs.srcset)[0].url),
        image640
    );
});

test("img.srcset, source.srcset, and link.imageSrcset assignments use the patched rule", () => {
    const core = makeCore();
    const realm = makeRealm(core);
    const client = makeClient(realm);

    assert.equal(installClient(client, core), true);

    const image = new realm.HTMLImageElement();
    image.srcset = image320 + " 320w, " + image640 + " 640w";
    assert.equal(image.getAttribute("srcset"), image320 + " 320w, " + image640 + " 640w");
    assert.deepEqual(parseSrcset(image.attribs.srcset), [
        { url: prefix + encodeURIComponent(image320), descriptors: "320w" },
        { url: prefix + encodeURIComponent(image640), descriptors: "640w" }
    ]);

    const source = new realm.HTMLSourceElement();
    source.srcset = image640 + " 640w";
    assert.equal(source.getAttribute("srcset"), image640 + " 640w");
    assert.equal(decodeProxyTarget(parseSrcset(source.attribs.srcset)[0].url), image640);

    const link = new realm.HTMLLinkElement();
    link.imageSrcset = image320 + " 320w";
    assert.equal(link.getAttribute("imagesrcset"), image320 + " 320w");
    assert.equal(decodeProxyTarget(parseSrcset(link.attribs.imagesrcset)[0].url), image320);

    assert.equal(image.srcset, image320 + " 320w, " + image640 + " 640w");
    assert.equal(link.imageSrcset, image320 + " 320w");

    // InnerHTML and related APIs use ScramjetClient's own HTML post hook,
    // separate from the Controller Frame response-rewriter hook.
    const inlineImage = {
        name: "img",
        attribs: {
            srcset: "broken-inline-srcset",
            "scramjet-attr-srcset": image640 + " 640w"
        },
        childNodes: []
    };
    client.hooks.rewriter.html.post.callbacks[0]({
        handler: { root: { childNodes: [inlineImage] } },
        meta
    });
    assert.equal(
        decodeProxyTarget(parseSrcset(inlineImage.attribs.srcset)[0].url),
        image640
    );
});

test("hookSubcontext recursively installs property setters and inline HTML hooks in same-origin child clients", () => {
    const core = makeCore();
    const rootRealm = makeRealm(core);
    const rootClient = makeClient(rootRealm);

    assert.equal(installClient(rootClient, core), true);

    const childRealm = makeRealm(core);
    const childClient = rootClient.init.hookSubcontext(childRealm);
    const childImage = new childRealm.HTMLImageElement();
    childImage.srcset = image320 + " 320w";

    assert.equal(childImage.getAttribute("srcset"), image320 + " 320w");
    assert.equal(decodeProxyTarget(parseSrcset(childImage.attribs.srcset)[0].url), image320);

    const childInlineImage = {
        name: "img",
        attribs: {
            srcset: "broken-child-inline-srcset",
            "scramjet-attr-srcset": image320 + " 320w"
        },
        childNodes: []
    };
    childClient.hooks.rewriter.html.post.callbacks[0]({
        handler: { root: { childNodes: [childInlineImage] } },
        meta
    });
    assert.equal(
        decodeProxyTarget(parseSrcset(childInlineImage.attribs.srcset)[0].url),
        image320
    );

    const grandchildRealm = makeRealm(core);
    const grandchildClient = childClient.init.hookSubcontext(grandchildRealm);
    const grandchildLink = new grandchildRealm.HTMLLinkElement();
    grandchildLink.imageSrcset = image640 + " 640w";

    assert.ok(grandchildClient);
    assert.equal(grandchildLink.getAttribute("imagesrcset"), image640 + " 640w");
    assert.equal(decodeProxyTarget(parseSrcset(grandchildLink.attribs.imagesrcset)[0].url), image640);
});

test("unsupported clients and frames fail closed without throwing", () => {
    assert.equal(install(null), false);
    assert.equal(install({ htmlRules: [] }), false);
    assert.equal(installClient(null, null), false);
    assert.equal(installFrame({}, {}), false);
});

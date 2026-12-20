(function (root, factory) {
    const api = factory();

    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.StreamJetSrcsetRewriter = api;
    }
})(typeof globalThis === "object" ? globalThis : this, function () {
    const patchedFrames = new WeakSet();

    const isSpace = (character) =>
        character === " " ||
        character === "\t" ||
        character === "\n" ||
        character === "\r" ||
        character === "\f";

    /**
     * Parse srcset candidates without treating commas inside a URL as
     * candidate separators. Cloudflare Image Resizing puts comma-separated
     * options in the URL path, and some providers nest an https:// source URL
     * after the transformation options.
     */
    function parseSrcset(srcset) {
        srcset = String(srcset ?? "");
        const candidates = [];
        const length = srcset.length;
        let index = 0;

        while (index < length) {
            while (
                index < length &&
                (isSpace(srcset[index]) || srcset[index] === ",")
            ) {
                index++;
            }
            if (index >= length) break;

            const start = index;
            // Commas are part of a URL token unless they occur at its end.
            while (index < length && !isSpace(srcset[index])) index++;

            let url = srcset.slice(start, index);
            let descriptors = "";

            if (url.endsWith(",")) {
                while (url.endsWith(",")) url = url.slice(0, -1);
            } else {
                const descriptorStart = index;
                let parenthesisDepth = 0;

                while (index < length) {
                    const character = srcset[index];
                    if (character === "(") {
                        parenthesisDepth++;
                    } else if (character === ")") {
                        parenthesisDepth = Math.max(0, parenthesisDepth - 1);
                    } else if (character === "," && parenthesisDepth === 0) {
                        break;
                    }
                    index++;
                }

                descriptors = srcset.slice(descriptorStart, index).trim();
                if (index < length && srcset[index] === ",") index++;
            }

            if (url) candidates.push({ url, descriptors });
        }

        return candidates;
    }

    function rewriteSrcset(srcset, context, meta, rewriteUrl) {
        if (typeof rewriteUrl !== "function") {
            throw new TypeError("A Scramjet rewriteUrl function is required.");
        }

        return parseSrcset(srcset)
            .map(({ url, descriptors }) => {
                const rewrittenUrl = rewriteUrl(url, context, meta);
                return descriptors
                    ? rewrittenUrl + " " + descriptors
                    : rewrittenUrl;
            })
            .join(", ");
    }

    /**
     * Patch Scramjet's shared srcset rule. This covers its live DOM attribute
     * hooks, including srcset assignments made by lazy-loading scripts.
     */
    function install(core) {
        if (
            !core ||
            !Array.isArray(core.htmlRules) ||
            typeof core.rewriteUrl !== "function"
        ) {
            return false;
        }

        const rule = core.htmlRules.find(
            (candidate) =>
                Array.isArray(candidate.srcset) &&
                candidate.srcset.includes("img") &&
                candidate.srcset.includes("source")
        );
        if (!rule || typeof rule.fn !== "function") return false;
        if (rule.fn.__streamJetCommaSafeSrcset === true) return true;

        const rewriteUrl = core.rewriteUrl;
        const patchedRule = function (value, context, meta) {
            return rewriteSrcset(value, context, meta, rewriteUrl);
        };

        Object.defineProperty(patchedRule, "__streamJetCommaSafeSrcset", {
            value: true
        });
        rule.fn = patchedRule;
        return true;
    }

    function rewriteMirroredSrcsets(node, context, meta, rewriteUrl) {
        if (!node || typeof node !== "object") return;

        const attributes = node.attribs;
        if (attributes && typeof attributes === "object") {
            const name = String(node.name || "").toLowerCase();
            if (name === "img" || name === "source") {
                const original = attributes["scramjet-attr-srcset"];
                if (typeof original === "string") {
                    attributes.srcset = rewriteSrcset(
                        original,
                        context,
                        meta,
                        rewriteUrl
                    );
                }
            } else if (name === "link") {
                const original = attributes["scramjet-attr-imagesrcset"];
                if (typeof original === "string") {
                    attributes.imagesrcset = rewriteSrcset(
                        original,
                        context,
                        meta,
                        rewriteUrl
                    );
                }
            }
        }

        const children = Array.isArray(node.childNodes)
            ? node.childNodes
            : node.children;
        if (Array.isArray(children)) {
            for (const child of children) {
                rewriteMirroredSrcsets(child, context, meta, rewriteUrl);
            }
        }
    }

    /**
     * Scramjet's fetch-side HTML hook runs after its original HTML rewrite.
     * The original srcset remains in its scramjet-attr mirror, so this fixes
     * the rewritten value without guessing at data already lost by the parser.
     */
    function installFrame(frame, core) {
        const fetchHandler = frame?.fetchHandler;
        const hook = fetchHandler?.hooks?.rewriter?.html?.post;
        const context = fetchHandler?.context;

        if (
            !frame ||
            !hook ||
            !context ||
            !core?.Tap ||
            typeof core.Tap.tap !== "function" ||
            typeof core.rewriteUrl !== "function"
        ) {
            return false;
        }
        if (patchedFrames.has(frame)) return true;

        core.Tap.tap(hook, ({ handler, meta }) => {
            if (handler?.root) {
                rewriteMirroredSrcsets(
                    handler.root,
                    context,
                    meta,
                    core.rewriteUrl
                );
            }
        });
        patchedFrames.add(frame);
        return true;
    }

    return { parseSrcset, rewriteSrcset, install, installFrame };
});

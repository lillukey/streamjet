(function (root, factory) {
    const api = factory();

    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.StreamJetSrcsetRewriter = api;
    }
})(typeof globalThis === "object" ? globalThis : this, function () {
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
            // Skip separators between candidates.
            while (
                index < length &&
                (isSpace(srcset[index]) || srcset[index] === ",")
            ) {
                index++;
            }
            if (index >= length) break;

            const start = index;
            // Per the srcset parsing algorithm, commas are part of the URL
            // token unless they occur at its end.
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
     * Replace Scramjet 2.1.0's comma-greedy srcset rule in-place. The same
     * htmlRules array is used by the HTML response rewriter and the page-side
     * DOM attribute hooks, so this fixes both parsed markup and later
     * srcset/srcSet assignments without changing src or data-src semantics.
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

    return { parseSrcset, rewriteSrcset, install };
});

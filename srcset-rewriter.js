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
    const patchedClients = new WeakSet();

    const isSpace = (character) =>
        character === " " ||
        character === "\t" ||
        character === "\n" ||
        character === "\r" ||
        character === "\f";

    /**
     * Parse srcset candidates without treating commas inside a URL as
     * candidate separators. Commas are valid in paths and query values.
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
            // The URL token runs to whitespace. Commas within the token are
            // retained; only trailing commas delimit descriptor-less entries.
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
     * Replace Scramjet 2.1.0's shared srcset rule. Its rule also covers
     * imagesrcset on link, so one parser handles all three attributes.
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
                candidate.srcset.includes("source") &&
                Array.isArray(candidate.imagesrcset) &&
                candidate.imagesrcset.includes("link")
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
     * Install reflected-property setters in every Scramjet client realm.
     * Scramjet 2.1.0 does not wrap img.srcset or source.srcset, and its
     * lowercase imagesrcset wrapper misses the camel-cased imageSrcset IDL.
     */
    function installClient(client, fallbackCore) {
        if (
            !client ||
            typeof client !== "object" ||
            typeof client.Trap !== "function"
        ) {
            return false;
        }
        if (patchedClients.has(client)) return true;

        const clientCore = client.global?.$scramjet || fallbackCore;
        if (
            !install(clientCore) ||
            !clientCore?.Tap ||
            typeof clientCore.Tap.tap !== "function"
        ) {
            return false;
        }

        // Scramjet uses this separate client-side hook when rewriting markup
        // inserted by innerHTML, outerHTML, and insertAdjacentHTML. It must be
        // repaired too; the Controller Frame hook only sees fetched responses.
        const clientHtmlPostHook = client.hooks?.rewriter?.html?.post;
        if (!clientHtmlPostHook || !client.context) return false;
        clientCore.Tap.tap(clientHtmlPostHook, ({ handler, meta }) => {
            if (handler?.root) {
                rewriteMirroredSrcsets(
                    handler.root,
                    client.context,
                    meta,
                    clientCore.rewriteUrl
                );
            }
        });

        const reflectedProperties = [
            ["HTMLImageElement.prototype.srcset", "srcset"],
            ["HTMLSourceElement.prototype.srcset", "srcset"],
            ["HTMLLinkElement.prototype.imageSrcset", "imagesrcset"]
        ];

        for (const [property, attribute] of reflectedProperties) {
            client.Trap(property, {
                get(ctx) {
                    const value = ctx.this.getAttribute(attribute);
                    return value == null ? "" : value;
                },
                set(ctx, value) {
                    // Element.setAttribute is Scramjet's canonical live
                    // attribute path: it applies htmlRules and stores the
                    // original value in the hidden scramjet-attr mirror.
                    ctx.this.setAttribute(attribute, String(value));
                }
            });
        }

        // Same-origin and about:blank children are created through this
        // callback, not through a Controller Frame. Propagate the same DOM
        // setter patch recursively into each child ScramjetClient.
        const init = client.init;
        const originalHookSubcontext = init?.hookSubcontext;
        if (
            init &&
            typeof originalHookSubcontext === "function" &&
            originalHookSubcontext.__streamJetSrcsetWrapped !== true
        ) {
            const wrappedHookSubcontext = function (...args) {
                const childClient = originalHookSubcontext.apply(this, args);
                installClient(childClient, clientCore);
                return childClient;
            };
            Object.defineProperty(wrappedHookSubcontext, "__streamJetSrcsetWrapped", {
                value: true
            });
            init.hookSubcontext = wrappedHookSubcontext;
        }

        patchedClients.add(client);
        return true;
    }

    /**
     * Install response rewriting plus per-client initialization for this
     * Controller Frame. Its fetch hook covers child-frame navigations; its
     * init hook patches the top-level Scramjet client before page scripts run.
     */
    function installFrame(frame, core) {
        const fetchHandler = frame?.fetchHandler;
        const htmlPostHook = fetchHandler?.hooks?.rewriter?.html?.post;
        const context = fetchHandler?.context;
        const initPostHook = frame?.hooks?.init?.post;

        if (
            !frame ||
            !htmlPostHook ||
            !initPostHook ||
            !context ||
            !core?.Tap ||
            typeof core.Tap.tap !== "function" ||
            typeof core.rewriteUrl !== "function"
        ) {
            return false;
        }
        if (patchedFrames.has(frame)) return true;
        if (!install(core)) return false;

        core.Tap.tap(htmlPostHook, ({ handler, meta }) => {
            if (handler?.root) {
                rewriteMirroredSrcsets(
                    handler.root,
                    context,
                    meta,
                    core.rewriteUrl
                );
            }
        });

        core.Tap.tap(initPostHook, ({ client, window: frameWindow }) => {
            const frameCore = frameWindow?.$scramjet || core;
            if (!installClient(client, frameCore)) {
                console.warn("[StreamJet images] Could not install client srcset setters.");
            }
        });

        patchedFrames.add(frame);
        return true;
    }

    return {
        parseSrcset,
        rewriteSrcset,
        install,
        installClient,
        installFrame
    };
});

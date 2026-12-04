import { t } from "../core/i18n.js";
import { fetchImagePrompt } from "./mediaActions.js";

/** The server reads prompts from the PNG `prompt` chunk (same source as prompt search). */
export function canShowPrompt(asset) {
    if (!asset || !asset.filename) return false;
    if (typeof asset.url === "string" && asset.url.startsWith("blob:")) return false;
    return /\.png$/i.test(asset.filename);
}

const ACCENT = "var(--primary, var(--p-primary-color, #fb923c))";
const FADE_HEIGHT = "140px";

/**
 * Text panel that fades in from the bottom of the fullscreen preview, on a dark gradient with a
 * gradient blur like the plugin's other frosted panels. It lists every text-carrying node
 * upstream of the image, in workflow order, each under its own node name.
 * The caller owns placement (append `element` to the preview container) and the toggle button.
 *
 * `getExecutedNodes(asset)` may return the ids of the nodes that really ran for the image,
 * which lets the server drop workflow branches that were skipped.
 */
export function createPromptPanel({ onVisibilityChange = () => {}, getExecutedNodes = () => null } = {}) {
    const element = document.createElement("div");
    element.className = "comfy-sidebar-preview-prompt";
    Object.assign(element.style, {
        position: "absolute", left: "6px", right: "6px", bottom: "0",
        display: "none", flexDirection: "column", maxHeight: "78%",
        // Tall on purpose: LLM-enhanced prompts run long. Side padding keeps the text clear of the
        // previous-image arrow on the left and the action panel in the bottom-right corner.
        padding: "120px 160px 28px 60px", boxSizing: "border-box",
        background: "linear-gradient(to top, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.88) 55%, rgba(0, 0, 0, 0.6) 80%, rgba(0, 0, 0, 0) 100%)",
        // The faded top edge must not swallow clicks meant for the image behind it.
        pointerEvents: "none", zIndex: "32"
    });

    // Gradient blur: the blur is strongest at the bottom and fades out with the dark gradient.
    const blurLayer = document.createElement("div");
    const fadeMask = `linear-gradient(to top, #000 calc(100% - ${FADE_HEIGHT}), transparent 100%)`;
    Object.assign(blurLayer.style, {
        position: "absolute", inset: "0", pointerEvents: "none",
        backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)",
        maskImage: fadeMask, WebkitMaskImage: fadeMask
    });

    const body = document.createElement("div");
    Object.assign(body.style, {
        position: "relative", overflowY: "auto", minHeight: "0",
        pointerEvents: "auto", userSelect: "text", WebkitUserSelect: "text", cursor: "text",
        color: "#e5e7eb", fontSize: "14px", lineHeight: "1.55", fontFamily: "sans-serif",
        scrollbarWidth: "thin", scrollbarColor: "#555 transparent"
    });
    // Keep clicks/drags on the text from reaching the zoom/compare handlers underneath.
    for (const type of ["click", "pointerdown", "mousedown", "dblclick"]) {
        body.addEventListener(type, (e) => e.stopPropagation());
    }
    element.append(blurLayer, body);

    let open = false;
    let loadToken = 0;
    const copyTimers = new WeakMap();

    const makeCopyButton = (text) => {
        const btn = document.createElement("span");
        btn.className = "pi pi-copy";
        btn.title = t("Copy");
        Object.assign(btn.style, {
            cursor: "pointer", fontSize: "12px", padding: "3px 4px", borderRadius: "4px",
            color: "#9ca3af", transition: "color 0.15s ease"
        });
        btn.onmouseenter = () => { if (btn.className === "pi pi-copy") btn.style.color = "#ffffff"; };
        btn.onmouseleave = () => { if (btn.className === "pi pi-copy") btn.style.color = "#9ca3af"; };
        btn.onclick = async (e) => {
            e.stopPropagation();
            try {
                await navigator.clipboard.writeText(text);
            } catch (err) {
                console.error("Comfy Sidebar: Failed to copy prompt", err);
                return;
            }
            btn.className = "pi pi-check";
            btn.style.color = "#4ade80";
            clearTimeout(copyTimers.get(btn));
            copyTimers.set(btn, setTimeout(() => {
                btn.className = "pi pi-copy";
                btn.style.color = "#9ca3af";
            }, 1500));
        };
        return btn;
    };

    const setMessage = (message) => {
        body.replaceChildren();
        const note = document.createElement("div");
        note.textContent = message;
        note.style.opacity = "0.65";
        note.style.fontStyle = "italic";
        body.appendChild(note);
    };

    // The node's own name, as a tinted pill so it stands apart from the prompt text under it.
    const makeNameTag = (title) => {
        const tag = document.createElement("span");
        tag.textContent = title || t("Prompt");
        Object.assign(tag.style, {
            display: "inline-block", maxWidth: "100%", padding: "1px 9px", borderRadius: "6px",
            fontSize: "12px", fontWeight: "600", lineHeight: "1.5", letterSpacing: "0.2px",
            color: `color-mix(in srgb, ${ACCENT} 80%, #ffffff)`,
            background: `color-mix(in srgb, ${ACCENT} 20%, transparent)`,
            border: `1px solid color-mix(in srgb, ${ACCENT} 45%, transparent)`,
            overflowWrap: "anywhere"
        });
        return tag;
    };

    const setNodes = (nodes, pruned, samplers) => {
        body.replaceChildren();
        nodes.forEach((node, index) => {
            const block = document.createElement("div");
            if (index > 0) {
                // A clear line where one node's text ends and the next one's begins.
                Object.assign(block.style, {
                    marginTop: "12px", paddingTop: "12px", borderTop: "1px solid rgba(255, 255, 255, 0.22)"
                });
            }

            const texts = node.texts || [];
            const head = document.createElement("div");
            Object.assign(head.style, { display: "flex", alignItems: "center", gap: "6px", marginBottom: "5px" });
            // Copy first, like a bullet point, so it is obvious which text it belongs to.
            head.append(makeCopyButton(texts.map(entry => entry.text).join("\n\n")), makeNameTag(node.title));
            block.appendChild(head);

            texts.forEach((entry, entryIndex) => {
                // A node with several text inputs names each one; a single text needs no label.
                if (texts.length > 1 && entry.name) {
                    const inputName = document.createElement("div");
                    inputName.textContent = entry.name;
                    Object.assign(inputName.style, {
                        fontSize: "11px", opacity: "0.55", marginTop: entryIndex ? "8px" : "0"
                    });
                    block.appendChild(inputName);
                }
                const text = document.createElement("div");
                text.textContent = entry.text;
                Object.assign(text.style, { whiteSpace: "pre-wrap", wordBreak: "break-word" });
                block.appendChild(text);
            });
            body.appendChild(block);
        });
        if (samplers > 1 && !pruned) {
            const note = document.createElement("div");
            note.textContent = t("No run record for this image: branches that were skipped may be listed too.");
            Object.assign(note.style, { marginTop: "12px", fontSize: "11px", opacity: "0.55", fontStyle: "italic" });
            body.appendChild(note);
        }
        body.scrollTop = 0;
    };

    async function load(asset) {
        const token = ++loadToken;
        // Keep the previous text on screen while the next image's prompt loads (no flicker
        // when stepping through a batch); only show a status line if there is nothing yet.
        if (!body.childElementCount) setMessage(t("Reading prompt..."));
        let executed = null;
        try { executed = getExecutedNodes(asset); } catch (err) { executed = null; }
        const result = await fetchImagePrompt(asset, executed);
        if (token !== loadToken || !open) return;
        const hasText = result.nodes.some(node => (node.texts || []).length);
        if (result.error) setMessage(t("Could not read the prompt."));
        else if (!hasText) setMessage(t("No prompt found in this image."));
        else setNodes(result.nodes, result.pruned, result.samplers);
    }

    const setOpen = (value) => {
        if (open === value) return;
        open = value;
        element.style.display = value ? "flex" : "none";
        onVisibilityChange(value);
    };

    return {
        element,
        get isOpen() { return open; },
        /** Opens the panel (or re-reads it for another image if it is already open). */
        show(asset) {
            setOpen(true);
            return load(asset);
        },
        hide() {
            loadToken++; // drop any in-flight load
            setOpen(false);
            body.replaceChildren();
        },
        toggle(asset) {
            if (open) this.hide();
            else this.show(asset);
        },
        destroy() {
            loadToken++;
            element.remove();
        }
    };
}

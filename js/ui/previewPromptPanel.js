import { t } from "../core/i18n.js";
import { fetchImagePrompt } from "./mediaActions.js";

/** The server reads prompts from the PNG `prompt` chunk (same source as prompt search). */
export function canShowPrompt(asset) {
    if (!asset || !asset.filename) return false;
    if (typeof asset.url === "string" && asset.url.startsWith("blob:")) return false;
    return /\.png$/i.test(asset.filename);
}

const ROLE_STYLES = {
    positive: { label: "Positive", color: "#86efac" },
    negative: { label: "Negative", color: "#fca5a5" },
    other: { label: "Prompt", color: "#9ca3af" }
};

/**
 * Text panel that fades in from the bottom of the fullscreen preview, on a dark gradient.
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
        display: "none", flexDirection: "column", maxHeight: "55%",
        // Leaves room for the preview's action panel in the bottom-right corner.
        padding: "64px 160px 24px 24px", boxSizing: "border-box",
        background: "linear-gradient(to top, rgba(0, 0, 0, 0.92) 0%, rgba(0, 0, 0, 0.8) 55%, rgba(0, 0, 0, 0) 100%)",
        // The faded top edge must not swallow clicks meant for the image behind it.
        pointerEvents: "none", zIndex: "32"
    });

    const body = document.createElement("div");
    Object.assign(body.style, {
        position: "relative", overflowY: "auto", minHeight: "0",
        pointerEvents: "auto", userSelect: "text", WebkitUserSelect: "text", cursor: "text",
        color: "#e5e7eb", fontSize: "13px", lineHeight: "1.5", fontFamily: "sans-serif",
        scrollbarWidth: "thin", scrollbarColor: "#555 transparent"
    });
    // Keep clicks/drags on the text from reaching the zoom/compare handlers underneath.
    for (const type of ["click", "pointerdown", "mousedown", "dblclick"]) {
        body.addEventListener(type, (e) => e.stopPropagation());
    }
    element.appendChild(body);

    let open = false;
    let loadToken = 0;
    const copyTimers = new WeakMap();

    const makeCopyButton = (text) => {
        const btn = document.createElement("span");
        btn.className = "pi pi-copy";
        btn.title = t("Copy");
        Object.assign(btn.style, {
            cursor: "pointer", fontSize: "12px", padding: "2px 4px", borderRadius: "4px",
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

    const smallCaps = (text, color) => {
        const label = document.createElement("span");
        label.textContent = text;
        Object.assign(label.style, {
            fontSize: "10px", fontWeight: "bold", letterSpacing: "0.8px",
            textTransform: "uppercase", color
        });
        return label;
    };

    const setSections = (sections, pruned) => {
        body.replaceChildren();
        const multiple = sections.length > 1;
        let first = true;
        for (const section of sections) {
            if (multiple) {
                const heading = smallCaps(section.title || (section.node ? `#${section.node}` : ""), "#cbd5e1");
                Object.assign(heading.style, {
                    display: "block", marginTop: first ? "0" : "14px", paddingBottom: "4px",
                    borderBottom: "1px solid rgba(255, 255, 255, 0.22)"
                });
                body.appendChild(heading);
            }
            for (const item of section.items || []) {
                const style = ROLE_STYLES[item.role] || ROLE_STYLES.other;
                const block = document.createElement("div");
                block.style.marginTop = first && !multiple ? "0" : "8px";
                first = false;

                const head = document.createElement("div");
                Object.assign(head.style, {
                    display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px"
                });
                head.append(smallCaps(t(style.label), style.color), makeCopyButton(item.text));

                const text = document.createElement("div");
                text.textContent = item.text;
                Object.assign(text.style, { whiteSpace: "pre-wrap", wordBreak: "break-word" });

                block.append(head, text);
                body.appendChild(block);
            }
        }
        if (multiple && !pruned) {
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
        const hasText = result.sections.some(section => (section.items || []).length);
        if (result.error) setMessage(t("Could not read the prompt."));
        else if (!hasText) setMessage(t("No prompt found in this image."));
        else setSections(result.sections, result.pruned);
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

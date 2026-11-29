import { t } from "../core/i18n.js";
import { fetchImagePrompt } from "./mediaActions.js";

/** The server reads prompts from the PNG `prompt` chunk (same as prompt search). */
export function canShowPrompt(asset) {
    if (!asset || !asset.filename) return false;
    if (typeof asset.url === "string" && asset.url.startsWith("blob:")) return false;
    return /\.png$/i.test(asset.filename);
}

/**
 * Text panel that fades in from the bottom of the fullscreen preview, on a dark gradient.
 * The caller owns placement (append `element` to the preview container) and the toggle button.
 */
export function createPromptPanel({ onVisibilityChange = () => {} } = {}) {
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
        scrollbarWidth: "thin", scrollbarColor: "#555 transparent", paddingRight: "36px"
    });
    // Keep clicks/drags on the text from reaching the zoom/compare handlers underneath.
    for (const type of ["click", "pointerdown", "mousedown", "dblclick"]) {
        body.addEventListener(type, (e) => e.stopPropagation());
    }

    const copyBtn = document.createElement("span");
    copyBtn.className = "pi pi-copy comfy-sidebar-preview-prompt-copy";
    copyBtn.title = t("Copy");
    Object.assign(copyBtn.style, {
        position: "absolute", top: "64px", right: "164px", width: "26px", height: "26px",
        display: "none", alignItems: "center", justifyContent: "center",
        borderRadius: "6px", fontSize: "13px", cursor: "pointer", pointerEvents: "auto",
        color: "#e2e8f0", background: "rgba(0, 0, 0, 0.55)", border: "1px solid rgba(255, 255, 255, 0.18)"
    });

    element.append(body, copyBtn);

    let open = false;
    let loadToken = 0;
    let currentTexts = [];
    let copyTimer = null;

    const setMessage = (message) => {
        currentTexts = [];
        body.replaceChildren();
        const note = document.createElement("div");
        note.textContent = message;
        note.style.opacity = "0.65";
        note.style.fontStyle = "italic";
        body.appendChild(note);
        copyBtn.style.display = "none";
    };

    const setTexts = (texts) => {
        currentTexts = texts;
        body.replaceChildren();
        texts.forEach((text, index) => {
            const block = document.createElement("div");
            block.textContent = text;
            Object.assign(block.style, { whiteSpace: "pre-wrap", wordBreak: "break-word" });
            if (index > 0) {
                Object.assign(block.style, {
                    marginTop: "10px", paddingTop: "10px",
                    borderTop: "1px solid rgba(255, 255, 255, 0.16)"
                });
            }
            body.appendChild(block);
        });
        copyBtn.style.display = "flex";
        body.scrollTop = 0;
    };

    copyBtn.onclick = async (e) => {
        e.stopPropagation();
        if (!currentTexts.length) return;
        try {
            await navigator.clipboard.writeText(currentTexts.join("\n\n"));
        } catch (err) {
            console.error("Comfy Sidebar: Failed to copy prompt", err);
            return;
        }
        copyBtn.className = "pi pi-check comfy-sidebar-preview-prompt-copy";
        copyBtn.style.color = "#4ade80";
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
            copyBtn.className = "pi pi-copy comfy-sidebar-preview-prompt-copy";
            copyBtn.style.color = "#e2e8f0";
        }, 1500);
    };
    for (const type of ["pointerdown", "mousedown"]) {
        copyBtn.addEventListener(type, (e) => e.stopPropagation());
    }

    async function load(asset) {
        const token = ++loadToken;
        // Keep the previous text on screen while the next image's prompt loads (no flicker
        // when stepping through a batch); only show a status line if there is nothing yet.
        if (!body.childElementCount) setMessage(t("Reading prompt..."));
        const result = await fetchImagePrompt(asset);
        if (token !== loadToken || !open) return;
        if (result.error) setMessage(t("Could not read the prompt."));
        else if (!result.texts.length) setMessage(t("No prompt found in this image."));
        else setTexts(result.texts);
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
            currentTexts = [];
            copyBtn.style.display = "none";
        },
        toggle(asset) {
            if (open) this.hide();
            else this.show(asset);
        },
        destroy() {
            loadToken++;
            clearTimeout(copyTimer);
            element.remove();
        }
    };
}

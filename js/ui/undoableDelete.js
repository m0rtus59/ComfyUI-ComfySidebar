import { t } from "../core/i18n.js";

/**
 * Deferred delete with an Undo toast.
 *
 * The card disappears right away, but nothing is touched (no file, no store state) until the
 * countdown ends. Undo just shows the card again, so it never needs a Recycle Bin restore.
 * If the page is closed during the countdown nothing was deleted, and the user can simply delete again.
 */

const DEFAULT_DELAY_MS = 6000;
const STYLE_ID = "comfy-sidebar-undo-styles";
const STACK_ID = "comfy-sidebar-undo-stack";
const HIDDEN_CLASS = "comfy-sidebar-pending-delete";

function ensureStack() {
    if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = `
            .${HIDDEN_CLASS} { display: none !important; }
            #${STACK_ID} {
                position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
                display: flex; flex-direction: column; gap: 8px; align-items: center;
                z-index: 99998; pointer-events: none;
            }
            .comfy-sidebar-undo-toast {
                position: relative; overflow: hidden; pointer-events: auto;
                display: flex; align-items: center; gap: 14px;
                padding: 10px 14px; min-width: 220px; max-width: 420px;
                background: var(--comfy-menu-bg, #18181b); color: var(--fg-color, #f4f4f5);
                border: 1px solid var(--border-color, rgba(255,255,255,0.15));
                border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.5);
                font-size: 13px; line-height: 1.4;
                animation: comfy-sidebar-undo-in 0.2s ease;
            }
            .comfy-sidebar-undo-toast span.msg { flex: 1; }
            .comfy-sidebar-undo-toast button {
                background: transparent; color: var(--p-primary-color, #60a5fa);
                border: 1px solid currentColor; border-radius: 4px;
                padding: 3px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
            }
            .comfy-sidebar-undo-toast button:hover { background: rgba(96,165,250,0.15); }
            .comfy-sidebar-undo-bar {
                position: absolute; left: 0; bottom: 0; height: 3px; width: 100%;
                background: var(--p-primary-color, #60a5fa); transform-origin: left center;
                animation-name: comfy-sidebar-undo-countdown;
                animation-timing-function: linear; animation-fill-mode: forwards;
            }
            @keyframes comfy-sidebar-undo-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }
            @keyframes comfy-sidebar-undo-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
        `;
        document.head.appendChild(style);
    }
    let stack = document.getElementById(STACK_ID);
    if (!stack) {
        stack = document.createElement("div");
        stack.id = STACK_ID;
        document.body.appendChild(stack);
    }
    return stack;
}

/**
 * @param {object} opts
 * @param {Element|Element[]} opts.elements  cards to hide while the countdown runs
 * @param {string} opts.message              toast text, e.g. "Deleted 3 files"
 * @param {() => Promise<boolean|void>} opts.commit  does the real work after the countdown.
 *        Return false when the delete could not be completed: the cards are shown again.
 * @param {number} [opts.delay]
 * @returns {{ undo: () => void, flush: () => Promise<void> }}
 */
export function runUndoableDelete({ elements, message, commit, delay = DEFAULT_DELAY_MS }) {
    const els = (Array.isArray(elements) ? elements : [elements]).filter(Boolean);
    els.forEach((el) => el.classList.add(HIDDEN_CLASS));

    const toast = document.createElement("div");
    toast.className = "comfy-sidebar-undo-toast";
    const text = document.createElement("span");
    text.className = "msg";
    text.textContent = message;
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.textContent = t("Undo");
    const bar = document.createElement("div");
    bar.className = "comfy-sidebar-undo-bar";
    bar.style.animationDuration = `${delay}ms`;
    toast.append(text, undoBtn, bar);
    ensureStack().appendChild(toast);

    let settled = false;
    let timer = null;

    const show = () => els.forEach((el) => el.classList.remove(HIDDEN_CLASS));
    const closeToast = () => toast.remove();

    const undo = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        show();
        closeToast();
    };

    const flush = async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        closeToast();
        let ok = true;
        try {
            ok = (await commit()) !== false;
        } catch (err) {
            console.error("Comfy Sidebar: delete failed", err);
            ok = false;
        }
        if (!ok) show();
    };

    undoBtn.onclick = undo;
    timer = setTimeout(flush, delay);
    return { undo, flush };
}

export function undoMessage(count, { disk = false } = {}) {
    if (disk) return t("Deleting {count} file(s)...", { count });
    return t("Removed {count} item(s)", { count });
}

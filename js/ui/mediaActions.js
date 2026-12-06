import { api } from "/scripts/api.js";
import { fetchComfy } from "../core/apiFetch.js";
import { app } from "/scripts/app.js";
import { getSetting, setSetting } from "../core/settings.js";
import { SettingIds } from "../core/constants.js";
import { askTrashFallback } from "./deleteFallbackDialog.js";
import { showNotification } from "../utils/nodeRenumber.js";
import { t } from "../core/i18n.js";

export async function copyImageToClipboard(src) {
    try {
        const res = await fetchComfy(src);
        let blob = await res.blob();
        if (blob.type !== "image/png") {
            const img = new Image();
            img.crossOrigin = "anonymous";
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = reject;
                img.src = src;
            });
            const canvas = document.createElement("canvas");
            canvas.width = img.naturalWidth || img.width;
            canvas.height = img.naturalHeight || img.height;
            canvas.getContext("2d").drawImage(img, 0, 0);
            blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        }
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return true;
    } catch (err) {
        console.error("Comfy Sidebar: Failed to copy image to clipboard", err);
        return false;
    }
}

export async function openFileOrFolder(img) {
    if (!img) return;

    try {
        const res = await api.fetchApi("/comfy-sidebar/open-folder", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                filename: img.filename,
                subfolder: img.subfolder || "",
                type: img.type || "output"
            })
        });
        if (res.ok) return;
    } catch (e) {}

    const src = img.url || `/view?filename=${encodeURIComponent(img.filename)}&type=${img.type || 'output'}&subfolder=${encodeURIComponent(img.subfolder || '')}`;
    const a = document.createElement("a");
    a.href = src;
    a.target = "_blank";
    a.download = img.filename || "file";
    document.body.appendChild(a);
    a.click();
    a.remove();
}

const CLEAN_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i;
// Video and audio are remuxed with ffmpeg on the server, so they depend on it being installed.
const CLEAN_MEDIA_EXTENSIONS = /\.(mp4|webm|mov|mkv|flac|mp3|ogg|wav|m4a)$/i;

let ffmpegAvailable = null; // unknown until the server answers; assumed available meanwhile
api.fetchApi("/comfy-sidebar/capabilities")
    .then(res => (res.ok ? res.json() : null))
    .then(data => { if (data) ffmpegAvailable = !!data.ffmpeg; })
    .catch(() => {});

/** True for real files on disk in a format whose metadata the server can strip. */
export function canDownloadClean(asset) {
    if (!asset || !asset.filename) return false;
    if (typeof asset.url === "string" && asset.url.startsWith("blob:")) return false;
    if (CLEAN_IMAGE_EXTENSIONS.test(asset.filename)) return true;
    return CLEAN_MEDIA_EXTENSIONS.test(asset.filename) && ffmpegAvailable !== false;
}

/** Downloads the file with its embedded metadata (prompt, workflow, EXIF...) removed. */
export async function downloadCleanFile(asset) {
    if (!canDownloadClean(asset)) return false;
    try {
        const res = await api.fetchApi("/comfy-sidebar/download-clean", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                filename: asset.filename,
                subfolder: asset.subfolder || "",
                type: asset.type || "output"
            })
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = res.headers.get("X-Clean-Filename")
            || asset.filename.replace(/(\.[^.]+)$/, "_clean$1");
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        return true;
    } catch (err) {
        console.error("Comfy Sidebar: Failed to download file without metadata", err);
        showNotification(t("Could not download the file without metadata."), "error", t("Download Without Metadata"));
        return false;
    }
}

/**
 * Ctrl-mode card action: download without metadata. `getAsset` is called on click so
 * cards that switch between images always act on the one currently shown.
 * Hidden by CSS outside Ctrl mode (see styles.js); callers toggle `display` per asset.
 */
export function createCleanDownloadButton(getAsset) {
    const btn = document.createElement("span");
    btn.className = "pi pi-download comfy-sidebar-card-action-btn comfy-sidebar-btn-clean";
    btn.title = t("Download Without Metadata");
    const label = document.createElement("span");
    label.className = "comfy-sidebar-clean-label";
    label.textContent = t("No Meta");
    btn.appendChild(label);
    btn.onclick = async (ev) => {
        ev.stopPropagation();
        if (btn._busy) return;
        btn._busy = true;
        btn.style.opacity = "0.5";
        try {
            await downloadCleanFile(getAsset());
        } finally {
            btn._busy = false;
            btn.style.opacity = "";
        }
    };
    return btn;
}

/** Shows/hides a clean-download button for the given asset (inline !important beats the CSS rules). */
export function syncCleanDownloadButton(btn, asset) {
    if (!btn) return;
    if (canDownloadClean(asset)) btn.style.removeProperty("display");
    else btn.style.setProperty("display", "none", "important");
}

/** Files ComfyUI can read an embedded workflow from (images, video and audio it saved). */
export function canOpenAsWorkflow(asset) {
    if (!asset || !asset.filename) return false;
    if (typeof asset.url === "string" && asset.url.startsWith("blob:")) return false;
    return /\.(png|webp|mp4|webm|mov|flac|mp3|ogg)$/i.test(asset.filename);
}

/**
 * Loads a generated image into ComfyUI exactly as if it had been dropped on the canvas
 * (a PNG with an embedded workflow opens in its own workflow tab).
 */
export async function openAssetAsWorkflow(asset) {
    if (!asset || !asset.filename) return false;
    try {
        const src = `/view?filename=${encodeURIComponent(asset.filename)}&type=${asset.type || "output"}&subfolder=${encodeURIComponent(asset.subfolder || "")}`;
        const res = await fetchComfy(src);
        if (!res.ok) return false;
        const blob = await res.blob();
        const file = new File([blob], asset.filename, { type: blob.type });
        if (app.handleFile) await app.handleFile(file);
        else if (app.canvas?.handleDropItem) app.canvas.handleDropItem({ getAsFile: () => file });
        else return false;
        return true;
    } catch (err) {
        console.error("Comfy Sidebar: Failed to open image as workflow", err);
        return false;
    }
}

/**
 * The text-carrying nodes upstream of a PNG's image, in workflow order (first inputs first):
 * [{ node, title, texts: [{ name, text }] }]. `executedNodes` (ids that actually ran for this
 * image, when known) lets the server leave out workflow branches that were skipped.
 */
export async function fetchImagePrompt(asset, executedNodes = null) {
    const empty = { nodes: [], found: false, pruned: false, samplers: 0 };
    if (!asset || !asset.filename) return empty;
    try {
        const body = {
            filename: asset.filename,
            subfolder: asset.subfolder || "",
            type: asset.type || "output"
        };
        if (Array.isArray(executedNodes) && executedNodes.length) body.executed = executedNodes;
        const res = await api.fetchApi("/comfy-sidebar/image-prompt", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        if (!res.ok) return { ...empty, error: true };
        const data = await res.json();
        return {
            nodes: Array.isArray(data.nodes) ? data.nodes : [],
            found: !!data.found,
            pruned: !!data.pruned,
            samplers: Number(data.samplers) || 0
        };
    } catch (err) {
        console.error("Comfy Sidebar: Failed to read image prompt", err);
        return { ...empty, error: true };
    }
}

/**
 * Deletes a generated file on the server.
 * Resolves to "trashed" / "deleted" on success, "missing" if the file was already gone,
 * or null if it could not be deleted (error, or the user cancelled the trash-failed dialog).
 *
 * If the Recycle Bin can't be used the server refuses to delete (HTTP 409) rather than silently
 * deleting permanently; we then ask the user whether to turn on direct deletion or retry
 * after fixing send2trash.
 */
export async function deleteFileOnServer(fileItem, { suppressDialog = false, endpoint = "/comfy-sidebar/delete-file" } = {}) {
    if (!fileItem || !fileItem.filename) return null;
    let permanent = !!getSetting(SettingIds.PERMANENT_DELETE, false);

    for (let attempt = 0; attempt < 5; attempt++) {
        let res;
        let data = {};
        try {
            res = await fetchComfy(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    filename: fileItem.filename,
                    subfolder: fileItem.subfolder || "",
                    type: fileItem.type || "output",
                    permanent
                })
            });
            data = await res.json().catch(() => ({}));
        } catch (e) {
            console.error("Comfy Sidebar: Failed to delete file on server", e);
            return null;
        }

        if (res.ok) return data.action || (permanent ? "deleted" : "trashed");
        if (res.status === 404) return "missing"; // already gone (e.g. temp folder was cleared)

        if (data.code === "queue_busy") return "busy";

        const trashProblem = !permanent && (data.code === "trash_unavailable" || data.code === "trash_failed");
        if (!trashProblem) {
            console.error("Comfy Sidebar: Failed to delete file on server", data.error || res.statusText);
            return null;
        }
        if (suppressDialog) return null; // the user already said "cancel" for this batch

        const choice = await askTrashFallback({
            filename: fileItem.filename,
            code: data.code,
            error: data.error,
            python: data.python
        });

        if (choice === "permanent") {
            setSetting(SettingIds.PERMANENT_DELETE, true);
            permanent = true;
        } else if (choice !== "retry") {
            return null;
        }
    }
    return null;
}

export function createDeleteTally() {
    return { deleted: 0, blocked: 0, lastAction: "trashed", cancelled: false };
}

/**
 * Deletes files one by one and records the outcome in `tally`.
 * Returns true when nothing was left undeleted. Files that were already gone count as done.
 * After one cancelled Recycle Bin dialog the tally remembers it, so a batch never asks twice.
 */
export async function deleteFilesIntoTally(files, tally) {
    let blockedHere = 0;
    for (const file of files) {
        const action = await deleteFileOnServer(file, { suppressDialog: tally.cancelled });
        if (action === "trashed" || action === "deleted") {
            tally.deleted++;
            tally.lastAction = action;
        } else if (action !== "missing") {
            tally.blocked++;
            blockedHere++;
            tally.cancelled = true;
        }
    }
    return blockedHere === 0;
}

export function notifyDeleteTally(tally, title = "Delete Files", blockedMessage = "Could not delete {count} file(s). The card was kept.") {
    if (tally.deleted > 0) {
        const msg = tally.lastAction === "trashed"
            ? t("Moved {count} file(s) to Recycle Bin.", { count: tally.deleted })
            : t("Permanently deleted {count} file(s).", { count: tally.deleted });
        showNotification(msg, "success", title);
    }
    if (tally.blocked > 0) {
        showNotification(t(blockedMessage, { count: tally.blocked }), "warn", title);
    }
}

/**
 * Deletes several files from disk and tells the user what happened.
 * Returns true when nothing was left undeleted. Files that were already gone count as done.
 * Callers must keep their card when this returns false (e.g. the user cancelled the dialog),
 * otherwise the card would vanish while its files are still on disk.
 */
export async function deleteFilesWithFeedback(files, title = "Delete Files") {
    const tally = createDeleteTally();
    const ok = await deleteFilesIntoTally(files, tally);
    notifyDeleteTally(tally, title);
    return ok;
}

export async function moveTempImageToOutput(fileItem) {
    if (!fileItem || !fileItem.filename || fileItem.type !== "temp") return null;
    try {
        const res = await api.fetchApi("/comfy-sidebar/move-temp-to-output", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                filename: fileItem.filename,
                subfolder: fileItem.subfolder || "",
                type: fileItem.type
            })
        });
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            console.error("Comfy Sidebar: Failed to move temp image", data.error || res.statusText);
            return null;
        }
        return await res.json();
    } catch (err) {
        console.error("Comfy Sidebar: Failed to move temp image", err);
        return null;
    }
}

export function updateMovedImageReferences(value, oldImage, moved) {
    const oldFilename = oldImage?.filename;
    const oldSubfolder = oldImage?.subfolder || "";
    if (!value || !oldFilename || !moved?.filename) return;

    const visit = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) {
            obj.forEach(visit);
            return;
        }
        if (obj.filename === oldFilename &&
            (obj.subfolder || "") === oldSubfolder &&
            (obj.type || "temp") === "temp") {
            obj.filename = moved.filename;
            obj.subfolder = moved.subfolder || "";
            obj.type = moved.type || "output";
            if (obj.url && !obj.url.startsWith("blob:")) delete obj.url;
        }
        Object.values(obj).forEach(visit);
    };

    visit(value);
}

export function removeImageFromNodeOutputs(nodeOutputs, targetImg) {
    if (!nodeOutputs || !targetImg || !targetImg.filename) return;

    const scanAndRemove = (obj) => {
        if (!obj || typeof obj !== "object") return;
        for (const key in obj) {
            const val = obj[key];
            if (Array.isArray(val)) {
                for (let i = val.length - 1; i >= 0; i--) {
                    const item = val[i];
                    if (item && typeof item === "object") {
                        if (item.filename === targetImg.filename && (item.subfolder || "") === (targetImg.subfolder || "")) {
                            val.splice(i, 1);
                        } else {
                            scanAndRemove(item);
                        }
                    } else if (typeof item === "string" && (item === targetImg.filename || item.endsWith("/" + targetImg.filename))) {
                        val.splice(i, 1);
                    }
                }
            } else if (typeof val === "object") {
                scanAndRemove(val);
            }
        }
    };

    for (const nodeId in nodeOutputs) {
        scanAndRemove(nodeOutputs[nodeId]);
    }
}

export function findNodeIdForImage(state, img) {
    if (!state || !state.nodeOutputs || !img) return null;
    for (const nodeId in state.nodeOutputs) {
        const out = state.nodeOutputs[nodeId];
        for (const key in out) {
            const val = out[key];
            if (Array.isArray(val)) {
                if (val.some(i => i && typeof i === "object" && i.filename === img.filename && (i.subfolder || "") === (img.subfolder || ""))) {
                    return nodeId;
                }
            } else if (val && typeof val === "object" && val.filename === img.filename && (val.subfolder || "") === (img.subfolder || "")) {
                return nodeId;
            }
        }
    }
    return null;
}
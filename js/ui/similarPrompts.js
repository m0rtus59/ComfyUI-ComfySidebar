import { api } from "/scripts/api.js";
import { t } from "../core/i18n.js";
import { deleteFileOnServer } from "./mediaActions.js";
import { runUndoableDelete, undoMessage } from "./undoableDelete.js";
import { attachDeleteConfirmation, setupSpotlightTracker } from "../utils/utils.js";
import { showNotification } from "../utils/notify.js";
import { renderCardImages } from "./mediaPreview.js";
import { SidebarOverlay } from "../utils/overlay.js";

export async function openSimilarPromptsDialog(currentSubfolder = "") {
    let requestId = 0;
    let requestController = null;
    let debounce = null;
    let searchQuery = "";

    const closeGroupViewer = () => {
        requestController?.abort();
        clearTimeout(debounce);
    };

    // The group viewer shares the same overlay system as fullscreen previews.
    // A preview opened from a card is appended later and becomes the top layer.
    const overlay = new SidebarOverlay({
        className: "comfy-sidebar-similar-prompts-overlay",
        background: "rgba(0, 0, 0, 0.58)",
        zIndex: 1000,
        onUserClose: closeGroupViewer
    });

    // Render directly on the shared overlay. Its bounds already account for
    // open sidebars, so the group UI naturally uses the remaining workspace.
    const content = document.createElement("div");
    Object.assign(content.style, {
        position: "absolute", inset: "0", width: "100%", height: "100%",
        minHeight: "0", display: "flex", flexDirection: "column", gap: "12px",
        padding: "20px 24px", boxSizing: "border-box", font: "inherit",
        pointerEvents: "auto", userSelect: "auto", overflow: "hidden", zIndex: "20"
    });

    const heading = document.createElement("div");
    Object.assign(heading.style, {
        display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flex: "none"
    });
    const title = document.createElement("strong");
    title.textContent = t("Similar prompt groups");
    const status = document.createElement("span");
    Object.assign(status.style, { marginLeft: "auto", marginRight: "44px", fontSize: "11px", opacity: "0.65" });
    // SidebarOverlay supplies the same round close control used by previews.
    heading.append(title, status);

    const controls = document.createElement("div");
    Object.assign(controls.style, {
        display: "flex", alignItems: "center", flexWrap: "wrap", gap: "18px",
        fontSize: "12px", flex: "none", padding: "4px 0"
    });
    // Same filter as the Gallery: matches filenames and prompt metadata of the PNGs, and only the
    // matching images are grouped by similarity.
    const searchBox = document.createElement("div");
    Object.assign(searchBox.style, {
        display: "flex", alignItems: "center", flex: "1 1 220px", maxWidth: "340px", minWidth: "160px",
        background: "var(--card, var(--secondary, var(--comfy-input-bg, #181818)))",
        border: "1px solid var(--border, var(--border-color, #555))", borderRadius: "4px",
        padding: "2px 8px", boxSizing: "border-box", height: "26px"
    });
    const searchIcon = document.createElement("span");
    searchIcon.className = "pi pi-search";
    Object.assign(searchIcon.style, { fontSize: "11px", opacity: "0.6", marginRight: "6px" });
    const searchInput = document.createElement("input");
    Object.assign(searchInput, { type: "text", placeholder: t("Search filenames or prompt metadata...") });
    Object.assign(searchInput.style, {
        flex: "1", minWidth: "0", background: "transparent", border: "none", outline: "none",
        color: "var(--comfy-input-color, var(--fg-color, #eee))", fontSize: "11px", padding: "0"
    });
    const searchClear = document.createElement("span");
    searchClear.className = "pi pi-times comfy-sidebar-icon-btn";
    searchClear.title = t("Clear & Close Search");
    Object.assign(searchClear.style, { marginLeft: "6px", display: "none" });
    searchBox.append(searchIcon, searchInput, searchClear);
    controls.appendChild(searchBox);

    const thresholdLabel = document.createElement("label");
    thresholdLabel.textContent = t("Similarity threshold");
    Object.assign(thresholdLabel.style, { display: "flex", alignItems: "center", gap: "10px", lineHeight: "1" });
    const threshold = document.createElement("input");
    threshold.type = "range";
    threshold.min = "25";
    threshold.max = "90";
    threshold.step = "5";
    const savedSettings = (() => {
        try { return JSON.parse(localStorage.getItem("comfy-sidebar-similar-prompts-settings-v1") || "{}"); }
        catch (_) { return {}; }
    })();
    threshold.value = String(Math.max(25, Math.min(90, Number(savedSettings.threshold) || 55)));
    Object.assign(threshold.style, { verticalAlign: "middle", accentColor: "var(--primary, var(--p-primary-color, var(--primary-color, var(--accent, currentColor))))", cursor: "pointer" });
    const thresholdValue = document.createElement("span");
    Object.assign(thresholdValue.style, { alignSelf: "center", minWidth: "34px", fontVariantNumeric: "tabular-nums" });
    thresholdValue.textContent = threshold.value + "%";
    thresholdLabel.append(threshold, thresholdValue);
    controls.appendChild(thresholdLabel);

    const cardSizeLabel = document.createElement("label");
    cardSizeLabel.textContent = t("Card size");
    Object.assign(cardSizeLabel.style, { display: "flex", alignItems: "center", gap: "10px", lineHeight: "1" });
    const cardSize = document.createElement("input");
    cardSize.type = "range";
    cardSize.min = "100";
    cardSize.max = "280";
    cardSize.step = "10";
    cardSize.value = String(Math.max(100, Math.min(280, Number(savedSettings.cardSize) || 150)));
    Object.assign(cardSize.style, { verticalAlign: "middle", accentColor: "var(--primary, var(--p-primary-color, var(--primary-color, var(--accent, currentColor))))", cursor: "pointer" });
    cardSizeLabel.appendChild(cardSize);
    controls.appendChild(cardSizeLabel);

    const results = document.createElement("div");
    Object.assign(results.style, {
        overflowY: "auto", minHeight: "0", flex: "1", paddingRight: "4px",
        display: "flex", flexDirection: "column", gap: "12px"
    });
    content.append(heading, controls, results);
    overlay.container.appendChild(content);
    overlay.addCleanup(closeGroupViewer);
    setupSpotlightTracker(results, ".comfy-sidebar-card");

    const saveSettings = () => {
        try {
            localStorage.setItem("comfy-sidebar-similar-prompts-settings-v1", JSON.stringify({
                threshold: Number(threshold.value),
                cardSize: Number(cardSize.value)
            }));
        } catch (_) {}
    };
    // Justified-row layout: cards flow left to right and wrap like text, each
    // sized from its real aspect ratio so every card in a row shares a height
    // and each row fills the width. (Vertical masonry columns looked odd here
    // because the groups are wide and short, so we read them row by row.)
    // Dimensions come from the server, so layout is exact before images load.
    const GAP = 8;
    const ROW_HEIGHT_PER_SIZE = 1.5; // slider value -> target row height in px
    let groupViews = [];
    let cardChrome = null; // horizontal/vertical padding+border of a card
    const measureChrome = (card) => {
        const cs = getComputedStyle(card);
        const px = (v) => parseFloat(v) || 0;
        return {
            h: px(cs.paddingLeft) + px(cs.paddingRight) + px(cs.borderLeftWidth) + px(cs.borderRightWidth),
            v: px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth)
        };
    };
    const sizeCard = (card) => {
        const rowHeight = Number(cardSize.value) * ROW_HEIGHT_PER_SIZE;
        const chrome = cardChrome || { h: 18, v: 18 };
        const basis = card._aspect * Math.max(20, rowHeight - chrome.v) + chrome.h;
        // Grow in proportion to width so cards in a row keep equal heights.
        card.style.flex = `${basis} 1 ${basis}px`;
    };
    const resizeAllCards = () => {
        const sample = groupViews.flatMap(view => view.cards)[0];
        if (sample?.isConnected) cardChrome = measureChrome(sample);
        groupViews.forEach(view => view.cards.forEach(sizeCard));
    };
    const updateCardSize = () => {
        resizeAllCards();
        saveSettings();
    };
    cardSize.addEventListener("input", updateCardSize);

    const loadGroups = async () => {
        if (requestController) requestController.abort();
        const controller = new AbortController();
        requestController = controller;
        const id = ++requestId;
        status.textContent = t("Scanning prompts...");
        // The previous results stay on screen while the new scan runs; a ring around the close
        // button shows that something is happening (a scan of a big folder can take a while).
        overlay.closeBtn.classList.add("comfy-sidebar-busy");
        thresholdValue.textContent = threshold.value + "%";
        try {
            const params = new URLSearchParams({
                subfolder: currentSubfolder,
                threshold: (Number(threshold.value) / 100).toFixed(2)
            });
            if (searchQuery) params.set("search", searchQuery);
            const response = await api.fetchApi("/comfy-sidebar/gallery/similar-prompts?" + params.toString(), {
                signal: controller.signal
            });
            if (!response.ok) throw new Error("HTTP " + response.status);
            const data = await response.json();
            if (id !== requestId || overlay.destroyed) return;
            results.replaceChildren();
            groupViews = [];
            status.textContent = t("{count} groups · {scanned} PNGs scanned", {
                count: data.groups?.length || 0, scanned: data.scanned || 0
            });
            if (!data.groups?.length) {
                const empty = document.createElement("div");
                empty.textContent = t("No similar prompt groups found at this threshold.");
                empty.style.cssText = "padding:28px;text-align:center;opacity:.65;font-size:12px";
                results.appendChild(empty);
                return;
            }

            data.groups.forEach((group, groupIndex) => {
                const section = document.createElement("section");
                Object.assign(section.style, {
                    border: "1px solid var(--border-color, rgba(255,255,255,.12))",
                    borderRadius: "8px", padding: "10px", display: "flex",
                    flexDirection: "column", gap: "8px"
                });
                const groupHeader = document.createElement("div");
                Object.assign(groupHeader.style, {
                    display: "flex", justifyContent: "space-between", fontSize: "11px", opacity: ".8"
                });
                const groupName = document.createElement("strong");
                const view = { grid: null, cards: [] };
                const updateGroupTitle = () => {
                    groupName.textContent = t("Group") + " " + (groupIndex + 1) + " · " + view.cards.length + " " + t("images");
                };
                const removeCard = (card) => {
                    card.remove();
                    const at = view.cards.indexOf(card);
                    if (at >= 0) view.cards.splice(at, 1);
                    if (!view.cards.length) {
                        section.remove();
                        groupViews = groupViews.filter(v => v !== view);
                    } else {
                        updateGroupTitle();
                    }
                };
                const score = document.createElement("span");
                score.textContent = group.similarity + "% " + t("similarity");
                groupHeader.append(groupName, score);

                const grid = document.createElement("div");
                grid.className = "comfy-sidebar-similar-grid";
                Object.assign(grid.style, {
                    display: "flex", flexWrap: "wrap", gap: GAP + "px", alignItems: "flex-start", width: "100%"
                });
                view.grid = grid;
                // Zero-height spacer soaking up the free space on the last row so
                // it keeps natural card sizes instead of stretching to full width.
                const tailSpacer = document.createElement("div");
                Object.assign(tailSpacer.style, {
                    flex: "1000000 1 0px", height: "0", marginTop: "-" + GAP + "px"
                });

                const previewAssets = group.items.map(item => ({
                    filename: item.filename,
                    subfolder: item.subfolder || "",
                    type: "output"
                }));

                group.items.forEach((item, itemIndex) => {
                    const card = document.createElement("div");
                    card.className = "comfy-sidebar-card completed";
                    Object.assign(card.style, {
                        position: "relative", cursor: "pointer", minWidth: "0", boxSizing: "border-box"
                    });
                    card._aspect = item.width > 0 && item.height > 0 ? item.width / item.height : 1;

                    const previewUrl = "/view?filename=" + encodeURIComponent(item.filename) +
                        "&type=output&subfolder=" + encodeURIComponent(item.subfolder || "");
                    const gridContent = document.createElement("div");
                    gridContent.style.width = "100%";
                    // Reserve the right height before the image arrives.
                    if (item.width > 0 && item.height > 0) gridContent.style.aspectRatio = item.width + " / " + item.height;
                    const cardObj = {
                        element: card,
                        grid: gridContent,
                        dimEl: null,
                        currentImageIndex: 0,
                        firstImgElement: null
                    };
                    const asset = {
                        filename: item.filename,
                        subfolder: item.subfolder || "",
                        type: "output",
                        url: previewUrl
                    };
                    previewAssets[itemIndex]._onPreviewAssetDeleted = () => removeCard(card);
                    // Use Gallery's media renderer so the image keeps its native
                    // aspect ratio and the spotlight remains on the card surface.
                    renderCardImages(cardObj, {
                        pid: `similar-${groupIndex}-${item.filename}`,
                        images: [asset],
                        _previewImages: previewAssets,
                        workflow: null
                    });

                    const nameBadge = document.createElement("div");
                    nameBadge.className = "comfy-sidebar-card-filename-badge";
                    nameBadge.textContent = item.filename;
                    nameBadge.title = item.filename;

                    const actions = document.createElement("div");
                    actions.className = "comfy-sidebar-hover-panel";
                    Object.assign(actions.style, {
                        position: "absolute", bottom: "4px", right: "4px",
                        flexDirection: "column", gap: "4px", zIndex: "20"
                    });
                    const deleteButton = document.createElement("span");
                    deleteButton.className = "pi pi-trash comfy-sidebar-card-action-btn comfy-sidebar-btn-del";
                    attachDeleteConfirmation(deleteButton, {
                        idleTitle: t("Delete file"),
                        confirmTitle: t("Click again to confirm deleting file"),
                        confirmDiskTitle: t("Ctrl+Click again to delete file from DISK / TRASH"),
                        onConfirm: () => {
                            runUndoableDelete({
                                elements: card,
                                message: undoMessage(1, { disk: true }),
                                commit: async () => {
                                    const action = await deleteFileOnServer({
                                        filename: item.filename,
                                        subfolder: item.subfolder || "",
                                        type: "output"
                                    });
                                    if (!action) return false;
                                    if (action !== "missing") {
                                        showNotification(
                                            action === "trashed" ? t("Moved file to Recycle Bin.") : t("Permanently deleted file."),
                                            "success", t("Delete File")
                                        );
                                    }
                                    removeCard(card);
                                }
                            });
                        }
                    });
                    actions.appendChild(deleteButton);
                    card.append(gridContent, nameBadge, actions);
                    view.cards.push(card);
                    sizeCard(card);
                    grid.appendChild(card);
                });
                grid.appendChild(tailSpacer);
                updateGroupTitle();
                section.append(groupHeader, grid);
                results.appendChild(section);
                groupViews.push(view);
                if (!cardChrome) resizeAllCards();
            });
        } catch (error) {
            if (error?.name === "AbortError" || id !== requestId) return;
            // Results from before the failed scan would be misleading.
            results.replaceChildren();
            groupViews = [];
            status.textContent = t("Could not scan prompts");
            const message = document.createElement("div");
            message.textContent = error?.message || String(error);
            message.style.cssText = "padding:20px;color:var(--error-text,#f87171);font-size:12px";
            results.appendChild(message);
        } finally {
            if (requestController === controller) requestController = null;
            if (id === requestId) {
                searchIcon.className = "pi pi-search";
                overlay.closeBtn.classList.remove("comfy-sidebar-busy");
            }
        }
    };

    const applySearch = () => {
        searchQuery = searchInput.value.trim();
        searchClear.style.display = searchInput.value ? "" : "none";
        searchIcon.className = "pi pi-spin pi-spinner";
        clearTimeout(debounce);
        debounce = setTimeout(loadGroups, 350);
    };
    searchInput.addEventListener("input", applySearch);
    searchClear.onclick = (e) => {
        e.stopPropagation();
        searchInput.value = "";
        applySearch();
        searchInput.focus();
    };
    searchInput.addEventListener("keydown", (e) => {
        // Esc clears an active search first; with an empty box it closes the view as usual.
        if (e.key === "Escape" && searchInput.value) {
            e.preventDefault();
            e.stopPropagation();
            searchInput.value = "";
            applySearch();
        }
    });

    threshold.addEventListener("input", () => {
        thresholdValue.textContent = threshold.value + "%";
        saveSettings();
        clearTimeout(debounce);
        debounce = setTimeout(loadGroups, 250);
    });

    await loadGroups();
    return overlay;
}

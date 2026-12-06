import { api } from "/scripts/api.js";
import { store } from "../core/store.js";
import { PromptStatus, SettingIds } from "../core/constants.js";
import { createPromptState, activatePrompt, updatePromptProgress, updateWorkflowProgress } from "../core/promptState.js";
import { syncQueue, concludeRun, initSessionAndHistory, clearCancelledOrFailed } from "./queueService.js";
import { findImagesInOutputs, findTextsInOutputs } from "../utils/utils.js";
import { updateActiveComparisonPreview, isRuntimePreviewEnabled, focusRuntimePreviewTarget, getActiveComparisonViewer, showFullscreenPreview } from "../utils/comparison.js";
import { getSetting } from "../core/settings.js";

export function setupExecutionTracker(onTargetedProgressUpdate) {
    const onStatus = () => syncQueue();

    const onReconnected = async () => {
        console.log("Comfy Sidebar: Server reconnected, syncing state and history");
        await initSessionAndHistory();
        await syncQueue();
    };

    const onExecutionStart = (e) => {
        const autoClear = getSetting(SettingIds.AUTO_CLEAR_INTERRUPTED, false);
        if (autoClear) {
            clearCancelledOrFailed();
        }

        const pid = String(e.detail.prompt_id);
        store.setActivePromptId(pid);

        const existing = store.getPrompt(pid);
        const workflowId = e.detail?.workflow_id || existing?.workflowId || null;
        const knownWorkflow = existing?.workflow || null;

        if (existing) {
            activatePrompt(existing, { workflow: knownWorkflow, workflowId });
            store.updatePrompt(pid, existing);
        } else {
            const seq = store.nextSequence();
            const newState = createPromptState(pid, {
                status: PromptStatus.ACTIVE,
                images: [],
                progress: 0,
                progressText: "Processing...",
                timestamp: seq,
                workflow: knownWorkflow,
                workflowId,
                startTime: Date.now()
            });
            store.setPrompt(pid, newState);
        }

        if (isRuntimePreviewEnabled()) {
            focusRuntimePreviewTarget();
        }

        syncQueue();
    };

    const onProgress = (e) => {
        const pid = e.detail.prompt_id ? String(e.detail.prompt_id) : null;
        if (pid && store.hasPrompt(pid)) {
            const prompt = store.getPrompt(pid);
            const percent = Math.round((e.detail.value / e.detail.max) * 100);
            updatePromptProgress(prompt, percent);
            store.updatePrompt(pid, prompt, { throttleSave: true });

            if (typeof onTargetedProgressUpdate === "function") {
                onTargetedProgressUpdate(pid, percent, prompt.activeNodeName);
            }
        } else if (pid && !store.hasPrompt(pid)) {
            syncQueue();
        }
    };

    const onExecuting = (e) => {
        const nodeId = e.detail;
        const showWorkingNode = getSetting(SettingIds.SHOW_WORKING_NODE_NAME, true);
        const activePid = store.ui.currentlyActivePromptId;

        if (activePid && store.hasPrompt(activePid)) {
            const prompt = store.getPrompt(activePid);
            if (nodeId) {
                // A new node starts at 0: nodes without steps never report progress, which would leave
                // the previous node's 100% on the bar.
                if (prompt.activeNodeId !== String(nodeId)) updatePromptProgress(prompt, 0);
                prompt.activeNodeId = String(nodeId);
                if (!Array.isArray(prompt.executedNodes)) prompt.executedNodes = [];
                if (!prompt.executedNodes.includes(prompt.activeNodeId)) prompt.executedNodes.push(prompt.activeNodeId);
                const workflowNode = prompt.workflow?.nodes?.find(n => String(n.id) === String(nodeId));
                prompt.activeNodeName = prompt.nodeTitles?.[String(nodeId)] ||
                    (workflowNode ? (workflowNode.title || workflowNode.type) : `Node #${nodeId}`);
            } else {
                prompt.activeNodeName = "Finishing...";
            }
            store.updatePrompt(activePid, prompt);

            if (showWorkingNode && typeof onTargetedProgressUpdate === "function") {
                onTargetedProgressUpdate(activePid, prompt.progress, prompt.activeNodeName);
            }
        }
    };

    // Nodes served from cache still contributed to the result, so they count as part of the run.
    const onExecutionCached = (e) => {
        const pid = String(e.detail?.prompt_id || store.ui.currentlyActivePromptId || "");
        const nodes = e.detail?.nodes;
        if (!pid || !Array.isArray(nodes) || !store.hasPrompt(pid)) return;
        const prompt = store.getPrompt(pid);
        const known = new Set(prompt.executedNodes || []);
        for (const id of nodes) known.add(String(id));
        prompt.executedNodes = [...known];

        const completed = new Set(prompt.completedExecutionNodes || []);
        for (const id of nodes) completed.add(String(id));
        prompt.completedExecutionNodes = [...completed];
        updateWorkflowProgress(prompt);
        store.updatePrompt(pid, prompt, { throttleSave: true });
    };

    // ComfyUI 0.47+ reports execution-ID keyed node states. Use these as the
    // authoritative source for the active node and for nodes that have finished.
    const onProgressState = (e) => {
        const detail = e.detail || {};
        const pid = detail.prompt_id ? String(detail.prompt_id) : null;
        if (!pid || !store.hasPrompt(pid)) return;

        const nodes = detail.nodes && typeof detail.nodes === "object" ? detail.nodes : {};
        const entries = Object.entries(nodes);
        const prompt = store.getPrompt(pid);

        // The server only lists nodes that have left "pending", so this event says nothing about how
        // many nodes the run has in total: that comes from the queue entry (executionNodes).
        // Every listed node is running, finished or failed, i.e. it was part of this run.
        const completed = new Set(prompt.completedExecutionNodes || []);
        const ran = new Set(prompt.executedNodes || []);
        for (const [executionId, node] of entries) {
            ran.add(String(executionId));
            if (node?.state === "finished") completed.add(String(executionId));
        }
        prompt.completedExecutionNodes = [...completed];
        prompt.executedNodes = [...ran];
        updateWorkflowProgress(prompt);

        const runningEntry = entries.find(([, node]) => node?.state === "running");
        if (runningEntry) {
            const [executionId, node] = runningEntry;
            const displayNodeId = node.display_node_id || node.node_id || executionId;
            const nodeName = prompt.nodeTitles?.[String(executionId)] ||
                prompt.nodeTitles?.[String(displayNodeId)] ||
                `Node #${displayNodeId}`;
            prompt.activeNodeId = String(displayNodeId);
            updatePromptProgress(prompt, Number(node.max) > 0 ? (Number(node.value) / Number(node.max)) * 100 : prompt.progress, nodeName);
        }

        store.updatePrompt(pid, prompt, { throttleSave: true });
        if (typeof onTargetedProgressUpdate === "function") {
            onTargetedProgressUpdate(pid, prompt.progress, prompt.activeNodeName);
        }
    };

    // Type-4 preview frames dispatch both the metadata event and the legacy b_preview
    // event with the same Blob. Track that Blob so the compatibility event is not handled twice.
    const metadataPreviewBlobs = new WeakSet();

    const applyPreviewToPrompt = (prompt, blob) => {
        if (!prompt || prompt.status !== PromptStatus.ACTIVE || !blob) return;
        const newBlobUrl = URL.createObjectURL(blob);

        // Keep the current and previous frame alive, revoking the older unreferenced frame.
        if (prompt._oldPreviewBlobUrl && prompt._oldPreviewBlobUrl !== prompt._previewBlobUrl) {
            try { URL.revokeObjectURL(prompt._oldPreviewBlobUrl); } catch (_) {}
        }

        prompt._oldPreviewBlobUrl = prompt._previewBlobUrl;
        prompt._previewBlobUrl = newBlobUrl;
        prompt.images = [{ url: newBlobUrl }];
        store.updatePrompt(prompt.pid, prompt, { throttleSave: true });

        updateActiveComparisonPreview(prompt.pid, newBlobUrl);
        if (isRuntimePreviewEnabled() && !getActiveComparisonViewer()) {
            showFullscreenPreview([newBlobUrl], false, prompt.pid);
        }
        if (typeof onTargetedProgressUpdate === "function") {
            onTargetedProgressUpdate(prompt.pid, prompt.progress, prompt.activeNodeName);
        }
    };

    const onBPreviewWithMetadata = (e) => {
        const { blob, jobId, workflowId } = e.detail || {};
        if (!blob || typeof blob !== "object") return;
        metadataPreviewBlobs.add(blob);

        const pid = jobId ? String(jobId) : "";
        const prompt = pid ? store.getPrompt(pid) : null;
        if (prompt) {
            if (workflowId) prompt.workflowId = String(workflowId);
            applyPreviewToPrompt(prompt, blob);
        } else if (pid) {
            // Queue synchronization can lag the first preview event by a tick.
            void syncQueue().then(() => {
                const queuedPrompt = store.getPrompt(pid);
                if (queuedPrompt) {
                    if (workflowId) queuedPrompt.workflowId = String(workflowId);
                    applyPreviewToPrompt(queuedPrompt, blob);
                }
            });
        }
    };

    const onBPreview = (e) => {
        const blob = e.detail;
        if (blob && typeof blob === "object" && metadataPreviewBlobs.has(blob)) {
            metadataPreviewBlobs.delete(blob);
            return;
        }

        // Older ComfyUI versions send only b_preview. Prefer the explicit active ID;
        // if there are multiple active jobs and no active ID, don't guess ownership.
        const activeId = store.ui.currentlyActivePromptId;
        let prompt = activeId ? store.getPrompt(activeId) : null;
        if (!prompt || prompt.status !== PromptStatus.ACTIVE) {
            const activeTasks = store.getAllPrompts().filter(t => t.status === PromptStatus.ACTIVE);
            prompt = activeTasks.length === 1 ? activeTasks[0] : null;
        }
        applyPreviewToPrompt(prompt, blob);
    };

    const onExecuted = (e) => {
        const pid = e.detail.prompt_id ? String(e.detail.prompt_id) : null;
        if (pid && store.hasPrompt(pid)) {
            const prompt = store.getPrompt(pid);
            if (e.detail.workflow_id) prompt.workflowId = String(e.detail.workflow_id);
            const nodeImgs = findImagesInOutputs({ [e.detail.node]: e.detail.output }, prompt.workflow);
            // Only update prompt.images if this node actually produced real output images
            const hasRealNewImgs = nodeImgs.some(img => !img.isFallback);
            if (hasRealNewImgs) {
                prompt.images = nodeImgs;
                // If fullscreen is open, smoothly transition to the final saved image
                const finalImg = nodeImgs[0];
                const finalSrc = finalImg.url || (window.location.origin + `/view?filename=${encodeURIComponent(finalImg.filename)}&type=${finalImg.type || 'output'}&subfolder=${encodeURIComponent(finalImg.subfolder || '')}&rand=${encodeURIComponent(pid)}`);
                updateActiveComparisonPreview(pid, finalSrc);
            }
            const nodeTexts = findTextsInOutputs({ [e.detail.node]: e.detail.output }, prompt.workflow);
            if (nodeTexts.length > 0) {
                prompt.texts = nodeTexts;
            }

            if (!prompt.nodeOutputs) prompt.nodeOutputs = {};
            prompt.nodeOutputs[e.detail.node] = e.detail.output;

            const completed = new Set(prompt.completedExecutionNodes || []);
            completed.add(String(e.detail.node));
            prompt.completedExecutionNodes = [...completed];
            updateWorkflowProgress(prompt);

            store.updatePrompt(pid, prompt);
        }
    };

    const onExecutionSuccess = (e) => {
        const pid = e.detail?.prompt_id;
        if (pid) concludeRun(pid, PromptStatus.COMPLETED);
    };
    const onExecutionError = (e) => {
        const pid = e.detail?.prompt_id;
        const nodeId = e.detail?.node_id;
        if (pid && nodeId && store.hasPrompt(String(pid))) {
            const prompt = store.getPrompt(String(pid));
            prompt.activeNodeId = String(nodeId);
            store.updatePrompt(String(pid), prompt);
        }
        if (pid) concludeRun(pid, PromptStatus.ERROR);
    };
    const onExecutionInterrupted = () => {
        store.getAllPrompts()
            .filter(t => t.status === PromptStatus.ACTIVE)
            .forEach(t => concludeRun(t.pid, PromptStatus.CANCELLED));
        syncQueue();
    };

    api.addEventListener("status", onStatus);
    api.addEventListener("reconnected", onReconnected);
    api.addEventListener("execution_start", onExecutionStart);
    api.addEventListener("progress", onProgress);
    api.addEventListener("progress_state", onProgressState);
    api.addEventListener("executing", onExecuting);
    api.addEventListener("execution_cached", onExecutionCached);
    api.addEventListener("b_preview_with_metadata", onBPreviewWithMetadata);
    api.addEventListener("b_preview", onBPreview);
    api.addEventListener("executed", onExecuted);
    api.addEventListener("execution_success", onExecutionSuccess);
    api.addEventListener("execution_error", onExecutionError);
    api.addEventListener("execution_interrupted", onExecutionInterrupted);

    return () => {
        api.removeEventListener("status", onStatus);
        api.removeEventListener("reconnected", onReconnected);
        api.removeEventListener("execution_start", onExecutionStart);
        api.removeEventListener("progress", onProgress);
        api.removeEventListener("progress_state", onProgressState);
        api.removeEventListener("executing", onExecuting);
        api.removeEventListener("execution_cached", onExecutionCached);
        api.removeEventListener("b_preview_with_metadata", onBPreviewWithMetadata);
        api.removeEventListener("b_preview", onBPreview);
        api.removeEventListener("executed", onExecuted);
        api.removeEventListener("execution_success", onExecutionSuccess);
        api.removeEventListener("execution_error", onExecutionError);
        api.removeEventListener("execution_interrupted", onExecutionInterrupted);
    };
}

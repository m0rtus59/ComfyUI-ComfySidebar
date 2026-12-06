import { parseWorkflow } from "../utils/utils.js";
import { PromptStatus } from "../core/constants.js";

const isLink = (value) => Array.isArray(value) && value.length === 2 && typeof value[1] === "number";

/**
 * Ids of the nodes a submitted prompt really has to evaluate: the output nodes and everything
 * upstream of them. The prompt graph can also hold nodes nothing outputs from, which never run,
 * so counting every key would keep an "overall progress" below 100% forever.
 */
export function getExecutionNodeIds(promptGraph, outputsToExecute = []) {
    if (!promptGraph || typeof promptGraph !== "object") return [];
    const wanted = (Array.isArray(outputsToExecute) ? outputsToExecute : [])
        .map(String)
        .filter(id => Object.prototype.hasOwnProperty.call(promptGraph, id));
    const queue = wanted.length ? wanted : Object.keys(promptGraph);
    const seen = new Set(queue);
    for (let i = 0; i < queue.length; i++) {
        const inputs = promptGraph[queue[i]]?.inputs;
        if (!inputs || typeof inputs !== "object") continue;
        for (const value of Object.values(inputs)) {
            if (!isLink(value)) continue;
            const source = String(value[0]);
            if (!seen.has(source) && Object.prototype.hasOwnProperty.call(promptGraph, source)) {
                seen.add(source);
                queue.push(source);
            }
        }
    }
    return [...seen];
}

export function normalizeQueueItem(p, defaultIndex = 0) {
    let pid = null;
    let seq = defaultIndex;
    let rawWorkflow = null;
    let outputs = {};
    let outputsToExecute = [];

    if (Array.isArray(p)) {
        seq = typeof p[0] === "number" ? p[0] : defaultIndex;
        pid = p[1] ? String(p[1]) : null;
        const extraData = p[3] || {};
        rawWorkflow = extraData.extra_pnginfo?.workflow || extraData.workflow || null;
        // Slot 4 of a queue entry is the list of output node ids to run, not node outputs.
        if (Array.isArray(p[4])) outputsToExecute = p[4];
        else if (p[4] && typeof p[4] === "object") outputs = p[4];
    } else if (p && typeof p === "object") {
        pid = (p.prompt_id || p.id || p.uuid) ? String(p.prompt_id || p.id || p.uuid) : null;
        seq = typeof p.number === "number" ? p.number : (typeof p.prompt_number === "number" ? p.prompt_number : defaultIndex);
        const extraData = p.extra_data || {};
        rawWorkflow = extraData.extra_pnginfo?.workflow || extraData.workflow || null;
        outputs = p.outputs || {};
    }

    const promptGraph = Array.isArray(p) ? (p[2] || null) : (p.prompt || null);
    return {
        pid,
        seq,
        workflow: parseWorkflow(rawWorkflow),
        outputs,
        promptGraph,
        executionNodes: getExecutionNodeIds(promptGraph, outputsToExecute)
    };
}

export function normalizeHistoryItem(pidKey, rawData) {
    const pid = String(pidKey);
    let item = rawData;

    if (Array.isArray(item)) {
        item = {
            prompt: item[0],
            outputs: item[1] || {},
            status: item[2] || {}
        };
    } else if (!item || typeof item !== "object") {
        item = { outputs: {}, status: {} };
    }

    const extraData = item.extra_data || item.prompt?.[3] || {};
    const rawWf = extraData.extra_pnginfo?.workflow || extraData.workflow || null;
    const workflow = parseWorkflow(rawWf);
    const outputs = item.outputs || {};
    const queueNumber = item.prompt?.[0] ?? 0;

    const serverStatus = item.status?.status_str || "completed";
    const isInterrupted = serverStatus === "interrupted" ||
        (item.status?.messages && JSON.stringify(item.status.messages).toLowerCase().includes("interrupted"));

    let status = PromptStatus.COMPLETED;
    if (serverStatus === "success" || serverStatus === "completed") {
        status = PromptStatus.COMPLETED;
    } else if (isInterrupted) {
        status = PromptStatus.CANCELLED;
    } else if (serverStatus === "error") {
        status = PromptStatus.ERROR;
    } else {
        status = PromptStatus.CANCELLED;
    }

    return {
        pid,
        queueNumber,
        workflow,
        outputs,
        status,
        serverStatus
    };
}

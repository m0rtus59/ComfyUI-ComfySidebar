import { app } from "/scripts/app.js";
import { t } from "../core/i18n.js";

export function showNotification(message, type = "success", title = null) {
    const summary = title || (type === "error" ? t("Error") : type === "warn" ? t("Warning") : "Comfy Sidebar");
    
    const nativeToast = app.extensionManager?.toast;
    const method = type === "error" ? "error" : type === "warn" ? "warning" : "success";
    if (typeof nativeToast?.[method] === "function") {
        nativeToast[method](summary, { description: message, duration: 4000 });
        return;
    }

    // Elegant non-blocking fallback if native toast is unavailable
    const id = "comfy-sidebar-toast";
    let toast = document.getElementById(id);
    if (!toast) {
        toast = document.createElement("div");
        toast.id = id;
        document.body.appendChild(toast);
    }
    toast.style.cssText = `
        position: fixed;
        bottom: 24px;
        right: 24px;
        background: #18181b;
        color: #f4f4f5;
        padding: 12px 18px;
        border-radius: 8px;
        border-left: 4px solid ${type === "error" ? "#ef4444" : type === "warn" ? "#f59e0b" : "#10b981"};
        box-shadow: 0 8px 24px rgba(0,0,0,0.5);
        z-index: 99999;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        line-height: 1.4;
        max-width: 380px;
        transition: opacity 0.25s ease, transform 0.25s ease;
        opacity: 0;
        transform: translateY(10px);
        pointer-events: none;
    `;
    toast.innerHTML = `<strong style="color:${type === "error" ? "#f87171" : type === "warn" ? "#fbbf24" : "#34d399"}">${summary}</strong><div style="margin-top:2px;">${message}</div>`;
    requestAnimationFrame(() => {
        toast.style.opacity = "1";
        toast.style.transform = "translateY(0)";
    });
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => {
        toast.style.opacity = "0";
        toast.style.transform = "translateY(10px)";
        setTimeout(() => toast.remove(), 300);
    }, 3500);
}

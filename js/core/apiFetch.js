import { api } from "/scripts/api.js";

/**
 * Requests a ComfyUI route (a path starting with "/", such as a /view URL) through api.fetchApi,
 * which applies the API base path (reverse proxies under a subpath) and the frontend's request
 * headers. Anything else (blob:, data:, another origin) is a plain fetch.
 */
export function fetchComfy(src, options) {
    if (typeof src === "string" && src.startsWith("/") && !src.startsWith("//")) {
        return api.fetchApi(src, options);
    }
    return fetch(src, options);
}

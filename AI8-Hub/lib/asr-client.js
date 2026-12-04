"use strict";

// Speech-to-text (OpenAI /v1/audio/transcriptions compatible) upstream.
// The hub receives multipart/form-data from the client, rebuilds it (so the
// model name can be forced from config) and forwards it to an ASR-capable
// gateway such as new-api, Groq, OpenAI, etc.

const DEFAULT_TIMEOUT_MS = 120000;

function normalizeKeyList(input) {
    const raw = Array.isArray(input) ? input : String(input ?? "").split(/[\r\n,]+/);
    const seen = new Set();
    const list = [];
    for (const entry of raw) {
        const value = String(entry ?? "").trim();
        if (!value || seen.has(value)) {
            continue;
        }
        seen.add(value);
        list.push(value);
    }
    return list;
}

function buildTranscriptionEndpoint(baseUrl) {
    const base = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!base) {
        throw new Error("ASR base URL is required.");
    }
    if (base.endsWith("/audio/transcriptions")) {
        return base;
    }
    if (/\/v\d+$/i.test(base)) {
        return `${base}/audio/transcriptions`;
    }
    return `${base}/v1/audio/transcriptions`;
}

function buildFormData(fields = {}, files = {}, modelOverride = "") {
    const form = new FormData();

    for (const [name, value] of Object.entries(fields || {})) {
        if (name === "model") {
            continue;
        }
        form.append(name, String(value));
    }

    const model = String(modelOverride || fields?.model || "").trim();
    if (model) {
        form.append("model", model);
    }

    for (const [name, file] of Object.entries(files || {})) {
        if (!file || !file.data) {
            continue;
        }
        const blob = new Blob([file.data], { type: file.mimeType || "application/octet-stream" });
        form.append(name, blob, file.filename || `${name}.bin`);
    }

    return form;
}

class AsrClient {
    constructor(options = {}) {
        this.baseUrl = String(options.baseUrl || "").trim();
        this.apiKeys = normalizeKeyList(options.apiKeys ?? options.apiKey);
        this.defaultModel = String(options.defaultModel || "").trim();
        this.requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs))
            ? Number(options.requestTimeoutMs)
            : DEFAULT_TIMEOUT_MS;
        this.keyCursor = 0;

        if (!this.baseUrl) {
            throw new Error("ASR base URL is required.");
        }
    }

    _pickKey() {
        if (this.apiKeys.length === 0) {
            return null;
        }
        const index = this.keyCursor % this.apiKeys.length;
        this.keyCursor = (index + 1) % this.apiKeys.length;
        return { key: this.apiKeys[index], index, count: this.apiKeys.length };
    }

    /**
     * Returns { ok: true, status, contentType, body } on success, or
     * { ok: false, failure: { status, contentType, body, network } } once every
     * configured key failed.
     */
    async transcribe({ fields = {}, files = {}, signal, timeoutMs } = {}) {
        const endpoint = buildTranscriptionEndpoint(this.baseUrl);
        const attempts = Math.max(1, this.apiKeys.length);
        const timeout = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : this.requestTimeoutMs;
        let lastFailure = null;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            if (signal?.aborted) {
                throw new Error("Request aborted.");
            }

            const picked = this._pickKey();
            const mergedSignal = signal
                ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
                : AbortSignal.timeout(timeout);

            const headers = {};
            if (picked) {
                headers.Authorization = `Bearer ${picked.key}`;
            }

            let response;
            try {
                response = await fetch(endpoint, {
                    method: "POST",
                    headers,
                    body: buildFormData(fields, files, this.defaultModel),
                    signal: mergedSignal,
                });
            } catch (error) {
                if (signal?.aborted) {
                    throw error;
                }
                lastFailure = { status: 502, body: error.message, network: true };
                continue;
            }

            if (response.ok) {
                return {
                    ok: true,
                    status: response.status,
                    contentType: response.headers.get("content-type") || "application/json",
                    body: Buffer.from(await response.arrayBuffer()),
                };
            }

            const body = await response.text().catch(() => "");
            lastFailure = {
                status: response.status,
                contentType: response.headers.get("content-type") || "application/json",
                body,
                network: false,
            };

            const retryable =
                response.status === 401 ||
                response.status === 403 ||
                response.status === 429 ||
                response.status >= 500;
            if (!retryable || attempt === attempts) {
                break;
            }
        }

        return { ok: false, failure: lastFailure };
    }
}

module.exports = { AsrClient, buildTranscriptionEndpoint, buildFormData, normalizeKeyList };

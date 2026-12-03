"use strict";

const crypto = require("crypto");

const CHANNEL_NAME = "unlimitedai";
const MODEL_SUFFIX = `【${CHANNEL_NAME}】`;
const SESSION_COOKIE_NAME = "__Secure-authjs.session-token";

// When the whole browser cookie header is pasted, keep only the entries that
// can matter for the API: the Auth.js session/CSRF cookies and a Cloudflare
// clearance cookie if one exists. Analytics cookies are dropped.
const AUTH_COOKIE_ALLOWLIST = new Set([
    SESSION_COOKIE_NAME.toLowerCase(),
    "__host-authjs.csrf-token",
    "cf_clearance",
]);

// The site has no model catalog endpoint; these are the ids its own UI sends.
const UNLIMITAI_MODELS = [
    { value: "chat-model", label: "chat-model", reasoning: false },
    { value: "chat-model-reasoning", label: "chat-model-reasoning", reasoning: true },
];

function cookieName(pair) {
    const index = pair.indexOf("=");
    return (index === -1 ? pair : pair.slice(0, index)).trim().toLowerCase();
}

/**
 * Accepts either a single cookie pair or a full header pasted from the
 * browser ("_ga=...; __Secure-authjs.session-token=...; ...") and returns the
 * minimal header needed by the API. Unknown/analytics-only strings are kept
 * untouched so arbitrary cookie formats still work.
 */
function normalizeCookieEntry(entry) {
    let value = String(entry ?? "").trim();
    if (!value) {
        return "";
    }

    // Users often copy the header line including its name.
    value = value.replace(/^cookie\s*:\s*/i, "").trim();

    const pairs = value
        .split(";")
        .map(pair => pair.trim())
        .filter(Boolean);
    if (pairs.length === 0) {
        return "";
    }

    const kept = pairs.filter(pair => AUTH_COOKIE_ALLOWLIST.has(cookieName(pair)));
    return kept.length > 0 ? kept.join("; ") : value;
}

function cookieDedupeKey(entry) {
    const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]*)`).exec(entry);
    return match ? `session:${match[1]}` : `raw:${entry}`;
}

function normalizeCookieList(input) {
    const raw = Array.isArray(input) ? input : String(input ?? "").split(/\r?\n/);
    const seen = new Set();
    const list = [];
    for (const entry of raw) {
        const normalized = normalizeCookieEntry(entry);
        if (!normalized) {
            continue;
        }
        const key = cookieDedupeKey(normalized);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        list.push(normalized);
    }
    return list;
}

function extractText(content) {
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return "";
    }

    return content
        .map(part => {
            if (typeof part === "string") return part;
            if (part && typeof part.text === "string") return part.text;
            return "";
        })
        .filter(Boolean)
        .join("\n");
}

function makeSiteMessage(role, text) {
    return {
        id: crypto.randomUUID(),
        role,
        content: text,
        parts: [{ type: "text", text }],
        createdAt: new Date().toISOString(),
    };
}

/**
 * The site speaks the AI-SDK message shape and has no `system` role of its
 * own, so system/developer prompts are folded into the last user message
 * instead of being dropped.
 */
function buildSiteMessages(messages) {
    const converted = [];
    const systemParts = [];

    for (const message of Array.isArray(messages) ? messages : []) {
        const role = String(message?.role || "").toLowerCase();
        const text = extractText(message?.content).trim();
        if (!text) {
            continue;
        }

        if (role === "system" || role === "developer") {
            systemParts.push(text);
            continue;
        }
        if (role === "assistant") {
            converted.push(makeSiteMessage("assistant", text));
            continue;
        }
        if (role === "tool") {
            converted.push(makeSiteMessage("user", `[tool result]\n${text}`));
            continue;
        }
        converted.push(makeSiteMessage("user", text));
    }

    if (systemParts.length > 0) {
        const system = systemParts.join("\n\n");
        const lastUser = [...converted].reverse().find(message => message.role === "user");
        if (lastUser) {
            lastUser.content = `[System]\n${system}\n\n${lastUser.content}`;
            lastUser.parts = [{ type: "text", text: lastUser.content }];
        } else {
            converted.unshift(makeSiteMessage("user", `[System]\n${system}`));
        }
    }

    return converted;
}

function extractErrorMessage(text) {
    const body = String(text || "").trim();
    if (!body) {
        return "";
    }
    try {
        const parsed = JSON.parse(body);
        return String(parsed?.error?.message || parsed?.message || parsed?.msg || "").trim();
    } catch {
        return body.slice(0, 200);
    }
}

class UnlimitedAIClient {
    constructor(options = {}) {
        this.baseUrl = String(options.baseUrl || "https://app.unlimitedai.chat").replace(/\/+$/, "");
        this.cookies = normalizeCookieList(options.cookies ?? options.cookie);
        this.defaultModel = String(options.defaultModel || "chat-model").trim();
        this.requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs))
            ? Number(options.requestTimeoutMs)
            : 300000;
        this.deviceId = String(options.deviceId || crypto.randomUUID());
        this.locale = String(options.locale || "zh");
        this.cookieCursor = 0;

        if (this.cookies.length === 0) {
            throw new Error("UnlimitedAI session cookie is required.");
        }
    }

    fetchModels() {
        return UNLIMITAI_MODELS.map(model => ({ ...model }));
    }

    _pickCookie() {
        const count = this.cookies.length;
        const index = this.cookieCursor % count;
        this.cookieCursor = (index + 1) % count;
        return { cookie: this.cookies[index], index, count };
    }

    _buildHeaders(cookie) {
        return {
            accept: "*/*",
            "content-type": "application/json",
            cookie,
            origin: this.baseUrl,
            referer: `${this.baseUrl}/zh`,
            "user-agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
            "x-next-intl-locale": this.locale,
        };
    }

    _buildError(message, status = 502) {
        const error = new Error(message);
        error.status = status;
        return error;
    }

    /**
     * Runs one chat turn. Consecutive calls rotate through the configured
     * session cookies; a rejected cookie (expired session, rate limit) is
     * retried with the next cookie before the failure is surfaced.
     */
    async streamChatCompletion(options = {}, handlers = {}) {
        const siteMessages = buildSiteMessages(options.messages);
        if (siteMessages.length === 0) {
            throw this._buildError("At least one message is required.", 400);
        }

        const model = String(options.model || this.defaultModel).trim() || this.defaultModel;
        let lastError = null;

        for (let attempt = 1; attempt <= this.cookies.length; attempt++) {
            if (options.signal?.aborted) {
                throw this._buildError("Request aborted.", 499);
            }

            const picked = this._pickCookie();
            try {
                return await this._requestOnce(
                    {
                        cookie: picked.cookie,
                        model,
                        signal: options.signal,
                        siteMessages,
                        timeoutMs: options.timeoutMs,
                    },
                    handlers
                );
            } catch (error) {
                lastError = error;
                const status = Number(error?.status || 0);
                const retryable =
                    error?.retryable === true ||
                    status === 401 ||
                    status === 429 ||
                    status >= 500;
                if (!retryable || attempt === this.cookies.length || options.signal?.aborted) {
                    throw error;
                }
            }
        }

        throw lastError || this._buildError("UnlimitedAI request failed.", 502);
    }

    async _requestOnce({ cookie, model, signal, siteMessages, timeoutMs }, handlers) {
        const body = {
            chatId: crypto.randomUUID(),
            messages: siteMessages,
            selectedChatModel: model,
            selectedCharacterId: null,
            selectedStoryId: null,
            deviceId: this.deviceId,
            locale: this.locale,
        };

        const timeout = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : this.requestTimeoutMs;
        const mergedSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
            : AbortSignal.timeout(timeout);

        let response;
        try {
            response = await fetch(`${this.baseUrl}/api/chat`, {
                method: "POST",
                headers: this._buildHeaders(cookie),
                body: JSON.stringify(body),
                signal: mergedSignal,
            });
        } catch (error) {
            const wrapped = this._buildError(`UnlimitedAI request failed: ${error.message}`, 502);
            wrapped.retryable = true;
            throw wrapped;
        }

        if (!response.ok) {
            const text = await response.text().catch(() => "");
            const detail = extractErrorMessage(text) || `UnlimitedAI returned HTTP ${response.status}.`;
            const status = response.status === 401 || response.status === 403
                ? 401
                : response.status === 429
                    ? 429
                    : 502;
            const message = status === 401
                ? `UnlimitedAI 会话已失效或被风控拦截，请重新复制浏览器 Cookie。上游返回：${detail.slice(0, 160)}`
                : detail;
            const error = this._buildError(message, status);
            error.retryable = status === 401 || status === 429 || response.status >= 500;
            error.upstreamStatus = response.status;
            throw error;
        }

        return this._consumeNdjson(response, handlers);
    }

    async _consumeNdjson(response, handlers) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        let reasoning = "";

        const handleLine = line => {
            const trimmed = line.trim();
            if (!trimmed) {
                return;
            }

            let event;
            try {
                event = JSON.parse(trimmed);
            } catch {
                throw this._buildError(`UnlimitedAI returned an invalid NDJSON line: ${trimmed.slice(0, 120)}`, 502);
            }

            const type = String(event?.type || "").toLowerCase();
            if (type === "delta") {
                const delta = typeof event.delta === "string" ? event.delta : "";
                if (delta) {
                    text += delta;
                    handlers.onText?.(delta, event);
                }
                return;
            }
            if (type === "reasoning" || type === "reasoning-delta") {
                const delta = typeof event.delta === "string" ? event.delta : "";
                if (delta) {
                    reasoning += delta;
                    handlers.onReasoning?.(delta, event);
                }
                return;
            }
            if (type === "error") {
                const message = String(
                    event?.message || event?.error?.message || event?.error || "UnlimitedAI stream failed."
                );
                const error = this._buildError(message, 502);
                error.upstream = event;
                throw error;
            }
        };

        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                buffer += decoder.decode(value, { stream: true });
                for (;;) {
                    const index = buffer.indexOf("\n");
                    if (index === -1) {
                        break;
                    }
                    const line = buffer.slice(0, index);
                    buffer = buffer.slice(index + 1);
                    handleLine(line);
                }
            }
            buffer += decoder.decode();
            handleLine(buffer);
        } finally {
            reader.releaseLock?.();
        }

        return { text, reasoning };
    }
}

module.exports = UnlimitedAIClient;
module.exports.CHANNEL_NAME = CHANNEL_NAME;
module.exports.MODEL_SUFFIX = MODEL_SUFFIX;
module.exports.UNLIMITAI_MODELS = UNLIMITAI_MODELS;
module.exports.buildSiteMessages = buildSiteMessages;
module.exports.normalizeCookieList = normalizeCookieList;

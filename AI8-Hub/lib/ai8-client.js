"use strict";

const { findUnsupportedSamplingParameter } = require("./temperature-compat");

let UndiciProxyAgent = null;
try {
    UndiciProxyAgent = require("undici").ProxyAgent;
} catch {
    UndiciProxyAgent = null;
}

const AI8_DRAW_MODELS = [
    { model: "openai-draw", version: "gpt-image-2" },
    { model: "openai-draw", version: "gpt-image-2-5-flare" },
    { model: "openai-draw", version: "gpt-image-2-6-flare" },
    { model: "openai-draw", version: "gpt-image-2-6-sunburst" },
    { model: "google-draw", version: "nano-banana-pro" },
    { model: "google-draw", version: "nano-banana-2" },
    { model: "google-draw", version: "nano-banana-2-1" },
    { model: "google-draw", version: "nano-banana-2-lite" },
    { model: "google-draw", version: "nano-banana" },
    { model: "xai-draw", version: "grok-imagine-image-quality" },
    { model: "xai-draw", version: "grok-imagine-image" },
    { model: "qwen-draw", version: "qwen-image-2.0-pro" },
    { model: "qwen-draw", version: "qwen-image-2.0" },
    { model: "qwen-draw", version: "qwen-image-max" },
    { model: "qwen-draw", version: "qwen-image-plus" },
    { model: "wan-draw", version: "wan2.7-image-pro" },
    { model: "wan-draw", version: "wan2.7-image" },
    { model: "wan-draw", version: "wan2.6-t2i" },
    { model: "kling-draw", version: "kling-omni-image" },
    { model: "kling-draw", version: "kling-v3-omni" },
    { model: "kling-draw", version: "kling-kolors-v3" },
    { model: "kling-draw", version: "kling-kolors-v2-1" },
    { model: "minimax-draw", version: "image-01" },
    { model: "minimax-draw", version: "image-01-live" },
    { model: "volc-draw", version: "volc-v5-lite" },
    { model: "volc-draw", version: "volc-v5-pro" },
    { model: "volc-draw", version: "volc-v4-5" },
    { model: "volc-draw", version: "volc-v4" },
    { model: "mj", version: "mj" },
    { model: "niji", version: "niji" },
];

function gcd(a, b) {
    return b === 0 ? a : gcd(b, a % b);
}

function sizeToAspectRatio(size) {
    const match = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(String(size || "").trim());
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!width || !height) return null;
    const divisor = gcd(width, height);
    return `${width / divisor}:${height / divisor}`;
}

function resolveDrawModel(name) {
    const normalized = String(name || "").trim().replace(/【AI8直连】$/, "").toLowerCase();
    if (!normalized) return null;
    return AI8_DRAW_MODELS.find(entry => entry.version === normalized) || null;
}

const DRAW_SCRAPER_TTL_MS = 30 * 60 * 1000;
// Cap for the /chat/tmpl and /draw/template catalog requests. The upstream
// catalogs are large and regularly take 5-25s, and the official web client
// itself waits up to 120s, so a short cap turns normal slowness into errors.
const TEMPLATE_FETCH_TIMEOUT_MS = 60000;

function parseDrawVersionsFromChunk(js) {
    const versions = [];
    const blockRe = /function\(e\)\{return\s+((?:e\.[A-Za-z0-9_]+=`[^`]*`,?\s*)+e?)\}\(\{\}\)/g;
    let block;
    while ((block = blockRe.exec(js))) {
        const pairRe = /e\.[A-Za-z0-9_]+=`([^`]*)`/g;
        let pair;
        while ((pair = pairRe.exec(block[1]))) {
            versions.push(pair[1]);
        }
    }
    return versions;
}

function classifyDrawProvider(version) {
    const value = String(version || "").trim();
    if (!/^[a-z0-9][a-z0-9.\-]*$/.test(value)) return null;
    if (/^(gpt-image|dall-e)/.test(value)) return "openai-draw";
    if (/^nano-banana/.test(value)) return "google-draw";
    if (/^grok-imagine/.test(value)) return "xai-draw";
    if (/^qwen-image/.test(value)) return "qwen-draw";
    if (/^wan\d/.test(value)) return "wan-draw";
    if (/^kling-/.test(value)) return "kling-draw";
    if (/^image-01/.test(value)) return "minimax-draw";
    if (/^volc-/.test(value)) return value === "volc-text" ? null : "volc-draw";
    return null;
}

const MIME_EXTENSION_MAP = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
};

/**
 * Builds the draw catalog from the official /draw/template response. The
 * platform exposes the enabled versions per provider in `state.*.versions`;
 * when that map is empty the provider publishes all `vo` versions. Versions
 * that the platform no longer offers (e.g. dall-e-3) are therefore absent.
 */
function parseDrawModelsFromTemplate(template) {
    const state = template?.state && typeof template.state === "object" ? template.state : {};
    const versions = new Set();

    for (const [providerKey, providerState] of Object.entries(state)) {
        if (!providerState || typeof providerState !== "object") continue;
        if (providerKey === "blend" || providerKey === "describe") continue;

        const enabledVersions = providerState.versions && typeof providerState.versions === "object"
            ? Object.entries(providerState.versions)
                .filter(([, enabled]) => enabled !== false)
                .map(([version]) => version)
            : [];
        const knownVersions = providerState.vo && typeof providerState.vo === "object"
            ? Object.keys(providerState.vo)
            : [];

        const candidates = enabledVersions.length > 0 ? enabledVersions : knownVersions;
        for (const version of candidates) {
            versions.add(version);
        }
    }

    const models = [];
    for (const version of versions) {
        const provider = classifyDrawProvider(version);
        if (provider) {
            models.push({ model: provider, version });
        }
    }

    for (const special of ["mj", "niji"]) {
        if (state[special] && state[special].enabled === false) continue;
        if (!models.some(entry => entry.version === special)) {
            models.push({ model: special, version: special });
        }
    }

    return models;
}

function getImageDimensions(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;

    if (buffer.toString("ascii", 1, 4) === "PNG") {
        return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }

    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < buffer.length) {
            if (buffer[offset] !== 0xff) {
                offset += 1;
                continue;
            }
            const marker = buffer[offset + 1];
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
            }
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2;
            } else {
                offset += 2 + buffer.readUInt16BE(offset + 2);
            }
        }
        return null;
    }

    if (buffer.toString("ascii", 0, 3) === "GIF") {
        return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }

    return null;
}

function parseDrawImageEntry(dataUrl, index) {
    const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(String(dataUrl));
    if (!match) return null;
    const mimeType = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], "base64");
    const entry = {
        base64: dataUrl,
        name: `image-${index + 1}.${MIME_EXTENSION_MAP[mimeType] || "png"}`,
        size: buffer.length,
    };
    const dimensions = getImageDimensions(buffer);
    if (dimensions) {
        entry.width = dimensions.width;
        entry.height = dimensions.height;
    }
    return entry;
}

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(Math.max(Math.round(num), min), max);
}

function normalizeOpenAiArea(size) {
    const text = String(size || "").trim();
    if (/^\d+\s*[xX×]\s*\d+$/.test(text)) {
        return text.toLowerCase().replace(/×/g, "x");
    }
    return "auto";
}

function buildDrawArgs({ model, version, size, outputMax, quality, images }) {
    const args = { version };
    const hasImages = images.length > 0;
    const ratio = sizeToAspectRatio(size);

    switch (model) {
        case "openai-draw": {
            if (version === "dall-e-3") {
                args.area = normalizeOpenAiArea(size) === "auto" ? "1024x1024" : normalizeOpenAiArea(size);
                args.quality = quality === "hd" ? "hd" : "standard";
                args.style = "vivid";
            } else {
                args.area = normalizeOpenAiArea(size);
                args.output_max = clampInt(outputMax, 1, 10, 1);
                if (hasImages) args.images = images;
                args.quality = ["high", "medium", "low"].includes(quality) ? quality : "high";
                args.moderation = "auto";
                args.background = "auto";
            }
            break;
        }
        case "google-draw": {
            args.resolution = /lite/i.test(version) ? "1K" : "2K";
            args.area = "auto";
            if (hasImages) args.images = images;
            break;
        }
        case "xai-draw": {
            args.area = ratio || "auto";
            args.resolution = "1k";
            args.output_max = clampInt(outputMax, 1, 10, 1);
            if (hasImages) args.images = images.slice(0, 3);
            break;
        }
        case "qwen-draw": {
            if (hasImages) args.refImg = images.slice(0, 3);
            const isPro = /2\.0/.test(version);
            args.area = isPro ? "2048*2048" : "1024*1024";
            if (isPro) args.n = clampInt(outputMax, 1, 6, 1);
            args.prompt_extend = true;
            break;
        }
        case "wan-draw": {
            if (hasImages) args.refImg = images.slice(0, 9);
            args.area = "1280*1280";
            args.n = clampInt(outputMax, 1, 4, 1);
            args.prompt_extend = true;
            args.thinking_mode = true;
            break;
        }
        case "volc-draw": {
            if (hasImages) args.refImg = images.slice(0, 6);
            args.resolution = "2K";
            args.area = "auto";
            args.output_max = clampInt(outputMax, 1, 15, 1);
            args.output_format = "jpeg";
            break;
        }
        case "minimax-draw": {
            args.aspect_ratio = ratio || "1:1";
            if (hasImages) args.refImg = images.slice(0, 1);
            args.n = clampInt(outputMax, 1, 9, 1);
            args.prompt_optimizer = true;
            break;
        }
        case "kling-draw": {
            args.aspect_ratio = ratio || "1:1";
            if (hasImages) args.refImg = images.slice(0, /omni/i.test(version) ? 10 : 1);
            if (/omni/i.test(version)) args.resolution = "1k";
            args.n = clampInt(outputMax, 1, 9, 1);
            break;
        }
        case "mj":
        case "niji": {
            args.area = ratio || "1:1";
            args.version = "7";
            break;
        }
        default: {
            args.area = normalizeOpenAiArea(size);
            args.output_max = clampInt(outputMax, 1, 10, 1);
            if (hasImages) args.images = images;
        }
    }

    return args;
}

const API_BASE_DISCOVERY_TIMEOUT_MS = 8000;
const API_BASE_DISCOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const API_GATEWAY_URL_PATTERN = /https?:\/\/api-[a-z0-9-]+(?:\.[a-z0-9-]+)+\/api\b/gi;
const API_BASE_DISCOVERY_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36";
const AI8_WEB_ORIGIN = "https://ai8.rcouyi.com";
const AI8_WEB_REFERER = "https://ai8.rcouyi.com/chat";
const AI8_WEB_USER_AGENT =
    "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36";

function isEdgeOneBlockText(text) {
    const value = String(text || "");
    return /EdgeOne/i.test(value) ||
        value.includes("请求已被站点的安全策略拦截") ||
        /Restricted Access/i.test(value);
}

function edgeOneBlockError() {
    return "AI8 网关被 Tencent EdgeOne 安全策略拦截，当前服务器出口 IP 或请求被限制。/" +
        "请先更新 AI8 Token 并稍后重试；若持续出现，请为 Hub 配置 AI8_PROXY_URL 使用未被拦截的代理出口。";
}

function isHtmlResponse(response) {
    const contentType = String(response?.headers?.get?.("content-type") || "").toLowerCase();
    return contentType.includes("text/html") || contentType.includes("application/xhtml");
}

async function fetchTextQuietly(url, dispatcher = null) {
    try {
        const response = await fetch(url, {
            headers: {
                "user-agent": API_BASE_DISCOVERY_USER_AGENT,
                accept: "text/html,application/javascript,*/*",
            },
            signal: AbortSignal.timeout(API_BASE_DISCOVERY_TIMEOUT_MS),
            ...(dispatcher ? { dispatcher } : {}),
        });
        if (!response.ok) {
            return "";
        }
        return await response.text();
    } catch {
        return "";
    }
}

function findApiGatewayUrl(text) {
    if (!text) {
        return null;
    }

    API_GATEWAY_URL_PATTERN.lastIndex = 0;
    const match = API_GATEWAY_URL_PATTERN.exec(text);
    return match ? match[0].replace(/\/+$/, "") : null;
}

function getApiBaseDiscoveryOrigins(baseUrl) {
    const origins = [];
    try {
        const configuredUrl = new URL(baseUrl);
        const canonicalOrigin = "https://ai8.rcouyi.com";
        const isGatewayHost = configuredUrl.hostname.startsWith("api-");
        const isAi8Host = configuredUrl.hostname === "ai8.rcouyi.com" || configuredUrl.hostname.endsWith(".rcouyi.com");

        if (isGatewayHost) {
            origins.push(canonicalOrigin);
        }
        origins.push(configuredUrl.origin);
        if (isAi8Host && !origins.includes(canonicalOrigin)) {
            origins.push(canonicalOrigin);
        }
    } catch {
        origins.push("https://ai8.rcouyi.com");
    }
    return [...new Set(origins)];
}

/**
 * The AI8 web app keeps a stable domain and loads its API gateway host from
 * the front-end bundle. When the gateway rotates, the old base URL starts
 * answering with the SPA HTML, so read the current gateway from the bundle.
 */
async function discoverApiBaseUrlFromSite(origin, dispatcher = null) {
    const html = await fetchTextQuietly(`${origin}/`, dispatcher);
    const inlineGateway = findApiGatewayUrl(html);
    if (inlineGateway) {
        return inlineGateway;
    }

    const scriptUrls = [];
    for (const match of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
        try {
            scriptUrls.push(new URL(match[1], origin).toString());
        } catch {
            // Ignore malformed script src values.
        }
    }

    for (const scriptUrl of scriptUrls.slice(0, 12)) {
        const gateway = findApiGatewayUrl(await fetchTextQuietly(scriptUrl, dispatcher));
        if (gateway) {
            return gateway;
        }
    }

    return null;
}

class AI8Client {
    constructor(options = {}) {
        this.baseUrl = String(options.baseUrl || "https://ai8.rcouyi.com/api").replace(/\/+$/, "");
        this._resolvedApiBaseUrl = null;
        this._apiBaseDiscoveryTask = null;
        this._apiBaseDiscoveryFailedAt = 0;
        this.authToken = String(options.authToken || "").trim();
        this.xAppVersion = String(options.xAppVersion || "3.5.2").trim();
        this.proxyUrl = String(options.proxyUrl || process.env.AI8_PROXY_URL || "").trim();
        this._dispatcher = null;
        if (this.proxyUrl && UndiciProxyAgent) {
            try {
                this._dispatcher = new UndiciProxyAgent(this.proxyUrl);
            } catch {
                this._dispatcher = null;
            }
        }
        this.defaultModel = String(options.defaultModel || "").trim();
        this.requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs))
            ? Number(options.requestTimeoutMs)
            : 300000;
        this.modelCacheTtlMs = Number.isFinite(Number(options.modelCacheTtlMs))
            ? Number(options.modelCacheTtlMs)
            : 300000;
        this.templateCache = {
            data: null,
            expiresAt: 0,
        };
        this._learnedUnsupportedSamplingParams = new Map();
        this._drawScrapeTask = null;

        if (!this.authToken) {
            throw new Error("AI8_AUTH_TOKEN is required.");
        }
    }

    async fetchTemplate({ forceRefresh = false, signal } = {}) {
        const now = Date.now();
        if (!forceRefresh && this.templateCache.data && now < this.templateCache.expiresAt) {
            return this.templateCache.data;
        }

        // The template endpoint is a small JSON list; without a dedicated cap
        // it inherits requestTimeoutMs (5 minutes) and a hung upstream would
        // stall every model listing that waits on it.
        const data = await this.requestJson("/chat/tmpl", {
            signal,
            timeoutMs: TEMPLATE_FETCH_TIMEOUT_MS,
            retryOnNetworkError: true,
        });
        if (!Array.isArray(data?.models) || data.models.length === 0 ||
            !data.models.every(model => model && typeof model.value === "string" && model.value.trim())) {
            throw this._buildError("AI8 对话模型目录为空或格式异常，请检查账号登录状态后重新获取模型。", 502);
        }
        this.templateCache = {
            data,
            expiresAt: Date.now() + this.modelCacheTtlMs,
        };
        return data;
    }

    async fetchModels(options = {}) {
        const template = await this.fetchTemplate(options);
        return Array.isArray(template?.models) ? template.models : [];
    }

    async listSessions(query = {}) {
        return this.requestJson("/chat/session", {
            query,
        });
    }

    async listRecords(sessionId, query = {}) {
        const normalizedSessionId = Number(sessionId);
        if (!Number.isFinite(normalizedSessionId)) {
            throw this._buildError("AI8 session id must be numeric.", 400);
        }

        return this.requestJson(`/chat/record/${normalizedSessionId}`, {
            query,
        });
    }

    async deleteSession(sessionId) {
        const normalizedSessionId = Number(sessionId);
        if (!Number.isFinite(normalizedSessionId)) {
            throw this._buildError("AI8 session id must be numeric.", 400);
        }

        return this.requestJson(`/chat/session/${normalizedSessionId}`, {
            method: "DELETE",
        });
    }

    async submitDraw(options = {}) {
        const model = String(options.model || "openai-draw").trim() || "openai-draw";
        const version = String(options.version || "gpt-image-2").trim() || "gpt-image-2";
        const rawImages = Array.isArray(options.images) ? options.images.filter(Boolean) : [];
        const images = rawImages
            .map((image, index) => (typeof image === "string" ? parseDrawImageEntry(image, index) : image))
            .filter(Boolean);

        const payload = {
            model,
            action: String(options.action || "IMAGINE").trim() || "IMAGINE",
            public: false,
            fast: options.fast === true,
            args: buildDrawArgs({
                model,
                version,
                size: options.size,
                outputMax: options.outputMax,
                quality: options.quality,
                images,
            }),
            prompt: String(options.prompt || ""),
        };

        if ((model === "mj" || model === "niji") && images.length > 0) {
            payload.images = images;
        }

        return this.requestJson("/draw", {
            method: "POST",
            body: payload,
        });
    }

    async getDrawStatus(taskId) {
        const normalizedTaskId = String(taskId || "").trim();
        if (!normalizedTaskId) {
            throw this._buildError("AI8 draw task id is required.", 400);
        }
        return this.requestJson(`/draw/status/${encodeURIComponent(normalizedTaskId)}`);
    }

    async fetchDrawModels(forceRefresh = false) {
        if (!forceRefresh && this._drawModelsCache && Date.now() - this._drawModelsCache.timestamp < DRAW_SCRAPER_TTL_MS) {
            return this._drawModelsCache.models;
        }

        // Background and manual callers share the in-flight template request.
        if (this._drawScrapeTask) {
            return this._drawScrapeTask;
        }

        const task = this._loadDrawModels().finally(() => {
            this._drawScrapeTask = null;
        });
        this._drawScrapeTask = task;
        return task;
    }

    /**
     * Fetch the official catalog directly. On failure keep the previous list;
     * website bundle scraping must not extend a model refresh by tens of seconds.
     */
    async _loadDrawModels() {
        try {
            const template = await this.requestJson("/draw/template", {
                timeoutMs: TEMPLATE_FETCH_TIMEOUT_MS,
                retryOnNetworkError: true,
            });
            const models = parseDrawModelsFromTemplate(template);
            if (models.length >= 5) {
                this._drawModelsError = null;
                this._drawModelsCache = { models, timestamp: Date.now() };
                return models;
            }
            throw new Error("绘图目录为空或格式异常");
        } catch (error) {
            this._drawModelsError = error.message || String(error);
        }

        if (this._drawModelsCache?.models?.length) return this._drawModelsCache.models;
        this._drawModelsCache = {
            models: AI8_DRAW_MODELS.map(entry => ({ ...entry })),
            timestamp: Date.now(),
        };
        return this._drawModelsCache.models;
    }

    async _scrapeDrawModels() {
        const origin = new URL(this.baseUrl).origin;
        const pageHtml = await this._scrapeText(`${origin}/draw`);
        const appName = pageHtml.match(/assets\/(app-[\w.-]+\.js)/)?.[1];
        if (!appName) {
            throw new Error("app bundle not found on /draw page");
        }
        const appJs = await this._scrapeText(`${origin}/assets/${appName}`);
        const chunkNames = [...new Set(
            [...appJs.matchAll(/assets\/(draw-[\w.-]+\.js)/g)].map(match => match[1])
        )];
        if (chunkNames.length === 0) {
            throw new Error("no draw chunks referenced in app bundle");
        }

        const versions = new Set(["mj", "niji"]);
        for (const chunkName of chunkNames) {
            const chunkJs = await this._scrapeText(`${origin}/assets/${chunkName}`);
            for (const version of parseDrawVersionsFromChunk(chunkJs)) {
                versions.add(version);
            }
        }

        const models = [];
        for (const version of versions) {
            const provider = classifyDrawProvider(version);
            if (provider) {
                models.push({ model: provider, version });
            }
        }
        for (const special of ["mj", "niji"]) {
            if (!models.some(entry => entry.version === special)) {
                models.push({ model: special, version: special });
            }
        }
        if (models.length < 5) {
            throw new Error(`implausible draw model list (${models.length} entries)`);
        }

        return models;
    }

    getDrawModel(name) {
        const normalized = String(name || "").trim().replace(/【AI8直连】$/, "").toLowerCase();
        if (!normalized) return null;
        const models = (this._drawModelsCache && Array.isArray(this._drawModelsCache.models))
            ? this._drawModelsCache.models
            : AI8_DRAW_MODELS;
        return models.find(entry => entry.version === normalized) || null;
    }

    async _scrapeText(url) {
        const response = await fetch(url, {
            headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36" },
            signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) {
            throw new Error(`scrape ${url} failed with status ${response.status}`);
        }
        return response.text();
    }

    _findModelEntry(models, requested) {
        const normalizedRequested = String(requested || "").toLowerCase();
        if (!normalizedRequested) {
            return null;
        }

        const exactMatch = models.find(item => String(item?.value || "").toLowerCase() === normalizedRequested);
        if (exactMatch) {
            return { model: exactMatch };
        }

        const shortMatches = models.filter(item => {
            const shortName = String(item?.value || "").split("::").pop();
            return shortName && shortName.toLowerCase() === normalizedRequested;
        });

        if (shortMatches.length === 1) {
            return { model: shortMatches[0] };
        }

        if (shortMatches.length > 1) {
            return { ambiguous: true };
        }

        return null;
    }

    async resolveModel(model) {
        const requested = String(model || this.defaultModel || "").trim();
        if (!requested) {
            throw this._buildError("AI8 model is required.", 400);
        }

        let found = this._findModelEntry(await this.fetchModels(), requested);
        if (!found) {
            // The cached model template may lag the upstream catalog; refresh
            // once before declaring the model unknown.
            found = this._findModelEntry(await this.fetchModels({ forceRefresh: true }), requested);
        }

        if (found?.ambiguous) {
            throw this._buildError(
                `Model "${requested}" is ambiguous on AI8. Use the full provider-qualified model id instead.`,
                400
            );
        }

        if (found?.model) {
            return found.model;
        }

        throw this._buildError(`Model "${requested}" was not found on AI8.`, 400);
    }

    async createSession(options = {}) {
        // A pre-resolved model (e.g. a manually added model name) skips the
        // catalog lookup, which would reject models missing from the template.
        const resolvedModel = options.resolvedModel && options.resolvedModel.value
            ? options.resolvedModel
            : await this.resolveModel(options.model);
        const payload = {
            mcp: Array.isArray(options.mcp) ? options.mcp : [],
            model: resolvedModel.value,
            plugins: options.plugins ?? null,
            rags: Array.isArray(options.rags) ? options.rags : [],
        };

        if (typeof options.name === "string" && options.name.trim()) {
            payload.name = options.name.trim();
        }

        if (typeof options.prompt === "string" && options.prompt.trim()) {
            payload.prompt = options.prompt;
        }

        if (Number.isFinite(Number(options.temperature))) {
            payload.temperature = Number(options.temperature);
        }

        if (Number.isFinite(Number(options.contextCount))) {
            payload.contextCount = Number(options.contextCount);
        }

        if (Number.isFinite(Number(options.maxToken))) {
            payload.maxToken = Number(options.maxToken);
        }

        return this._requestJsonWithSamplingFallback("/chat/session", payload, {
            method: "POST",
        });
    }

    /**
     * Sends a JSON request; if the target model rejects a client-supplied
     * sampling parameter (temperature, top_p, ...), removes it and retries.
     */
    async _requestJsonWithSamplingFallback(path, payload, options = {}) {
        let body = payload;
        const modelKey = payload && typeof payload === "object" && payload.model
            ? String(payload.model)
            : "";
        if (modelKey && body && typeof body === "object") {
            const learned = this._learnedUnsupportedSamplingParams.get(modelKey);
            if (learned && learned.size > 0) {
                body = { ...body };
                for (const param of learned) {
                    delete body[param];
                }
            }
        }

        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                return await this.requestJson(path, { ...options, body });
            } catch (error) {
                const present = body && typeof body === "object"
                    ? new Set(Object.keys(body))
                    : new Set();
                const unsupportedParam = findUnsupportedSamplingParameter(
                    error?.status,
                    error?.message || String(error),
                    present
                );
                if (!unsupportedParam) {
                    throw error;
                }
                if (modelKey) {
                    let learned = this._learnedUnsupportedSamplingParams.get(modelKey);
                    if (!learned) {
                        learned = new Set();
                        this._learnedUnsupportedSamplingParams.set(modelKey, learned);
                    }
                    learned.add(unsupportedParam);
                }
                const { [unsupportedParam]: _removed, ...rest } = body;
                body = rest;
            }
        }
        return this.requestJson(path, { ...options, body });
    }

    buildSessionUpdatePayload(session, patch = {}) {
        return {
            contextCount: Number.isFinite(Number(patch.contextCount ?? session?.contextCount))
                ? Number(patch.contextCount ?? session?.contextCount)
                : 0,
            created: session?.created || "",
            frequencyPenalty: Number.isFinite(Number(patch.frequencyPenalty ?? session?.frequencyPenalty))
                ? Number(patch.frequencyPenalty ?? session?.frequencyPenalty)
                : 0,
            icon: patch.icon ?? session?.icon ?? "",
            id: Number(session?.id),
            localPlugins: patch.localPlugins ?? session?.localPlugins ?? null,
            maxToken: Number.isFinite(Number(patch.maxToken ?? session?.maxToken))
                ? Number(patch.maxToken ?? session?.maxToken)
                : 0,
            mcp: Array.isArray(patch.mcp) ? patch.mcp : Array.isArray(session?.mcp) ? session.mcp : [],
            model: String(patch.model ?? session?.model ?? "").trim(),
            name: String(patch.name ?? session?.name ?? "").trim(),
            plugins: patch.plugins ?? session?.plugins ?? null,
            presencePenalty: Number.isFinite(Number(patch.presencePenalty ?? session?.presencePenalty))
                ? Number(patch.presencePenalty ?? session?.presencePenalty)
                : 0,
            prompt: String(patch.prompt ?? session?.prompt ?? "").trim(),
            rags: Array.isArray(patch.rags) ? patch.rags : Array.isArray(session?.rags) ? session.rags : [],
            temperature: Number.isFinite(Number(patch.temperature ?? session?.temperature))
                ? Number(patch.temperature ?? session?.temperature)
                : 0.7,
            topSort: Number.isFinite(Number(patch.topSort ?? session?.topSort))
                ? Number(patch.topSort ?? session?.topSort)
                : 0,
            uid: Number(session?.uid),
            updated: session?.updated || "",
            useAppId: Number.isFinite(Number(patch.useAppId ?? session?.useAppId))
                ? Number(patch.useAppId ?? session?.useAppId)
                : 0,
        };
    }

    async updateSession(session, patch = {}) {
        const sessionId = Number(session?.id);
        if (!Number.isFinite(sessionId)) {
            throw this._buildError("AI8 session id must be numeric.", 400);
        }

        const payload = this.buildSessionUpdatePayload(session, patch);
        return this._requestJsonWithSamplingFallback(`/chat/session/${sessionId}`, payload, {
            method: "PUT",
        });
    }

    async streamChatCompletion(options = {}, handlers = {}) {
        const payload = {
            files: Array.isArray(options.files)
                ? options.files
                      .map(file => ({
                          data: file?.data,
                          name: file?.name,
                      }))
                      .filter(file => typeof file.data === "string" && file.data && typeof file.name === "string" && file.name)
                : [],
            sessionId: options.sessionId,
            text: options.text || "",
            thinking: Boolean(options.thinking),
        };

        if (typeof options.systemPrompt === "string" && options.systemPrompt.trim()) {
            payload.systemPrompt = options.systemPrompt.trim();
        }

        const response = await this._fetch("/chat/completions", {
            body: payload,
            method: "POST",
            signal: options.signal,
            timeoutMs: options.timeoutMs,
        });

        const contentType = String(response.headers.get("content-type") || "");
        if (!response.ok) {
            const responsePayload = await this._readUnexpectedPayload(response);
            throw this._normalizeError(responsePayload, response.status);
        }

        if (contentType.startsWith("application/json")) {
            const jsonPayload = await response.json();
            if (jsonPayload?.code !== 0) {
                throw this._normalizeError(jsonPayload, response.status);
            }

            if (typeof handlers.onObject === "function") {
                handlers.onObject(jsonPayload.data, jsonPayload);
            }

            if (typeof handlers.onDone === "function") {
                handlers.onDone();
            }

            return {
                record: jsonPayload.data || null,
                taskId: jsonPayload?.data?.taskId || null,
            };
        }

        if (contentType.startsWith("text/plain")) {
            throw this._buildError(await response.text(), response.status || 502);
        }

        if (!contentType.startsWith("text/event-stream")) {
            throw this._buildError(`Unexpected AI8 response content-type: ${contentType || "unknown"}`, 502);
        }

        const decoder = new TextDecoder();
        let buffer = "";
        let finalRecord = null;
        let taskId = response.headers.get("x-chat-task-id") || null;
        const thinkingState = {
            mode: "answer",
            buffer: "",
            reasoning: "",
            text: "",
        };

        let readOffset = 0;

        for await (const chunk of response.body) {
            buffer += decoder.decode(chunk, { stream: true });

            for (;;) {
                const boundary = this._findEventBoundary(buffer, readOffset);
                if (!boundary) {
                    break;
                }

                const rawEvent = buffer.slice(readOffset, boundary.index);
                readOffset = boundary.index + boundary.length;

                const data = this._readEventData(rawEvent);
                if (!data) {
                    continue;
                }

                if (data === "[DONE]") {
                    if (typeof handlers.onDone === "function") {
                        handlers.onDone();
                    }

                    return {
                        record: finalRecord,
                        taskId,
                    };
                }

                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch (error) {
                    throw this._buildError(`Failed to parse AI8 SSE payload: ${error.message}`, 502);
                }

                if (parsed?.code !== 0) {
                    throw this._normalizeError(parsed, response.status || 502);
                }

                if (parsed?.id && !taskId) {
                    taskId = parsed.id;
                }

                if (typeof parsed?.data === "string") {
                    const split = this._splitThinkingChunk(parsed.data, thinkingState);
                    if (split.reasoning && typeof handlers.onReasoning === "function") {
                        handlers.onReasoning(split.reasoning, parsed);
                    }
                    if (split.text && typeof handlers.onText === "function") {
                        handlers.onText(split.text, parsed);
                    }
                    continue;
                }

                if (parsed?.data && typeof parsed.data === "object") {
                    finalRecord = this._normalizeThinkingRecord(parsed.data, thinkingState);
                    if (parsed.data.taskId && !taskId) {
                        taskId = parsed.data.taskId;
                    }

                    if (typeof handlers.onObject === "function") {
                        handlers.onObject(finalRecord, parsed);
                    }
                }
            }

            if (readOffset > 8192) {
                buffer = buffer.slice(readOffset);
                readOffset = 0;
            }
        }

        if (typeof handlers.onDone === "function") {
            handlers.onDone();
        }

        return {
            record: finalRecord,
            taskId,
        };
    }

    _splitThinkingChunk(chunk, state) {
        if (state.mode === "answer") {
            if (chunk.startsWith("<think>")) {
                state.mode = "reasoning";
                state.buffer = "";
                state.reasoning = "";
                state.text = "";
                return this._splitThinkingChunk(chunk.slice("<think>".length), state);
            }
            state.text += chunk;
            return { reasoning: "", text: chunk };
        }

        state.buffer += chunk;
        const marker = "</think>";
        const markerIndex = state.buffer.indexOf(marker);
        if (markerIndex !== -1) {
            const reasoningChunk = state.buffer.slice(0, markerIndex);
            const remainder = state.buffer.slice(markerIndex + marker.length);
            state.buffer = "";
            state.mode = "answer";
            state.reasoning += reasoningChunk;
            state.text = "";
            return {
                reasoning: reasoningChunk,
                text: remainder,
            };
        }

        const keep = Math.min(state.buffer.length, marker.length - 1);
        const flushable = state.buffer.slice(0, state.buffer.length - keep);
        const held = state.buffer.slice(state.buffer.length - keep);
        state.reasoning += flushable;
        state.buffer = held;
        return { reasoning: flushable, text: "" };
    }

    _normalizeThinkingRecord(record, state) {
        if (!record || typeof record !== "object") {
            return record;
        }

        const normalized = { ...record };
        if (typeof record.aiText === "string") {
            const raw = record.aiText;
            let answer = raw;
            let reasoning = "";
            if (raw.startsWith("<think>")) {
                const markerIndex = raw.indexOf("</think>");
                if (markerIndex !== -1) {
                    reasoning = raw.slice("<think>".length, markerIndex);
                    answer = raw.slice(markerIndex + "</think>".length);
                }
            }
            normalized.aiText = answer;
            if (reasoning || state.reasoning) {
                normalized.reasoning_content = reasoning || state.reasoning;
            }
        } else if (state.reasoning) {
            normalized.reasoning_content = state.reasoning;
        }

        return normalized;
    }

    async requestJson(path, options = {}) {
        let response;
        try {
            response = await this._fetch(path, options);
        } catch (error) {
            // A dropped connection before any response is safe to retry for
            // idempotent catalog reads; a caller abort or a timeout is not.
            const transient = options.retryOnNetworkError === true &&
                !options.signal?.aborted &&
                error?.name !== "TimeoutError" &&
                !/aborted due to timeout/i.test(error?.message || "") &&
                /fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(error?.message || "");
            if (!transient) {
                throw error;
            }
            response = await this._fetch(path, options);
        }

        let payload;
        if (typeof response.text !== "function") {
            // Test doubles / minimal response objects may only expose json().
            payload = await response.json();
        } else {
            const text = await response.text();
            try {
                payload = JSON.parse(text);
            } catch {
                if (response.status === 567 || isEdgeOneBlockText(text)) {
                    throw this._buildError(edgeOneBlockError(), 502);
                }
                throw this._buildError(
                    `AI8 returned a non-JSON response for ${path}: ${text.slice(0, 200)}`,
                    502
                );
            }
        }

        if (!response.ok || payload?.code !== 0) {
            throw this._normalizeError(payload, response.status);
        }

        return payload.data;
    }

    async _discoverApiBaseUrl({ forceRefresh = false, currentBaseUrl = null } = {}) {
        if (this._apiBaseDiscoveryTask) {
            return this._apiBaseDiscoveryTask;
        }

        if (!forceRefresh && this._resolvedApiBaseUrl) {
            return null;
        }

        if (Date.now() - this._apiBaseDiscoveryFailedAt < API_BASE_DISCOVERY_COOLDOWN_MS) {
            return null;
        }

        this._apiBaseDiscoveryTask = (async () => {
            let discovered = null;
            try {
                for (const origin of getApiBaseDiscoveryOrigins(this.baseUrl)) {
                    discovered = await discoverApiBaseUrlFromSite(origin, this._dispatcher);
                    if (discovered) {
                        break;
                    }
                }
            } catch {
                discovered = null;
            }

            if (!discovered || discovered === this.baseUrl || discovered === currentBaseUrl ||
                discovered === this._resolvedApiBaseUrl) {
                this._apiBaseDiscoveryFailedAt = Date.now();
                return null;
            }

            this._apiBaseDiscoveryFailedAt = 0;
            return discovered;
        })();

        try {
            return await this._apiBaseDiscoveryTask;
        } finally {
            this._apiBaseDiscoveryTask = null;
        }
    }

    async _fetch(path, options = {}) {
        const {
            body,
            headers = {},
            method = "GET",
            query,
            signal,
            timeoutMs = this.requestTimeoutMs,
        } = options;

        const requestHeaders = {
            Authorization: this.authToken,
            "X-APP-VERSION": this.xAppVersion,
            "X-Locale": "zh-CN",
            "User-Agent": AI8_WEB_USER_AGENT,
            Origin: AI8_WEB_ORIGIN,
            Referer: AI8_WEB_REFERER,
            ...headers,
        };

        let requestBody = body;
        if (
            body &&
            typeof body === "object" &&
            !Buffer.isBuffer(body) &&
            !(body instanceof ArrayBuffer) &&
            typeof body.pipe !== "function"
        ) {
            requestBody = JSON.stringify(body);
            if (!requestHeaders["Content-Type"]) {
                requestHeaders["Content-Type"] = "application/json";
            }
        }

        const makeSignal = () => (signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs));

        const send = () => {
            const url = new URL(path.replace(/^\/+/, ""), `${this._resolvedApiBaseUrl || this.baseUrl}/`);
            if (query && typeof query === "object") {
                for (const [key, value] of Object.entries(query)) {
                    if (value === undefined || value === null || value === "") {
                        continue;
                    }

                    url.searchParams.set(key, String(value));
                }
            }

            return fetch(url, {
                body: requestBody,
                headers: requestHeaders,
                method,
                signal: makeSignal(),
                ...(this._dispatcher ? { dispatcher: this._dispatcher } : {}),
            });
        };

        const requestBaseUrl = this._resolvedApiBaseUrl || this.baseUrl;
        const response = await send();
        if (!isHtmlResponse(response) || typeof requestBody?.pipe === "function") {
            return response;
        }

        // The configured or previously resolved base URL answered with a page
        // instead of the JSON API (AI8 rotates gateway hosts). A resolved
        // gateway that suddenly serves HTML must be rediscovered, not reused
        // forever; then retry once against the current gateway.
        const discoveredBaseUrl = await this._discoverApiBaseUrl({
            forceRefresh: Boolean(this._resolvedApiBaseUrl),
            currentBaseUrl: requestBaseUrl,
        });
        if (!discoveredBaseUrl || discoveredBaseUrl === requestBaseUrl) {
            return response;
        }

        this._resolvedApiBaseUrl = discoveredBaseUrl;
        // Release the discarded page body so the socket is not left hanging.
        response.body?.cancel?.().catch?.(() => {});
        return send();
    }

    async _readUnexpectedPayload(response) {
        const contentType = String(response.headers.get("content-type") || "");
        if (contentType.startsWith("application/json")) {
            return response.json().catch(() => response.text());
        }

        return response.text();
    }

    _normalizeError(source, status = 500) {
        if (source instanceof Error) {
            source.status = source.status || status;
            return source;
        }

        if (typeof source === "string") {
            if (Number(status) === 567 || isEdgeOneBlockText(source)) {
                return this._buildError(edgeOneBlockError(), 502);
            }
            return this._buildError(source, status);
        }

        const message =
            source?.err ||
            source?.msg ||
            source?.message ||
            source?.error?.message ||
            `AI8 request failed with status ${status}`;

        const error = this._buildError(message, this._resolveErrorStatus(source, status, message));
        if (source?.code !== undefined) {
            error.code = source.code;
        }
        if (source && typeof source === "object") {
            error.upstream = source;
        }
        return error;
    }

    _resolveErrorStatus(source, status, message) {
        const numericStatus = Number(status);
        if (Number.isFinite(numericStatus) && numericStatus >= 400) {
            return numericStatus;
        }

        const text = String(message || "").trim().toLowerCase();
        if (!text) {
            return 502;
        }

        if (
            text.includes("授权登陆已过期") ||
            text.includes("重新登陆") ||
            text.includes("重新登录") ||
            text.includes("login expired") ||
            text.includes("token expired") ||
            text.includes("unauthorized")
        ) {
            return 401;
        }

        if (text.includes("无权限") || text.includes("forbidden") || text.includes("permission denied")) {
            return 403;
        }

        if (
            text.includes("rate limit") ||
            text.includes("too many requests") ||
            text.includes("请求过于频繁") ||
            text.includes("频率过高")
        ) {
            return 429;
        }

        if (
            text.includes("invalid") ||
            text.includes("参数") ||
            text.includes("格式") ||
            text.includes("not found") ||
            text.includes("不存在") ||
            text.includes("ambiguous")
        ) {
            return 400;
        }

        return 502;
    }

    _buildError(message, status = 500) {
        const error = new Error(message);
        error.status = status;
        return error;
    }

    _findEventBoundary(buffer, fromIndex = 0) {
        // Prefer indexOf over a full-buffer regex to avoid O(n^2) rescanning on
        // long streams. Find the earliest of \n\n and \r\n\r\n.
        const lfIndex = buffer.indexOf("\n\n", fromIndex);
        const crlfIndex = buffer.indexOf("\r\n\r\n", fromIndex);

        if (lfIndex === -1) {
            if (crlfIndex === -1) {
                return null;
            }
            return { index: crlfIndex, length: 4 };
        }

        if (crlfIndex === -1) {
            return { index: lfIndex, length: 2 };
        }

        return lfIndex <= crlfIndex
            ? { index: lfIndex, length: 2 }
            : { index: crlfIndex, length: 4 };
    }

    _readEventData(rawEvent) {
        const lines = rawEvent.split(/\r?\n/);
        const dataLines = [];

        for (const line of lines) {
            if (!line.startsWith("data:")) {
                continue;
            }

            dataLines.push(line.slice(5).trimStart());
        }

        return dataLines.join("\n");
    }
}

module.exports = AI8Client;
module.exports.AI8_DRAW_MODELS = AI8_DRAW_MODELS;
module.exports.resolveDrawModel = resolveDrawModel;
module.exports.sizeToAspectRatio = sizeToAspectRatio;
module.exports.parseDrawVersionsFromChunk = parseDrawVersionsFromChunk;
module.exports.parseDrawModelsFromTemplate = parseDrawModelsFromTemplate;
module.exports.classifyDrawProvider = classifyDrawProvider;
module.exports.parseDrawImageEntry = parseDrawImageEntry;
module.exports.getImageDimensions = getImageDimensions;
module.exports.buildDrawArgs = buildDrawArgs;

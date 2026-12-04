"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { normalizeCookieList } = require("./unlimitedai-client");

const EDITABLE_FIELDS = [
    "adminToken",
    "ai8AuthToken",
    "ai8BaseUrl",
    "ai8DefaultModel",
    "ai8DefaultThinking",
    "ai8RequestTimeoutMs",
    "ai8MinOutputTokens",
    "ai8DeleteSessionAfterResponse",
    "ai8ReuseSessionInjectSystemPrompt",
    "ai8UseSharedSession",
    "ai8SharedSessionId",
    "ai8XAppVersion",
    "apiKeys",
    "mediaFetchTimeoutMs",
    "publicBaseUrl",
    "requestBodyLimit",
    "ai8ImageModels",
    "ai8AllowedModels",
    "ai8BlacklistedModels",
    "blacklistedModels",
    "customChannels",
    "gptallEnabled",
    "gptallBaseUrl",
    "gptallAuthToken",
    "gptallCookie",
    "gptallFingerprint",
    "gptallDefaultModel",
    "gptallAllowedModels",
    "gptallBlacklistedModels",
    "gptallRequestTimeoutMs",
    "gptallDeleteGroupAfterResponse",
    "freegptEnabled",
    "freegptBaseUrl",
    "freegptUuid",
    "freegptClientIp",
    "freegptDefaultModel",
    "freegptAllowedModels",
    "freegptBlacklistedModels",
    "freegptRequestTimeoutMs",
    "lsshirtaiEnabled",
    "lsshirtaiBaseUrl",
    "lsshirtaiAuthToken",
    "lsshirtaiXAppVersion",
    "lsshirtaiDefaultModel",
    "lsshirtaiAllowedModels",
    "lsshirtaiBlacklistedModels",
    "lsshirtaiRequestTimeoutMs",
    "lsshirtaiDeleteSessionAfterResponse",
    "unlimitedaiEnabled",
    "unlimitedaiBaseUrl",
    "unlimitedaiCookies",
    "unlimitedaiDefaultModel",
    "unlimitedaiAllowedModels",
    "unlimitedaiBlacklistedModels",
    "unlimitedaiCustomModels",
    "unlimitedaiRequestTimeoutMs",
    "asrEnabled",
    "asrBaseUrl",
    "asrApiKeys",
    "asrDefaultModel",
    "asrRequestTimeoutMs",
    "ai8CustomModels",
    "gptallCustomModels",
    "freegptCustomModels",
    "lsshirtaiCustomModels",
];

class RuntimeConfigStore {
    constructor(options = {}) {
        this.envPath = path.resolve(options.envPath || path.resolve(process.cwd(), ".env"));
        this.storePath = path.resolve(
            options.storePath || process.env.AI8_CONFIG_PATH || path.resolve(process.cwd(), "data", "config.json")
        );
        this.generatedAdminToken = null;
        this.baseRawConfig = this._buildBaseRawConfig(options.defaults || {});
        this.overrideRawConfig = this._readOverrideFile();
        this.runtimeConfig = this._resolveRuntimeConfig();
    }

    getConfig() {
        return { ...this.runtimeConfig };
    }

    getStorePath() {
        return this.storePath;
    }

    getAdminTokens() {
        const tokens = [];
        if (this.runtimeConfig.adminToken) {
            tokens.push(this.runtimeConfig.adminToken);
        }

        for (const apiKey of this.runtimeConfig.apiKeys) {
            tokens.push(apiKey);
        }

        if (tokens.length === 0) {
            if (!this.generatedAdminToken) {
                this.generatedAdminToken = crypto.randomBytes(18).toString("hex");
            }
            tokens.push(this.generatedAdminToken);
        }

        return [...new Set(tokens.filter(Boolean))];
    }

    getAdminAuthMode() {
        if (this.runtimeConfig.adminToken) {
            return "admin_token";
        }

        if (this.runtimeConfig.apiKeys.length > 0) {
            return "api_key";
        }

        return "generated_token";
    }

    getEditableConfig() {
        return {
            adminToken: this.runtimeConfig.adminToken,
            ai8AuthToken: this.runtimeConfig.ai8AuthToken,
            ai8BaseUrl: this.runtimeConfig.ai8BaseUrl,
            ai8DefaultModel: this.runtimeConfig.ai8DefaultModel,
            ai8DefaultThinking: this.runtimeConfig.ai8DefaultThinking,
            ai8RequestTimeoutMs: this.runtimeConfig.ai8RequestTimeoutMs,
            ai8MinOutputTokens: this.runtimeConfig.ai8MinOutputTokens,
            ai8DeleteSessionAfterResponse: this.runtimeConfig.ai8DeleteSessionAfterResponse,
            ai8ReuseSessionInjectSystemPrompt: this.runtimeConfig.ai8ReuseSessionInjectSystemPrompt,
            ai8UseSharedSession: this.runtimeConfig.ai8UseSharedSession,
            ai8SharedSessionId: this.runtimeConfig.ai8SharedSessionId,
            ai8XAppVersion: this.runtimeConfig.ai8XAppVersion,
            apiKeys: this.runtimeConfig.apiKeys.join(","),
            mediaFetchTimeoutMs: this.runtimeConfig.mediaFetchTimeoutMs,
            publicBaseUrl: this.runtimeConfig.publicBaseUrl,
            requestBodyLimit: this.runtimeConfig.requestBodyLimit,
            ai8ImageModels: this.runtimeConfig.ai8ImageModels.join(","),
            ai8AllowedModels: this.runtimeConfig.ai8AllowedModels.join(","),
            ai8BlacklistedModels: this.runtimeConfig.ai8BlacklistedModels.join(","),
            blacklistedModels: this.runtimeConfig.blacklistedModels.join(","),
            customChannels: this.runtimeConfig.customChannels,
            gptallEnabled: this.runtimeConfig.gptallEnabled,
            gptallBaseUrl: this.runtimeConfig.gptallBaseUrl,
            gptallAuthToken: this.runtimeConfig.gptallAuthToken,
            gptallCookie: this.runtimeConfig.gptallCookie,
            gptallFingerprint: this.runtimeConfig.gptallFingerprint,
            gptallDefaultModel: this.runtimeConfig.gptallDefaultModel,
            gptallAllowedModels: this.runtimeConfig.gptallAllowedModels.join(","),
            gptallBlacklistedModels: this.runtimeConfig.gptallBlacklistedModels.join(","),
            gptallRequestTimeoutMs: this.runtimeConfig.gptallRequestTimeoutMs,
            gptallDeleteGroupAfterResponse: this.runtimeConfig.gptallDeleteGroupAfterResponse,
            freegptEnabled: this.runtimeConfig.freegptEnabled,
            freegptBaseUrl: this.runtimeConfig.freegptBaseUrl,
            freegptUuid: this.runtimeConfig.freegptUuid,
            freegptClientIp: this.runtimeConfig.freegptClientIp,
            freegptDefaultModel: this.runtimeConfig.freegptDefaultModel,
            freegptAllowedModels: this.runtimeConfig.freegptAllowedModels.join(","),
            freegptBlacklistedModels: this.runtimeConfig.freegptBlacklistedModels.join(","),
            freegptRequestTimeoutMs: this.runtimeConfig.freegptRequestTimeoutMs,
            lsshirtaiEnabled: this.runtimeConfig.lsshirtaiEnabled,
            lsshirtaiBaseUrl: this.runtimeConfig.lsshirtaiBaseUrl,
            lsshirtaiAuthToken: this.runtimeConfig.lsshirtaiAuthToken,
            lsshirtaiXAppVersion: this.runtimeConfig.lsshirtaiXAppVersion,
            lsshirtaiDefaultModel: this.runtimeConfig.lsshirtaiDefaultModel,
            lsshirtaiAllowedModels: this.runtimeConfig.lsshirtaiAllowedModels.join(","),
            lsshirtaiBlacklistedModels: this.runtimeConfig.lsshirtaiBlacklistedModels.join(","),
            lsshirtaiRequestTimeoutMs: this.runtimeConfig.lsshirtaiRequestTimeoutMs,
            lsshirtaiDeleteSessionAfterResponse: this.runtimeConfig.lsshirtaiDeleteSessionAfterResponse,
            unlimitedaiEnabled: this.runtimeConfig.unlimitedaiEnabled,
            unlimitedaiBaseUrl: this.runtimeConfig.unlimitedaiBaseUrl,
            unlimitedaiCookies: this.runtimeConfig.unlimitedaiCookies.join("\n"),
            unlimitedaiDefaultModel: this.runtimeConfig.unlimitedaiDefaultModel,
            unlimitedaiAllowedModels: this.runtimeConfig.unlimitedaiAllowedModels.join(","),
            unlimitedaiBlacklistedModels: this.runtimeConfig.unlimitedaiBlacklistedModels.join(","),
            unlimitedaiCustomModels: this.runtimeConfig.unlimitedaiCustomModels.join(","),
            unlimitedaiRequestTimeoutMs: this.runtimeConfig.unlimitedaiRequestTimeoutMs,
            asrEnabled: this.runtimeConfig.asrEnabled,
            asrBaseUrl: this.runtimeConfig.asrBaseUrl,
            asrApiKeys: this.runtimeConfig.asrApiKeys.join("\n"),
            asrDefaultModel: this.runtimeConfig.asrDefaultModel,
            asrRequestTimeoutMs: this.runtimeConfig.asrRequestTimeoutMs,
            ai8CustomModels: this.runtimeConfig.ai8CustomModels.join(","),
            gptallCustomModels: this.runtimeConfig.gptallCustomModels.join(","),
            freegptCustomModels: this.runtimeConfig.freegptCustomModels.join(","),
            lsshirtaiCustomModels: this.runtimeConfig.lsshirtaiCustomModels.join(","),
        };
    }

    updateConfig(patch = {}) {
        const sanitizedPatch = sanitizeEditablePatch(patch);
        this.overrideRawConfig = {
            ...this.overrideRawConfig,
            ...sanitizedPatch,
            updatedAt: new Date().toISOString(),
        };

        this._writeOverrideFile(this.overrideRawConfig);
        this.runtimeConfig = this._resolveRuntimeConfig();
        return this.getConfig();
    }

    _buildBaseRawConfig(defaults) {
        return {
            adminToken: process.env.ADMIN_TOKEN,
            ai8AuthToken: process.env.AI8_AUTH_TOKEN,
            ai8BaseUrl: process.env.AI8_BASE_URL,
            ai8DefaultModel: process.env.AI8_DEFAULT_MODEL,
            ai8DefaultThinking: process.env.AI8_DEFAULT_THINKING,
            ai8RequestTimeoutMs: process.env.AI8_REQUEST_TIMEOUT_MS,
            ai8MinOutputTokens: process.env.AI8_MIN_OUTPUT_TOKENS,
            ai8DeleteSessionAfterResponse: process.env.AI8_DELETE_SESSION_AFTER_RESPONSE,
            ai8ReuseSessionInjectSystemPrompt: process.env.AI8_REUSE_SESSION_INJECT_SYSTEM_PROMPT,
            ai8UseSharedSession: process.env.AI8_USE_SHARED_SESSION,
            ai8SharedSessionId: process.env.AI8_SHARED_SESSION_ID,
            ai8XAppVersion: process.env.AI8_X_APP_VERSION,
            apiKeys: process.env.API_KEYS,
            mediaFetchTimeoutMs: process.env.MEDIA_FETCH_TIMEOUT_MS,
            port: process.env.PORT,
            logSlowThresholdMs: process.env.LOG_SLOW_THRESHOLD_MS,
            publicBaseUrl: process.env.PUBLIC_BASE_URL,
            requestBodyLimit: process.env.REQUEST_BODY_LIMIT,
            ai8ImageModels: process.env.AI8_IMAGE_MODELS,
            ai8AllowedModels: process.env.AI8_ALLOWED_MODELS,
            ai8BlacklistedModels: process.env.AI8_BLACKLISTED_MODELS,
            blacklistedModels: process.env.BLACKLISTED_MODELS,
            customChannels: [],
            gptallEnabled: process.env.GPTALL_ENABLED,
            gptallBaseUrl: process.env.GPTALL_BASE_URL,
            gptallAuthToken: process.env.GPTALL_AUTH_TOKEN,
            gptallCookie: process.env.GPTALL_COOKIE,
            gptallFingerprint: process.env.GPTALL_FINGERPRINT,
            gptallDefaultModel: process.env.GPTALL_DEFAULT_MODEL,
            gptallAllowedModels: process.env.GPTALL_ALLOWED_MODELS,
            gptallBlacklistedModels: process.env.GPTALL_BLACKLISTED_MODELS,
            gptallRequestTimeoutMs: process.env.GPTALL_REQUEST_TIMEOUT_MS,
            gptallDeleteGroupAfterResponse: process.env.GPTALL_DELETE_GROUP_AFTER_RESPONSE,
            freegptEnabled: process.env.FREEGPT_ENABLED,
            freegptBaseUrl: process.env.FREEGPT_BASE_URL,
            freegptUuid: process.env.FREEGPT_UUID,
            freegptClientIp: process.env.FREEGPT_CLIENT_IP,
            freegptDefaultModel: process.env.FREEGPT_DEFAULT_MODEL,
            freegptAllowedModels: process.env.FREEGPT_ALLOWED_MODELS,
            freegptBlacklistedModels: process.env.FREEGPT_BLACKLISTED_MODELS,
            freegptRequestTimeoutMs: process.env.FREEGPT_REQUEST_TIMEOUT_MS,
            lsshirtaiEnabled: process.env.LSSHIRTAI_ENABLED,
            lsshirtaiBaseUrl: process.env.LSSHIRTAI_BASE_URL,
            lsshirtaiAuthToken: process.env.LSSHIRTAI_AUTH_TOKEN,
            lsshirtaiXAppVersion: process.env.LSSHIRTAI_X_APP_VERSION,
            lsshirtaiDefaultModel: process.env.LSSHIRTAI_DEFAULT_MODEL,
            lsshirtaiAllowedModels: process.env.LSSHIRTAI_ALLOWED_MODELS,
            lsshirtaiBlacklistedModels: process.env.LSSHIRTAI_BLACKLISTED_MODELS,
            lsshirtaiRequestTimeoutMs: process.env.LSSHIRTAI_REQUEST_TIMEOUT_MS,
            lsshirtaiDeleteSessionAfterResponse: process.env.LSSHIRTAI_DELETE_SESSION_AFTER_RESPONSE,
            unlimitedaiEnabled: process.env.UNLIMITAI_ENABLED,
            unlimitedaiBaseUrl: process.env.UNLIMITAI_BASE_URL,
            unlimitedaiCookies: process.env.UNLIMITAI_COOKIES,
            unlimitedaiDefaultModel: process.env.UNLIMITAI_DEFAULT_MODEL,
            unlimitedaiAllowedModels: process.env.UNLIMITAI_ALLOWED_MODELS,
            unlimitedaiBlacklistedModels: process.env.UNLIMITAI_BLACKLISTED_MODELS,
            unlimitedaiRequestTimeoutMs: process.env.UNLIMITAI_REQUEST_TIMEOUT_MS,
            asrEnabled: process.env.ASR_ENABLED,
            asrBaseUrl: process.env.ASR_BASE_URL,
            asrApiKeys: process.env.ASR_API_KEYS,
            asrDefaultModel: process.env.ASR_DEFAULT_MODEL,
            asrRequestTimeoutMs: process.env.ASR_REQUEST_TIMEOUT_MS,
            unlimitedaiCustomModels: process.env.UNLIMITAI_CUSTOM_MODELS,
            ai8CustomModels: process.env.AI8_CUSTOM_MODELS,
            gptallCustomModels: process.env.GPTALL_CUSTOM_MODELS,
            freegptCustomModels: process.env.FREEGPT_CUSTOM_MODELS,
            lsshirtaiCustomModels: process.env.LSSHIRTAI_CUSTOM_MODELS,
            ...defaults,
        };
    }

    _readOverrideFile() {
        if (!fs.existsSync(this.storePath)) {
            return {};
        }

        let content;
        try {
            content = fs.readFileSync(this.storePath, "utf8");
        } catch (error) {
            console.error(`[ai8-config] could not read ${this.storePath}: ${error.message}`);
            return {};
        }

        // Windows editors commonly save with a UTF-8 BOM, which JSON.parse rejects.
        const cleaned = content.replace(/^\uFEFF/, "").trim();
        if (!cleaned) {
            return {};
        }

        try {
            const parsed = JSON.parse(cleaned);
            return parsed && typeof parsed === "object" ? parsed : {};
        } catch (error) {
            return this._recoverFromUnreadableConfig(content, error);
        }
    }

    // A configuration that cannot be parsed must never be silently discarded:
    // every UI-configured setting (whitelists, blacklists, manual models,
    // channels) lives in this file. Keep the broken content aside for manual
    // recovery and fall back to the last good backup before starting empty.
    _recoverFromUnreadableConfig(content, parseError) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const quarantinedPath = `${this.storePath}.invalid-${stamp}.json`;
        try {
            fs.writeFileSync(quarantinedPath, content, "utf8");
            console.error(
                `[ai8-config] ${this.storePath} is not valid JSON (${parseError.message}). ` +
                `The broken file was preserved as ${quarantinedPath} for manual recovery.`
            );
        } catch (quarantineError) {
            console.error(
                `[ai8-config] ${this.storePath} is not valid JSON (${parseError.message}) and ` +
                `preserving it failed: ${quarantineError.message}`
            );
        }

        const backupPath = `${this.storePath}.bak`;
        try {
            if (fs.existsSync(backupPath)) {
                const parsed = JSON.parse(fs.readFileSync(backupPath, "utf8").replace(/^\uFEFF/, ""));
                if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
                    console.error(`[ai8-config] continuing with the last good configuration from ${backupPath}.`);
                    return parsed;
                }
            }
        } catch (backupError) {
            console.error(`[ai8-config] the backup ${backupPath} is unusable too: ${backupError.message}`);
        }

        console.error("[ai8-config] starting with the default configuration.");
        return {};
    }

    _resolveRuntimeConfig() {
        const mergedRawConfig = {
            ...this.baseRawConfig,
            ...this.overrideRawConfig,
        };

        return normalizeConfig(mergedRawConfig);
    }

    _writeOverrideFile(content) {
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });

        // Keep the last good version so a corrupted write (or a bad manual edit
        // followed by a save) can still be recovered.
        try {
            if (fs.existsSync(this.storePath)) {
                const current = fs.readFileSync(this.storePath, "utf8");
                JSON.parse(current.replace(/^\uFEFF/, ""));
                fs.copyFileSync(this.storePath, `${this.storePath}.bak`);
            }
        } catch {
            // The current file is not valid JSON anyway; the recovery path
            // preserves it on the next boot.
        }

        // Write via temp file + rename so a crash mid-write can never leave a
        // truncated configuration behind.
        const tempPath = `${this.storePath}.tmp-${process.pid}`;
        fs.writeFileSync(tempPath, JSON.stringify(content, null, 2), "utf8");
        fs.renameSync(tempPath, this.storePath);
    }
}

function sanitizeEditablePatch(patch = {}) {
    const sanitized = {};
    for (const key of EDITABLE_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) {
            continue;
        }

        if (key === "unlimitedaiCookies") {
            // Store only the extracted auth pairs, so pasting a whole browser
            // cookie header does not persist analytics cookies to disk.
            sanitized[key] = normalizeCookieList(patch[key]).join("\n");
            continue;
        }

        sanitized[key] = patch[key];
    }

    return sanitized;
}

function normalizeConfig(source = {}) {
    return {
        adminToken: normalizeString(source.adminToken || source.ADMIN_TOKEN),
        ai8AuthToken: normalizeString(source.ai8AuthToken || source.AI8_AUTH_TOKEN),
        ai8BaseUrl: normalizeString(source.ai8BaseUrl || source.AI8_BASE_URL || "https://ai8.rcouyi.com/api"),
        ai8DefaultModel: normalizeString(source.ai8DefaultModel || source.AI8_DEFAULT_MODEL || "openai_chat::gpt-4.1-mini"),
        ai8DefaultThinking: parseBoolean(source.ai8DefaultThinking ?? source.AI8_DEFAULT_THINKING, false),
        ai8RequestTimeoutMs: parseNumber(source.ai8RequestTimeoutMs ?? source.AI8_REQUEST_TIMEOUT_MS, 300000),
        ai8MinOutputTokens: parseNumber(source.ai8MinOutputTokens ?? source.AI8_MIN_OUTPUT_TOKENS, 8192),
        ai8DeleteSessionAfterResponse: parseBoolean(
            source.ai8DeleteSessionAfterResponse ?? source.AI8_DELETE_SESSION_AFTER_RESPONSE,
            false
        ),
        ai8ReuseSessionInjectSystemPrompt: parseBoolean(
            source.ai8ReuseSessionInjectSystemPrompt ?? source.AI8_REUSE_SESSION_INJECT_SYSTEM_PROMPT,
            false
        ),
        ai8UseSharedSession: parseBoolean(
            source.ai8UseSharedSession ?? source.AI8_USE_SHARED_SESSION,
            true
        ),
        ai8SharedSessionId: parseOptionalNumber(source.ai8SharedSessionId ?? source.AI8_SHARED_SESSION_ID),
        ai8XAppVersion: normalizeString(source.ai8XAppVersion || source.AI8_X_APP_VERSION || "3.0.1"),
        apiKeys: parseCsv(source.apiKeys ?? source.API_KEYS),
        mediaFetchTimeoutMs: parseNumber(source.mediaFetchTimeoutMs ?? source.MEDIA_FETCH_TIMEOUT_MS, 60000),
        port: parseNumber(process.env.PORT, 7865),
        logSlowThresholdMs: parseNumber(source.logSlowThresholdMs ?? source.LOG_SLOW_THRESHOLD_MS, 0),
        publicBaseUrl: normalizeString(source.publicBaseUrl || source.PUBLIC_BASE_URL),
        requestBodyLimit: normalizeString(source.requestBodyLimit || source.REQUEST_BODY_LIMIT || "50mb"),
        ai8ImageModels: parseCsv(source.ai8ImageModels ?? source.AI8_IMAGE_MODELS ?? "gpt-image-1,gpt-image-2,dall-e-3"),
        ai8AllowedModels: parseCsv(source.ai8AllowedModels ?? source.AI8_ALLOWED_MODELS ?? ""),
        ai8BlacklistedModels: parseCsv(source.ai8BlacklistedModels ?? source.AI8_BLACKLISTED_MODELS ?? ""),
        blacklistedModels: parseCsv(source.blacklistedModels ?? source.BLACKLISTED_MODELS ?? ""),
        customChannels: Array.isArray(source.customChannels) ? source.customChannels : [],
        gptallEnabled: parseBoolean(source.gptallEnabled ?? source.GPTALL_ENABLED, false),
        gptallBaseUrl: normalizeString(source.gptallBaseUrl || source.GPTALL_BASE_URL || "https://gpt-all.chat/api"),
        gptallAuthToken: normalizeString(source.gptallAuthToken || source.GPTALL_AUTH_TOKEN),
        gptallCookie: normalizeString(source.gptallCookie || source.GPTALL_COOKIE),
        gptallFingerprint: normalizeString(source.gptallFingerprint || source.GPTALL_FINGERPRINT || "89346554"),
        gptallDefaultModel: normalizeString(source.gptallDefaultModel || source.GPTALL_DEFAULT_MODEL),
        gptallAllowedModels: parseCsv(source.gptallAllowedModels ?? source.GPTALL_ALLOWED_MODELS ?? ""),
        gptallBlacklistedModels: parseCsv(source.gptallBlacklistedModels ?? source.GPTALL_BLACKLISTED_MODELS ?? ""),
        gptallRequestTimeoutMs: parseNumber(
            source.gptallRequestTimeoutMs ?? source.GPTALL_REQUEST_TIMEOUT_MS,
            300000
        ),
        gptallDeleteGroupAfterResponse: parseBoolean(
            source.gptallDeleteGroupAfterResponse ?? source.GPTALL_DELETE_GROUP_AFTER_RESPONSE,
            true
        ),
        freegptEnabled: parseBoolean(source.freegptEnabled ?? source.FREEGPT_ENABLED, false),
        freegptBaseUrl: normalizeString(source.freegptBaseUrl || source.FREEGPT_BASE_URL || "https://chat1.freegpt.work"),
        freegptUuid: normalizeString(source.freegptUuid || source.FREEGPT_UUID),
        freegptClientIp: normalizeString(source.freegptClientIp || source.FREEGPT_CLIENT_IP),
        freegptDefaultModel: normalizeString(source.freegptDefaultModel || source.FREEGPT_DEFAULT_MODEL || "gpt-4o-mini"),
        freegptAllowedModels: parseCsv(source.freegptAllowedModels ?? source.FREEGPT_ALLOWED_MODELS ?? ""),
        freegptBlacklistedModels: parseCsv(source.freegptBlacklistedModels ?? source.FREEGPT_BLACKLISTED_MODELS ?? ""),
        freegptRequestTimeoutMs: parseNumber(
            source.freegptRequestTimeoutMs ?? source.FREEGPT_REQUEST_TIMEOUT_MS,
            300000
        ),
        lsshirtaiEnabled: parseBoolean(source.lsshirtaiEnabled ?? source.LSSHIRTAI_ENABLED, false),
        lsshirtaiBaseUrl: normalizeString(
            source.lsshirtaiBaseUrl || source.LSSHIRTAI_BASE_URL || "https://www.lsshirtai.com/api"
        ),
        lsshirtaiAuthToken: normalizeString(source.lsshirtaiAuthToken || source.LSSHIRTAI_AUTH_TOKEN),
        lsshirtaiXAppVersion: normalizeString(
            source.lsshirtaiXAppVersion || source.LSSHIRTAI_X_APP_VERSION || "3.4.2"
        ),
        lsshirtaiDefaultModel: normalizeString(
            source.lsshirtaiDefaultModel || source.LSSHIRTAI_DEFAULT_MODEL || "google::gemini-3.7-flash"
        ),
        lsshirtaiAllowedModels: parseCsv(source.lsshirtaiAllowedModels ?? source.LSSHIRTAI_ALLOWED_MODELS ?? ""),
        lsshirtaiBlacklistedModels: parseCsv(
            source.lsshirtaiBlacklistedModels ?? source.LSSHIRTAI_BLACKLISTED_MODELS ?? ""
        ),
        lsshirtaiRequestTimeoutMs: parseNumber(
            source.lsshirtaiRequestTimeoutMs ?? source.LSSHIRTAI_REQUEST_TIMEOUT_MS,
            300000
        ),
        lsshirtaiDeleteSessionAfterResponse: parseBoolean(
            source.lsshirtaiDeleteSessionAfterResponse ?? source.LSSHIRTAI_DELETE_SESSION_AFTER_RESPONSE,
            true
        ),
        ai8CustomModels: parseCsv(source.ai8CustomModels ?? source.AI8_CUSTOM_MODELS ?? ""),
        gptallCustomModels: parseCsv(source.gptallCustomModels ?? source.GPTALL_CUSTOM_MODELS ?? ""),
        freegptCustomModels: parseCsv(source.freegptCustomModels ?? source.FREEGPT_CUSTOM_MODELS ?? ""),
        lsshirtaiCustomModels: parseCsv(source.lsshirtaiCustomModels ?? source.LSSHIRTAI_CUSTOM_MODELS ?? ""),
        unlimitedaiEnabled: parseBoolean(source.unlimitedaiEnabled ?? source.UNLIMITAI_ENABLED, false),
        unlimitedaiBaseUrl: normalizeString(
            source.unlimitedaiBaseUrl || source.UNLIMITAI_BASE_URL || "https://app.unlimitedai.chat"
        ),
        unlimitedaiCookies: parseCookieList(
            source.unlimitedaiCookies ?? source.unlimitedaiCookie ?? source.UNLIMITAI_COOKIES
        ),
        unlimitedaiDefaultModel: normalizeString(
            source.unlimitedaiDefaultModel || source.UNLIMITAI_DEFAULT_MODEL || "chat-model"
        ),
        unlimitedaiAllowedModels: parseCsv(
            source.unlimitedaiAllowedModels ?? source.UNLIMITAI_ALLOWED_MODELS ?? ""
        ),
        unlimitedaiBlacklistedModels: parseCsv(
            source.unlimitedaiBlacklistedModels ?? source.UNLIMITAI_BLACKLISTED_MODELS ?? ""
        ),
        unlimitedaiCustomModels: parseCsv(
            source.unlimitedaiCustomModels ?? source.UNLIMITAI_CUSTOM_MODELS ?? ""
        ),
        unlimitedaiRequestTimeoutMs: parseNumber(
            source.unlimitedaiRequestTimeoutMs ?? source.UNLIMITAI_REQUEST_TIMEOUT_MS,
            300000
        ),
        asrEnabled: parseBoolean(source.asrEnabled ?? source.ASR_ENABLED, false),
        asrBaseUrl: normalizeString(source.asrBaseUrl || source.ASR_BASE_URL),
        asrApiKeys: parseKeyList(source.asrApiKeys ?? source.ASR_API_KEYS),
        asrDefaultModel: normalizeString(source.asrDefaultModel || source.ASR_DEFAULT_MODEL),
        asrRequestTimeoutMs: parseNumber(
            source.asrRequestTimeoutMs ?? source.ASR_REQUEST_TIMEOUT_MS,
            120000
        ),
    };
}

function normalizeString(value) {
    return String(value || "").trim();
}

function parseBoolean(value, fallback = false) {
    if (value === undefined || value === null || value === "") {
        return fallback;
    }

    if (typeof value === "boolean") {
        return value;
    }

    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
        return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
        return false;
    }

    return fallback;
}

function parseCsv(value) {
    if (Array.isArray(value)) {
        return value.map(item => normalizeString(item)).filter(Boolean);
    }

    return String(value || "")
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);
}

// Session cookie headers may contain commas, semicolons and equals signs, so
// they are stored one per line. Full pasted headers are reduced to the
// authentication pairs by the UnlimitedAI client's normalizer.
function parseCookieList(value) {
    return normalizeCookieList(value);
}

// API keys for the ASR channel: one per line (commas also accepted).
function parseKeyList(value) {
    if (Array.isArray(value)) {
        return [...new Set(value.map(item => normalizeString(item)).filter(Boolean))];
    }

    return [
        ...new Set(
            String(value || "")
                .split(/[\r\n,]+/)
                .map(item => item.trim())
                .filter(Boolean)
        ),
    ];
}

function parseNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function parseOptionalNumber(value) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

module.exports = RuntimeConfigStore;

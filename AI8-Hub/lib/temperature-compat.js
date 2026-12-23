"use strict";

// Reasoning models often accept only the provider default sampling settings
// and reject client-supplied values with 400, e.g. OpenAI's:
//   "Unsupported value: 'temperature' does not support 0.69 with this model.
//    Only the default (1) value is supported."
//   "Unsupported parameter: 'top_p' is not supported with this model."
// or Anthropic's:
//   "temperature may only be set to 1 when thinking is enabled".
// Callers remove the offending parameter from the request and retry.
const RETRYABLE_SAMPLING_PARAMETERS = [
    "temperature",
    "top_p",
    "presence_penalty",
    "frequency_penalty",
    "top_k",
];

function toErrorText(body) {
    if (typeof body === "string") {
        return body;
    }
    if (body instanceof Error) {
        return body.message || "";
    }
    if (body && typeof body === "object") {
        try {
            return JSON.stringify(body);
        } catch {
            return "";
        }
    }
    return "";
}

/**
 * Returns the name of a retryable sampling parameter rejected by the upstream
 * error, or null when the error is not about a removable sampling parameter.
 * `presentParameters` (optional Set) restricts the match to parameters that
 * actually exist in the request body.
 */
function findUnsupportedSamplingParameter(status, body, presentParameters = null) {
    const numeric = Number(status);
    if (Number.isFinite(numeric) && numeric >= 200 && numeric < 300) {
        return null;
    }

    const text = toErrorText(body);
    if (!text) {
        return null;
    }

    const hasRejection = /unsupported parameter|unsupported value|does not support|is not supported|not supported with this model|only the default|only be set to|may only be set to|only supports|not allowed/i.test(text);
    if (!hasRejection) {
        return null;
    }

    const isPresent = name => !presentParameters || presentParameters.has(name);
    const explicitPatterns = [
        /unsupported (?:parameter|value)\s*[:\-]?\s*['"`]?([a-zA-Z0-9_]+)['"`]?/i,
        /['"`]([a-zA-Z0-9_]+)['"`]\s+(?:is not supported|not supported|does not support)/i,
        /parameter\s+['"`]?([a-zA-Z0-9_]+)['"`]?\s+(?:is not supported|not supported)/i,
    ];

    for (const pattern of explicitPatterns) {
        const match = text.match(pattern);
        if (match) {
            const name = match[1].toLowerCase();
            if (RETRYABLE_SAMPLING_PARAMETERS.includes(name) && isPresent(name)) {
                return name;
            }
        }
    }

    for (const name of RETRYABLE_SAMPLING_PARAMETERS) {
        if (isPresent(name) && new RegExp(`\\b${name}\\b`, "i").test(text)) {
            return name;
        }
    }

    return null;
}

function isUnsupportedTemperatureError(status, body) {
    return findUnsupportedSamplingParameter(status, body) === "temperature";
}

module.exports = {
    RETRYABLE_SAMPLING_PARAMETERS,
    findUnsupportedSamplingParameter,
    isUnsupportedTemperatureError,
};

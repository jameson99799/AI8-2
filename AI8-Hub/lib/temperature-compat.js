"use strict";

/**
 * Detects upstream rejections caused by a client-supplied `temperature` that
 * the target model does not allow (reasoning models often accept only the
 * provider default, e.g. OpenAI's:
 *   "Unsupported value: 'temperature' does not support 0.69 with this model.
 *    Only the default (1) value is supported."
 * or Anthropic's:
 *   "temperature may only be set to 1 when thinking is enabled").
 *
 * Callers retry once without `temperature` instead of failing the request.
 */
function isUnsupportedTemperatureError(status, body) {
    const numeric = Number(status);
    if (Number.isFinite(numeric) && numeric >= 200 && numeric < 300) {
        return false;
    }

    let text;
    if (typeof body === "string") {
        text = body;
    } else if (body instanceof Error) {
        text = body.message || "";
    } else if (body && typeof body === "object") {
        try {
            text = JSON.stringify(body);
        } catch {
            text = "";
        }
    } else {
        text = "";
    }

    if (!/temperature/i.test(text)) {
        return false;
    }

    return /unsupported value|does not support|only the default|only be set to 1|may only be set to 1|not support(?:ed)?|unsupported parameter|not allowed|only supports/i.test(text);
}

module.exports = { isUnsupportedTemperatureError };

/**
 * @sarfarajey/vertex-client
 *
 * Vertex AI / Gemini client built for edge runtimes. No `@google-cloud/*`
 * SDKs — pure `fetch` + Web Crypto via `@sarfarajey/gcp-edge-auth`.
 *
 * Exports:
 *   - callVertexAI()        Non-streaming generateContent with 429 backoff
 *   - callVertexAIStream()  SSE streamGenerateContent → async generator of
 *                           { type: 'token' | 'tool_call' | 'done', ... }
 *   - createVertexCache()   Server-side context cache (cuts repeated system
 *                           prompts from per-call token cost)
 */

import { getServiceAccountToken } from '@sarfarajey/gcp-edge-auth';

const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_LOCATION = 'us-central1';
const RETRY_DELAYS_MS = [2000, 8000];

// ── Internal helpers ──────────────────────────────────────────────────────────

function endpointBase(location) {
    return `https://${location}-aiplatform.googleapis.com`;
}

function modelResource(projectId, location, model) {
    return `projects/${projectId}/locations/${location}/publishers/google/models/${model}`;
}

async function authHeader(serviceAccount) {
    const token = await getServiceAccountToken(serviceAccount);
    if (!token) throw new Error('[vertex-client] failed to obtain access token');
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function requireConfig({ serviceAccount, projectId }) {
    if (!serviceAccount) throw new Error('[vertex-client] serviceAccount is required');
    if (!projectId) throw new Error('[vertex-client] projectId is required');
}

// ── Non-streaming call ────────────────────────────────────────────────────────

/**
 * @typedef {Object} VertexCallConfig
 * @property {string | object} serviceAccount  GCP service account JSON.
 * @property {string} projectId                GCP project ID.
 * @property {string} [location]               Region. Default: 'us-central1'.
 * @property {string} [model]                  Model id. Default: 'gemini-2.5-flash'.
 * @property {string} [systemPrompt]
 * @property {string} userPrompt
 * @property {number} [maxOutputTokens=1024]
 * @property {number} [temperature=0.4]
 */

/**
 * Single-shot generateContent call. Retries on 429 with [2s, 8s] backoff.
 *
 * @param {VertexCallConfig} config
 * @returns {Promise<string>} Concatenated text from the first candidate.
 */
export async function callVertexAI(config) {
    requireConfig(config);
    const {
        serviceAccount,
        projectId,
        location = DEFAULT_LOCATION,
        model = DEFAULT_MODEL,
        systemPrompt,
        userPrompt,
        maxOutputTokens = 1024,
        temperature = 0.4,
    } = config;

    const headers = await authHeader(serviceAccount);
    const url = `${endpointBase(location)}/v1/${modelResource(projectId, location, model)}:generateContent`;

    const body = {
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        ...(systemPrompt
            ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
            : {}),
        generationConfig: { temperature, maxOutputTokens },
    };

    let res;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
        res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
        if (res.status === 429 && attempt < RETRY_DELAYS_MS.length) {
            await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
            continue;
        }
        break;
    }

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`[vertex-client] HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    const data = await res.json();
    const finishReason = data?.candidates?.[0]?.finishReason ?? 'UNKNOWN';
    if (finishReason === 'MAX_TOKENS') {
        throw new Error('[vertex-client] MAX_TOKENS — response was truncated');
    }

    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((p) => String(p.text ?? '')).join('').trim();
    if (!text) throw new Error('[vertex-client] empty response');
    return text;
}

// ── Streaming call ────────────────────────────────────────────────────────────

/**
 * @typedef {Object} VertexStreamConfig
 * @property {string | object} serviceAccount
 * @property {string} projectId
 * @property {string} [location]
 * @property {string} [model]
 * @property {string} [systemPrompt]
 * @property {Array<object>} contents          Gemini-format contents array.
 * @property {Array<object>} [tools]           Function-calling tool defs.
 * @property {string} [cachedContent]          Resource name from createVertexCache().
 * @property {number} [maxOutputTokens=1024]
 * @property {number} [temperature=0.4]
 * @property {number} [thinkingBudget]         Optional Gemini thinking config.
 */

/**
 * @typedef {{ type: 'token', text: string }
 *        | { type: 'tool_call', name: string, args: object }
 *        | { type: 'done' }} VertexStreamEvent
 */

/**
 * Async generator that yields parsed SSE events from `streamGenerateContent`.
 *
 * If `cachedContent` is provided, it takes precedence over `systemPrompt` —
 * this matches Gemini's API rules.
 *
 * @param {VertexStreamConfig} config
 * @returns {AsyncGenerator<VertexStreamEvent>}
 */
export async function* callVertexAIStream(config) {
    requireConfig(config);
    const {
        serviceAccount,
        projectId,
        location = DEFAULT_LOCATION,
        model = DEFAULT_MODEL,
        systemPrompt,
        contents,
        tools,
        cachedContent,
        maxOutputTokens = 1024,
        temperature = 0.4,
        thinkingBudget,
    } = config;

    const headers = await authHeader(serviceAccount);
    const url = `${endpointBase(location)}/v1/${modelResource(projectId, location, model)}:streamGenerateContent?alt=sse`;

    const generationConfig = { temperature, maxOutputTokens };
    if (thinkingBudget !== undefined) {
        generationConfig.thinkingConfig = { thinkingBudget };
    }

    const body = {
        contents,
        ...(cachedContent
            ? { cachedContent }
            : systemPrompt
                ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
                : {}),
        ...(tools?.length ? { tools } : {}),
        generationConfig,
    };

    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`[vertex-client] stream HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';

        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const payload = line.slice(6).trim();
            if (!payload) continue;

            let parsed;
            try {
                parsed = JSON.parse(payload);
            } catch {
                continue;
            }

            const candidate = parsed.candidates?.[0];
            const finishReason = candidate?.finishReason;
            const parts = candidate?.content?.parts ?? [];

            for (const part of parts) {
                if (part.text) yield { type: 'token', text: part.text };
                if (part.functionCall) {
                    yield {
                        type: 'tool_call',
                        name: part.functionCall.name,
                        args: part.functionCall.args ?? {},
                    };
                }
            }

            if (finishReason === 'MAX_TOKENS') {
                throw new Error('[vertex-client] MAX_TOKENS — response was truncated');
            }
        }
    }

    yield { type: 'done' };
}

// ── Context caching ───────────────────────────────────────────────────────────

/**
 * Create a server-side context cache so a long system prompt is not
 * re-tokenised on every message.
 *
 * Returns the cache resource name (pass it to `callVertexAIStream` as
 * `cachedContent`), or `null` if caching is unavailable — degrade gracefully.
 *
 * @param {Object} config
 * @param {string | object} config.serviceAccount
 * @param {string} config.projectId
 * @param {string} [config.location]
 * @param {string} [config.model]
 * @param {string} config.systemPrompt
 * @param {number} [config.ttlSeconds=600]
 * @returns {Promise<string | null>}
 */
export async function createVertexCache(config) {
    try {
        requireConfig(config);
        const {
            serviceAccount,
            projectId,
            location = DEFAULT_LOCATION,
            model = DEFAULT_MODEL,
            systemPrompt,
            ttlSeconds = 600,
        } = config;

        const headers = await authHeader(serviceAccount);
        const url = `${endpointBase(location)}/v1beta1/projects/${projectId}/locations/${location}/cachedContents`;

        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model: modelResource(projectId, location, model),
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [],
                ttl: `${ttlSeconds}s`,
            }),
        });

        if (!res.ok) return null;
        const data = await res.json();
        return data.name ?? null;
    } catch {
        return null;
    }
}

/**
Mercury API client
Docs: https://docs.mercury.com/reference/getting-started-with-your-api
*/

import { assertSafeUrl } from "./safe-url.js";

const BASE_URL = "https://api.mercury.com/api/v1";

export interface MercuryClientOptions {
  apiKey: string;
  baseUrl?: string;
}

/**
Cap on `MercuryError.message` length. Mercury error messages can
legitimately echo upstream content (an invoice memo, a counterparty
name, a rejected field) that an attacker may have influenced. The
fence + control-char strip in `sanitizeForLlm` already neutralise
the structural risk; the cap is a *budget* control to stop a
pathological 1 MB error from saturating the LLM context window.

The cut is structured: keep the first ~half of the budget and the
last ~half, with a clearly labelled marker in between, so a reader
(human or model) sees both the leading and trailing context. Net
length is bounded by `MERCURY_ERROR_MESSAGE_MAX` plus the marker.
*/
export const MERCURY_ERROR_MESSAGE_MAX = 2048;
const TRUNCATION_MARKER = " ... [truncated] ... ";

function capErrorMessage(message: string, max: number = MERCURY_ERROR_MESSAGE_MAX): string {
  if (message.length <= max) return message;
  // Reserve the marker length out of the budget so the final string is
  // always ≤ max + marker (predictable upper bound for callers).
  const headLength = Math.ceil((max - TRUNCATION_MARKER.length) / 2);
  const tailLength = Math.floor((max - TRUNCATION_MARKER.length) / 2);
  return message.slice(0, headLength) + TRUNCATION_MARKER + message.slice(-tailLength);
}

export class MercuryError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    // Cap upstream-influenced bytes at the source so every consumer of
    // `err.message` (the LLM error channel, logs, debuggers) sees the
    // same bounded value.
    super(capErrorMessage(message));
    this.name = "MercuryError";
  }

  // Override default toString/JSON to keep the body out of accidental
  // string interpolation (it may contain sensitive Mercury responses).
  toString(): string {
    return `MercuryError: ${this.message} (status: ${this.status})`;
  }
  toJSON(): unknown {
    return { name: this.name, message: this.message, status: this.status };
  }
}

export class MercuryClient {
  private apiKey: string;
  /**
  The resolved Mercury API base URL (e.g. `https://api.mercury.com/api/v1`,
  or the sandbox / proxy host when configured). Exposed read-only so tools
  can derive documented sub-resource URLs (e.g. the `getinvoicepdf`
  endpoint) from the *same* base the client authenticates against, rather
  than hard-coding a host.
  */
  readonly baseUrl: string;

  constructor(opts: MercuryClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl ?? BASE_URL;
  }

  /**
  Base URL of Mercury's v2 API, derived from the configured v1 base so a
  sandbox or proxy host is honoured. Only a base ending in `/api/v1` maps
  cleanly; anything else fails closed instead of guessing a path.
  */
  private v2BaseUrl(): string {
    const base = this.baseUrl.replace(/\/+$/, "");
    if (!base.endsWith("/api/v1")) {
      throw new MercuryError(
        `Cannot derive the Mercury v2 API URL from base ${base}: expected it to end with /api/v1.`,
        0,
      );
    }
    return base.slice(0, -"/api/v1".length) + "/api/v2";
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    init: {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      apiVersion?: "v2";
    } = {},
  ): Promise<T> {
    // Encode each path segment so user-supplied IDs cannot smuggle additional
    // path components or query strings into the Mercury URL (defense-in-depth
    // even though every ID-bearing tool input also requires .uuid() at the
    // schema level).
    const encodedPath = path
      .split("/")
      .map((seg, index) => (index === 0 || seg.length === 0 ? seg : encodeURIComponent(seg)))
      .join("/");
    const base = init.apiVersion === "v2" ? this.v2BaseUrl() : this.baseUrl;
    const url = new URL(base + encodedPath);
    if (init.query) {
      for (const [k, v] of Object.entries(init.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";

    // Runtime SSRF defense: re-resolve the URL hostname and reject if any
    // record points at a non-`unicast` range. Combined with the boot-time
    // `validateBaseUrl()` check this closes DNS-rebinding + redirect-into-
    // private-host gaps without migrating off the native fetch API.
    await assertSafeUrl(url);

    const res = await fetch(url, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30_000),
      // Fail closed on any 30x. The default `redirect: "follow"` would
      // let undici chase a Location header transparently — bouncing the
      // bearer token to whatever host the redirect points at, which
      // `assertSafeUrl()` never re-classifies because the redirect is
      // handled below the public fetch surface. Mercury's API does not
      // redirect today; if it ever does, the explicit throw below
      // catches it instead of leaking the token.
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      throw new MercuryError(
        `Mercury API ${method} ${path} returned an unexpected redirect (HTTP ${res.status}); refusing to follow to avoid SSRF / token leak.`,
        res.status,
      );
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // non-JSON response, leave as text
      json = text;
    }

    if (!res.ok) {
      throw new MercuryError(
        `Mercury API ${method} ${path} failed: ${res.status} ${res.statusText}`,
        res.status,
        json,
      );
    }

    // Some endpoints (DELETE, idempotent updates) return empty 204 — coerce to a
    // marker object so handlers always have something to JSON.stringify.
    return json === undefined ? ({ ok: true } as T) : (json as T);
  }

  // Convenience helpers
  get<T = unknown>(
    path: string,
    // eslint-disable-next-line unicorn/prefer-options-parameter -- public call signature (path, query, opts) is used across tools and tests; changing it is out of scope for a dependency bump
    query?: Record<string, string | number | undefined>,
    opts: { apiVersion?: "v2" } = {},
  ) {
    return this.request<T>("GET", path, { query, apiVersion: opts.apiVersion });
  }

  post<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("POST", path, { body });
  }
  patch<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("PATCH", path, { body });
  }
  delete<T = unknown>(path: string) {
    return this.request<T>("DELETE", path);
  }
}

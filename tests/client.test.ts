import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { PiholeClient, PiholeErrorCode } from "../src/index.ts";

type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };
type Handler = (call: Call) => Response | Promise<Response>;

const BASE = "http://pi.test";
const realFetch = globalThis.fetch;
let calls: Call[] = [];

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function login(sid: string, validity = 1800): Response {
  return json(200, {
    session: { valid: true, totp: false, sid, csrf: `csrf-${sid}`, validity },
  });
}

function installFetch(handler: Handler) {
  globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
}

const fast = { baseUrl: BASE, maxRetries: 2, timeout: 200 };

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("endpoint authentication", () => {
  test("logs in automatically before the first endpoint call", async () => {
    installFetch((c) =>
      c.path === "/api/auth" ? login("s1") : json(200, { queries: { blocked: 7 } }),
    );
    const client = new PiholeClient({ ...fast, password: "pw" });

    const result = await client.stats.getSummary();

    expect(result.ok).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/auth",
      "GET /api/stats/summary",
    ]);
    expect(calls[0]!.body).toEqual({ password: "pw" });
    expect(calls[1]!.headers["X-FTL-SID"]).toBe("s1");
    expect(calls[1]!.headers["X-FTL-CSRF"]).toBe("csrf-s1");
  });

  test("reuses the session for later calls", async () => {
    installFetch((c) => (c.path === "/api/auth" ? login("s1") : json(200, {})));
    const client = new PiholeClient({ ...fast, password: "pw" });

    await client.stats.getSummary();
    await client.dns.getStatus();

    expect(calls.filter((c) => c.path === "/api/auth")).toHaveLength(1);
  });

  test("parallel calls share one login", async () => {
    installFetch((c) => (c.path === "/api/auth" ? login("s1") : json(200, {})));
    const client = new PiholeClient({ ...fast, password: "pw" });

    await Promise.all([
      client.stats.getSummary(),
      client.dns.getStatus(),
      client.info.getVersion(),
    ]);

    expect(calls.filter((c) => c.path === "/api/auth")).toHaveLength(1);
  });

  test("logs in again once after a 401 and retries the call", async () => {
    let logins = 0;
    installFetch((c) => {
      if (c.path === "/api/auth") return login(`s${++logins}`);
      return c.headers["X-FTL-SID"] === "s1"
        ? json(401, { error: { key: "unauthorized", message: "Unauthorized" } })
        : json(200, { ok: 1 });
    });
    const client = new PiholeClient({ ...fast, password: "pw" });

    const result = await client.stats.getSummary();

    expect(result.ok).toBe(true);
    expect(logins).toBe(2);
    expect(calls.at(-1)!.headers["X-FTL-SID"]).toBe("s2");
  });

  test("returns Unauthorized when the password is wrong", async () => {
    installFetch((c) =>
      c.path === "/api/auth"
        ? json(401, { error: { key: "unauthorized", message: "Unauthorized" } })
        : json(200, {}),
    );
    const client = new PiholeClient({ ...fast, password: "wrong" });

    const result = await client.stats.getSummary();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(PiholeErrorCode.Unauthorized);
    expect(calls.map((c) => c.path)).toEqual(["/api/auth"]);
  });

  test("without a password, calls go out without session headers", async () => {
    installFetch(() => json(200, {}));
    const client = new PiholeClient({ ...fast });

    const result = await client.stats.getSummary();

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["X-FTL-SID"]).toBeUndefined();
  });

  test("a valid session survives a failed early refresh (TOTP)", async () => {
    let logins = 0;
    installFetch((c) => {
      if (c.path === "/api/auth") {
        logins++;
        return logins === 1
          ? login("s1", 30) // inside the 60 s refresh threshold, not expired
          : json(401, { error: { key: "totp_required", message: "TOTP required" } });
      }
      return json(200, {});
    });
    const client = new PiholeClient({ ...fast, password: "pw" });

    await client.connect("123456");
    const result = await client.stats.getSummary();

    expect(result.ok).toBe(true);
    expect(calls.at(-1)!.headers["X-FTL-SID"]).toBe("s1");
  });

  test("auth.logout clears the local session", async () => {
    installFetch((c) =>
      c.path === "/api/auth" && c.method === "DELETE"
        ? new Response(null, { status: 204 })
        : c.path === "/api/auth"
          ? login("s1")
          : json(200, {}),
    );
    const client = new PiholeClient({ ...fast, password: "pw" });
    await client.connect();
    expect(client.isConnected()).toBe(true);

    await client.auth.logout();

    expect(client.isConnected()).toBe(false);
  });
});

describe("retries", () => {
  test("GET is retried on server errors", async () => {
    let n = 0;
    installFetch(() => (++n < 3 ? json(503, {}) : json(200, {})));
    const client = new PiholeClient({ ...fast });
    // Avoid real backoff delays
    (client as unknown as { http: { configure(c: object): void } }).http.configure({
      retryDelayBase: 1,
      retryDelayMax: 1,
    });

    const result = await client.dns.getStatus();

    expect(result.ok).toBe(true);
    expect(n).toBe(3);
  });

  test("POST is not retried", async () => {
    installFetch(() => json(503, {}));
    const client = new PiholeClient({ ...fast });

    const result = await client.dns.disable(60);

    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("timeouts and bodies", () => {
  test("the timeout also covers a slow response body", async () => {
    // The stream sends part of the body, then waits until the request is aborted
    globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
      calls.push({ method: "GET", path: new URL(String(input)).pathname, headers: {}, body: undefined });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError")),
          );
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const client = new PiholeClient({ ...fast, maxRetries: 0, timeout: 50 });

    const result = await client.dns.getStatus();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(PiholeErrorCode.Timeout);
  });

  test("falsy JSON bodies are sent", async () => {
    installFetch(() => json(200, {}));
    const client = new PiholeClient({ ...fast });

    await client.request("POST", "/api/test", false);

    expect(calls[0]!.body).toBe(false);
  });
});

describe("teleporter", () => {
  test("export logs in and returns the file", async () => {
    installFetch((c) =>
      c.path === "/api/auth"
        ? login("s1")
        : new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "Content-Disposition": 'attachment; filename="backup.zip"' },
          }),
    );
    const client = new PiholeClient({ ...fast, password: "pw" });

    const result = await client.teleporter.export();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.filename).toBe("backup.zip");
      expect(result.data.data.byteLength).toBe(3);
    }
    expect(calls[1]!.headers["X-FTL-SID"]).toBe("s1");
  });

  test("import maps API errors like other endpoints", async () => {
    installFetch((c) =>
      c.path === "/api/auth"
        ? login("s1")
        : json(400, { error: { key: "bad_request", message: "Invalid file" } }),
    );
    const client = new PiholeClient({ ...fast, password: "pw" });

    const result = await client.teleporter.import(new ArrayBuffer(4));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(PiholeErrorCode.BadRequest);
      expect(result.error.message).toBe("Invalid file");
    }
  });
});

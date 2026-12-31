import { describe, it, expect, vi, afterEach } from "vitest";
import app from "../src/index";
import { makeKv } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routeChat regression guards", () => {
  it("does not lock out accounts or cascade on ordinary client 400 errors", async () => {
    const kv = makeKv();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Invalid value for parameter 'temperature'" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1,g2",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(kv.store.get("state:groq#0")).toBeUndefined();
    expect(kv.store.get("state:groq#1")).toBeUndefined();
  });

  it("locks out, cascades, and returns 401 on JSON 400 Unauthorized errors", async () => {
    const kv = makeKv();
    const fetchMock = vi.fn().mockImplementation(
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: "Unauthorized" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1,g2",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("invalid_api_key");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((JSON.parse(kv.store.get("state:groq#0")!) as { H: number }).H).toBe(0);
    expect((JSON.parse(kv.store.get("state:groq#1")!) as { H: number }).H).toBe(0);
  });

  it("does not quarantine a healthy account on 200 OK with x-ratelimit-reset-requests", async () => {
    const kv = makeKv();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: "llama-3.1-8b-instant",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-reset-requests": "60",
          },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(200);
    expect(kv.store.get("state:groq#0")).toBeUndefined();
  });

  it("breaks weight ties by route priority before provider name", async () => {
    const kv = makeKv();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-prio",
          object: "chat.completion",
          created: 1,
          model: "llama-3.3-70b-versatile",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        CEREBRAS_API_KEY: "c1",
        GROQ_API_KEY: "g1",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("api.groq.com");
  });

  it("records prompt usage and resets circuit on streaming 200 responses", async () => {
    const kv = makeKv();
    kv.store.set(
      "state:groq#0",
      JSON.stringify({ H: 1, S: 0, failures: 4, quarantinedUntil: 0, cooldownUntil: Date.now() - 1000, lastFailureAt: Date.now() - 40_000 }),
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("data: {\"choices\":[]}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          stream: true,
          messages: [{ role: "user", content: "hello stream" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const quota = JSON.parse(kv.store.get("quota:groq#0")!) as { rpmUsed: number; tpmUsed: number; rpdUsed: number };
    expect(quota.rpmUsed).toBe(1);
    expect(quota.rpdUsed).toBe(1);
    expect(quota.tpmUsed).toBeGreaterThan(0);
    const state = JSON.parse(kv.store.get("state:groq#0")!) as { failures: number; S: number; cooldownUntil: number };
    expect(state.failures).toBe(0);
    expect(state.S).toBe(1);
    expect(state.cooldownUntil).toBe(0);
  });

  it("records a failure and fails over when an upstream 200 body is invalid JSON", async () => {
    const kv = makeKv();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "chatcmpl-fallback",
            object: "chat.completion",
            created: 1,
            model: "llama-3.1-8b-instant",
            choices: [{ index: 0, message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1,g2",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const failedState = JSON.parse(kv.store.get("state:groq#0")!) as { failures: number };
    expect(failedState.failures).toBe(1);
  });

  it("records a failure and fails over when an upstream 200 body is null or an error object", async () => {
    const kv = makeKv();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "soft failure" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "chatcmpl-ok",
            object: "chat.completion",
            created: 1,
            model: "llama-3.1-8b-instant",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      {
        ROUTER_ADMIN_TOKEN: "secret",
        GROQ_API_KEY: "g1,g2,g3",
        PAGLA_TELEMETRY_KV: kv as unknown as KVNamespace,
      },
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((JSON.parse(kv.store.get("state:groq#0")!) as { failures: number }).failures).toBe(1);
    expect((JSON.parse(kv.store.get("state:groq#1")!) as { failures: number }).failures).toBe(1);
  });
});

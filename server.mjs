#!/usr/bin/env node
/**
 * Agnes relay for the HRX AI Worker.
 *
 * Cloudflare Workers share egress IPs, and Agnes/Claude blocks some of them
 * with `error 1015`. This small relay runs on any non-Cloudflare host (for
 * example the existing Hetzner box) and forwards chat completions from the
 * Worker to Agnes. The upstream then sees the relay's IP, not Cloudflare's.
 *
 * Usage:
 *   AGNES_RELAY_TOKEN=... AGNES_UPSTREAM=https://apihub.agnes-ai.cn/v1 \
 *     node relay/server.mjs
 *
 * Environment:
 *   AGNES_RELAY_TOKEN  Required. Shared secret; the Worker sends it as
 *                      `X-Relay-Token`. The relay refuses to start without it.
 *   AGNES_UPSTREAM     Agnes API base. Default: https://apihub.agnes-ai.cn/v1
 *   AGNES_API_KEY      Optional. If set, the relay uses this key upstream
 *                      instead of the Authorization header from the Worker.
 *   PORT               Listen port. Default: 8787
 *   HOST               Bind address. Default: 127.0.0.1 (put TLS proxy in front)
 */

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

const RELAY_TOKEN = String(process.env.AGNES_RELAY_TOKEN || "").trim();
const UPSTREAM = String(process.env.AGNES_UPSTREAM || "https://apihub.agnes-ai.cn/v1")
  .trim()
  .replace(/\/+$/, "");
const UPSTREAM_KEY = String(process.env.AGNES_API_KEY || "").trim();
const PORT = Number(process.env.PORT || 8787);
const HOST = String(process.env.HOST || "127.0.0.1");
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 300_000;

if (!RELAY_TOKEN) {
  console.error("AGNES_RELAY_TOKEN is required; refusing to start without auth.");
  process.exit(1);
}

if (!/^https?:\/\//i.test(UPSTREAM)) {
  console.error(`AGNES_UPSTREAM must be an http(s) URL, got: ${UPSTREAM}`);
  process.exit(1);
}

const upstreamChatUrl = new URL(`${UPSTREAM}/chat/completions`);

function tokenMatches(value) {
  const provided = Buffer.from(String(value || ""), "utf8");
  const expected = Buffer.from(RELAY_TOKEN, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function forward(req, res, body) {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on("close", onClose);

  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (UPSTREAM_KEY) {
    headers.Authorization = `Bearer ${UPSTREAM_KEY}`;
  } else if (req.headers.authorization) {
    headers.Authorization = req.headers.authorization;
  }

  let upstream;
  try {
    upstream = await fetch(upstreamChatUrl, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, timedOut ? 504 : controller.signal.aborted ? 499 : 502, {
        error: {
          message: timedOut
            ? "Relay timed out waiting for Agnes."
            : controller.signal.aborted
              ? "Client disconnected."
              : `Relay could not reach Agnes: ${error?.message || error}`,
          type: "relay_upstream_error",
        },
      });
    }
    clearTimeout(timeout);
    res.off("close", onClose);
    return;
  }

  const responseHeaders = {
    "Content-Type": upstream.headers.get("content-type") || "text/event-stream",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  };
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) responseHeaders["Retry-After"] = retryAfter;

  res.writeHead(upstream.status, responseHeaders);

  if (!upstream.body) {
    clearTimeout(timeout);
    res.off("close", onClose);
    res.end();
    return;
  }

  try {
    for await (const chunk of upstream.body) {
      if (!res.write(Buffer.from(chunk))) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    }
  } catch (error) {
    if (timedOut || !controller.signal.aborted) {
      console.error("Relay stream error:", error?.message || error);
      // Headers are already sent, so append an SSE error frame so the Worker
      // surfaces a useful message instead of a silent truncation.
      const message = timedOut
        ? "Relay timed out waiting for Agnes."
        : `Relay stream error: ${error?.message || error}`;
      try {
        res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
      } catch {
        /* client already gone */
      }
    }
  } finally {
    clearTimeout(timeout);
    res.off("close", onClose);
    if (!res.writableEnded) res.end();
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://relay.local");

  if (req.method === "GET" && url.pathname === "/healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (url.pathname !== "/v1/chat/completions") {
    sendJson(res, 404, { error: { message: "Not found." } });
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: { message: "Method not allowed." } });
    return;
  }

  if (!tokenMatches(req.headers["x-relay-token"])) {
    sendJson(res, 401, { error: { message: "Invalid relay token." } });
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, error?.status || 400, {
        error: { message: error?.message || "Could not read request body." },
      });
    }
    return;
  }

  const contentType = String(req.headers["content-type"] || "");
  if (!contentType.includes("application/json")) {
    sendJson(res, 415, { error: { message: "Content-Type must be application/json." } });
    return;
  }

  try {
    JSON.parse(body.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: { message: "Request body is not valid JSON." } });
    return;
  }

  await forward(req, res, body);
});

server.setTimeout(UPSTREAM_TIMEOUT_MS + 15_000);
server.requestTimeout = 0;
server.headersTimeout = 30_000;

server.listen(PORT, HOST, () => {
  console.log(`Agnes relay listening on http://${HOST}:${PORT}`);
  console.log(`Forwarding to ${upstreamChatUrl}`);
  console.log(`Upstream key: ${UPSTREAM_KEY ? "AGNES_API_KEY (relay)" : "Authorization from Worker"}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log(`\n${signal} received, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}

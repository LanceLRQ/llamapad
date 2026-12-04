#!/usr/bin/env node
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";

let endpoint, token;
try {
  const { values } = parseArgs({ options: { url: { type: "string" }, token: { type: "string" } } });
  endpoint = new URL(values.url ?? process.env.LLAMAPAD_URL);
  token = values.token ?? process.env.LLAMAPAD_TOKEN;
  if (!token || !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error();
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/api/mcp`;
} catch {
  console.error("Set LLAMAPAD_URL and LLAMAPAD_TOKEN, or pass --url and --token.");
  process.exit(1);
}

function isMessage(value) {
  if (value?.jsonrpc !== "2.0") return false;
  const { id, method, error } = value;
  if (id != null && typeof id !== "string" && !Number.isFinite(id)) return false;
  if (typeof method === "string") return true;
  return method === undefined && id !== undefined && (Object.hasOwn(value, "result")
    ? error === undefined
    : Number.isInteger(error?.code) && typeof error.message === "string");
}

function fail(id, code, message) {
  console.error(`llamapad-mcp-bridge: ${message}`);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

let protocolVersion;
async function forward(request) {
  const id = request.method === undefined ? undefined : request.id;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(protocolVersion && { "MCP-Protocol-Version": protocolVersion }),
    },
    body: JSON.stringify(request),
    redirect: "error",
  }).catch(() => null);

  if (!response) return fail(id, -32000, "MCP endpoint is unreachable");
  if (!response.ok || response.status === 202 || id === undefined) {
    await response.body?.cancel().catch(() => {});
    if (!response.ok) fail(id, -32000, `MCP HTTP ${response.status}`);
    return;
  }

  function emit(message, allowServerRequests = false) {
    if (!isMessage(message)) throw new Error();
    const isResponse = message.method === undefined;
    if (isResponse ? message.id !== id : !allowServerRequests) throw new Error();
    if (isResponse && request.method === "initialize" && typeof message.result?.protocolVersion === "string") {
      protocolVersion = message.result.protocolVersion;
    }
    console.log(JSON.stringify(message));
    return isResponse;
  }

  try {
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (mediaType === "application/json") {
      emit(await response.json());
      return;
    }
    if (mediaType === "text/event-stream" && response.body) {
      const input = Readable.fromWeb(response.body.pipeThrough(new TextDecoderStream()));
      try {
        let data = [];
        for await (const line of createInterface({ input, crlfDelay: Infinity })) {
          if (line === "data" || line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          if (line !== "" || data.length === 0) continue;
          const payload = data.join("\n");
          data = [];
          if (payload && emit(JSON.parse(payload), true)) return;
        }
      } finally {
        input.destroy();
      }
    }
  } catch {
    // Remote frames can contain credentials. Report the error without quoting their body.
  }
  await response.body?.cancel().catch(() => {});
  fail(id, -32000, "Invalid or incomplete MCP response");
}

const pending = new Set();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    fail(null, -32700, "Parse error");
    continue;
  }
  if (!isMessage(request)) {
    fail(null, -32600, "Invalid Request");
    continue;
  }
  const operation = forward(request);
  if (request.method === "initialize") {
    await operation;
  } else {
    pending.add(operation);
    void operation.finally(() => pending.delete(operation));
  }
}
await Promise.all(pending);

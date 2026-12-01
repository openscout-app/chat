// Scout Chat's thin loopback server: serves the 24-line HTML page, mounts the
// reusable @openscout/messages-workspace bundle, and proxies local Scout routes.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceAsset } from "../vendor/scout-ui/assets.js";
import { localMessages, messagesRoute } from "./messages.mjs";
import { hello } from "./local.mjs";
import * as rt from "./runtime.mjs";
import { integrations as defaultIntegrations } from "./integrations.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const MESSAGES_UI = path.join(ROOT, "vendor", "messages-ui");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

/** Hosts this server answers to on its port. */
export function sameHost(host, port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`].includes(String(host || "").toLowerCase());
}

/** A write is allowed only from this server's own page. */
export function allowedWrite(headers, port) {
  return sameHost(headers.host, port) && headers.origin === `http://${String(headers.host || "").toLowerCase()}`;
}

const jsonWrite = (headers, port) => allowedWrite(headers, port) && /^application\/json(?:\s*;|$)/i.test(headers["content-type"] || "");

export function normalizeFeatures(input = {}) {
  const vercelBoard = input.vercelBoard ?? true;
  const slack = input.slack ?? false;
  const connections = input.connections ?? (vercelBoard || slack);
  return { vercelBoard, slack, connections };
}

export function createServer({ port, key, keyProblem, integrations = defaultIntegrations, features = {} } = {}) {
  const resolvedFeatures = normalizeFeatures(features);
  const streams = new Set();
  const wsSockets = new Set();
  const operatorKey = () => (key === undefined && keyProblem === undefined ? rt.readKey() : { key, problem: keyProblem });
  const messages = localMessages({ operatorKey, features: resolvedFeatures });
  let stopFollowing;
  const onMessage = (conversationId) => {
    const line = `event: message\ndata: ${JSON.stringify({ conversationId })}\n\n`;
    for (const res of streams) res.write(line);
  };

  const json = (res, code, body) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let n = 0;
    const parts = [];
    req.on("data", (c) => {
      n += c.length;
      if (n > 64e3) { reject(new Error("too large")); req.destroy(); }
      else parts.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8") || "{}")); }
      catch { reject(new Error("not JSON")); }
    });
    req.on("error", reject);
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const localPort = port || server.address()?.port;
    if (!sameHost(req.headers.host, localPort)) { res.writeHead(421); return res.end(); }
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    const p = url.pathname;
    try {
      if (p === "/api/hello" && req.method === "GET") return json(res, 200, hello());
      if (p === "/api/config" && req.method === "GET") return json(res, 200, resolvedFeatures);
      if (p === "/api/voice/transcription/capabilities" && req.method === "GET") {
        return json(res, 200, { available: false, processing: "on-device", provider: null });
      }
      if (p === "/api/status") return json(res, 200, await rt.readiness(operatorKey()));
      if (p === "/api/integrations" && req.method === "GET") return json(res, 200, await integrations.status());
      const connect = p.match(/^\/api\/integrations\/(board|slack)$/);
      if (connect && req.method === "POST") {
        if (!jsonWrite(req.headers, localPort)) return json(res, 403, { error: "posts come from this page only" });
        let body;
        try { body = await readBody(req); }
        catch { return json(res, 400, { error: "Send the connection details as JSON." }); }
        try { return json(res, 200, await integrations.connect(connect[1], body)); }
        catch (e) {
          const known = [400, 409, 502].includes(e.status);
          return json(res, known ? e.status : 502, { error: known ? e.message : "Scout couldn't finish the request." });
        }
      }
      if (p === "/api/rooms") {
        const rooms = await rt.rooms();
        return json(res, 200, rooms.length ? { rooms } : { rooms, targets: await rt.askTargets().catch(() => null) });
      }
      const m = p.match(/^\/api\/rooms\/([^/]+)\/messages$/);
      let roomId;
      if (m) {
        try { roomId = decodeURIComponent(m[1]); }
        catch { return json(res, 400, { error: "Invalid room address." }); }
      }
      if (m && req.method === "GET") {
        const room = (await rt.rooms()).find((r) => r.id === roomId);
        return json(res, 200, {
          knownRoom: !!room,
          messages: await rt.messages(roomId, {
            agentName: room?.kind === "direct" ? room.agentName : null,
            messageId: url.searchParams.get("message"),
          }),
        });
      }
      if (m && req.method === "POST") {
        if (!jsonWrite(req.headers, localPort)) return json(res, 403, { error: "posts come from this page only" });
        const { key: opKey, problem } = operatorKey();
        if (!opKey) return json(res, 409, { error: problem || "posting isn't set up" });
        let data;
        try { data = await readBody(req); } catch {}
        if (!data || typeof data !== "object" || Array.isArray(data)) return json(res, 400, { error: "Send the message as JSON." });
        const text = typeof data.body === "string" ? data.body.trim() : "";
        if (!text) return json(res, 400, { error: "write something first" });
        const room = (await rt.rooms()).find((r) => r.id === roomId);
        if (!room) return json(res, 404, { error: "that room isn't on this host" });
        return json(res, 200, await rt.post({ conversationId: room.id, target: room.askTarget, body: text, requestId: data.requestId }, opKey));
      }
      if (p === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": open\n\n");
        streams.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25e3);
        req.on("close", () => { clearInterval(ping); streams.delete(res); });
        return;
      }
      if (messagesRoute(req.method, p, resolvedFeatures)) {
        if (req.method === "POST" && !allowedWrite(req.headers, localPort)) return json(res, 403, { error: "posts come from this page only" });
        return await messages({ req, res, url, port: localPort, json, readBody });
      }
      if (p.startsWith("/api/")) return json(res, 404, { error: "no such route" });
      if (req.method === "GET" && (p === "/messages-ui/messages.js" || p === "/messages-ui/messages.css")) {
        const file = path.join(MESSAGES_UI, p.endsWith(".js") ? "messages.js" : "messages.css");
        res.writeHead(200, { "content-type": TYPES[path.extname(file)], "cache-control": "no-cache" });
        return fs.createReadStream(file).pipe(res);
      }
      const asset = workspaceAsset(p);
      if (asset && req.method === "GET") {
        res.writeHead(200, { "content-type": asset.type, "cache-control": "no-cache" });
        fs.createReadStream(asset.url).pipe(res);
        return;
      }
      const file = path.join(
        PUBLIC,
        ["/", "/chats", "/chats/", "/rooms", "/rooms/"].includes(p) ? "index.html" : path.normalize(p).replace(/^([/\\])+/, ""),
      );
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404);
        return res.end("Not found");
      }
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      const down = /fetch failed|ECONNREFUSED|timeout/i.test(String(e?.cause?.code || e?.message || e));
      json(res, down ? 503 : 502, { error: down ? "Scout's runtime isn't answering on this host" : String(e?.message || e) });
    }
  });
  server.on("upgrade", (req, socket, head) => {
    const localPort = port || server.address()?.port;
    if (!sameHost(req.headers.host, localPort) || !allowedWrite(req.headers, localPort)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname !== "/ws/events" && url.pathname !== "/ws/tail") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    let upstreamUrl;
    try { upstreamUrl = new URL(rt.runtimeUrl()); }
    catch {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstreamPort = Number(upstreamUrl.port) || (upstreamUrl.protocol === "https:" ? 443 : 80);
    const upstream = net.connect({ host: upstreamUrl.hostname, port: upstreamPort });
    let connected = false;
    wsSockets.add(socket);
    wsSockets.add(upstream);
    const cleanup = () => {
      wsSockets.delete(socket);
      wsSockets.delete(upstream);
      if (!socket.destroyed) socket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    upstream.once("connect", () => {
      connected = true;
      const lines = [`GET /trpc${url.search} HTTP/1.1`, `Host: ${upstreamUrl.host}`];
      for (const name of [
        "upgrade",
        "connection",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
      ]) {
        const value = req.headers[name];
        if (typeof value === "string" && value) lines.push(`${name}: ${value}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!connected && !socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      cleanup();
    });
    socket.on("error", cleanup);
    socket.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  server.on("listening", () => {
    stopFollowing = rt.follow({
      onMessage,
      onConnection: () => {},
      onTargets: () => {},
    });
  });
  server.on("close", () => {
    stopFollowing?.();
    for (const s of streams) s.end();
    for (const s of wsSockets) s.destroy();
  });
  return server;
}

export function serve(port, options = {}) {
  const server = createServer({ port, ...options });
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(port, "127.0.0.1", () => resolve(server));
  });
}

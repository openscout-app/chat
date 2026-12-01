// Adapt the loopback HTTP listener to the shared Messages handler. Feature flags
// mirror the client mount options so disabled integrations stay unmounted.
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as rt from "./runtime.mjs";

const channelRead = /^\/api\/channels\/[^/]+\/(?:feed|events|members|invites|search|questions(?:\/history)?|read-state|messages\/[^/]+\/context|asks\/[^/]+\/(?:output|execution|approvals))$/;
const channelWrite = /^\/api\/channels\/[^/]+\/(?:messages|asks|asks\/[^/]+\/(?:cancel|execution|approvals\/decide)|attention|corrections|presence|pins|read-state|reactions(?:\/remove)?|questions\/[^/]+\/respond|members\/revoke|invites(?:\/[^/]+\/revoke)?)$/;

export function messagesRoute(method, path, features = {}) {
  const enableVercelBoard = features.vercelBoard ?? true;
  const enableSlack = features.slack ?? false;
  const enableConnections = features.connections ?? (enableVercelBoard || enableSlack);
  if (enableConnections && (path === "/api/room-connections" || path.startsWith("/api/room-connections/"))) {
    return method === "GET" || method === "POST";
  }
  if (enableSlack && (path === "/api/slack/client" || path.startsWith("/api/slack/client/"))) {
    return method === "GET" || method === "POST";
  }
  if (enableSlack && method === "GET" && path === "/slack/oauth/callback") return true;
  if (enableVercelBoard) {
    if (method === "GET" && /^\/api\/vercel-board\/(?:rooms|room|boards|channel|session-reply)$/.test(path)) return true;
    if (method === "POST" && path === "/api/vercel-board/post") return true;
  }
  if (method === "POST") return channelWrite.test(path) || path === "/api/chat/channels" || path === "/api/chat/spaces";
  return method === "GET" && (channelRead.test(path) || path === "/api/chat/bootstrap" || path === "/api/chat/spaces" || path === "/api/member/me");
}

export function localMessages({ operatorKey, features = {} }) {
  let handler;
  const readDirects = async () => (await rt.rooms()).filter((room) => room.kind === "direct");
  let directList;
  let directListUntil = 0;
  function listDirects() {
    if (!directList || Date.now() >= directListUntil) {
      directListUntil = Date.now() + 2000;
      directList = readDirects();
    }
    return directList;
  }
  let verifiedUntil = 0;
  return async ({ req, res, url, port, json, readBody }) => {
    const slack = url.pathname.startsWith("/api/slack/") || url.pathname === "/slack/oauth/callback";
    if (!slack && !(await rt.sameLocalRuntime())) {
      return json(res, 409, { error: "Choose the local Scout instance with OPENSCOUT_HOME so its runtime and message history match." });
    }
    let body;
    if (req.method === "POST") {
      if (!slack && Date.now() >= verifiedUntil) {
        const status = await rt.readiness(operatorKey());
        if (!status.canPost) return json(res, 409, { error: status.why });
        verifiedUntil = Date.now() + 5000;
      }
      if (slack && url.pathname.endsWith("/uploads") && /^multipart\/form-data;/i.test(req.headers["content-type"] || "")) {
        body = Readable.toWeb(req);
      } else {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "") && !url.pathname.endsWith("/oauth/disconnect")) {
          return json(res, 415, { error: "Send JSON from this page." });
        }
        let input;
        try { input = await readBody(req); } catch { return json(res, 400, { error: "Invalid message body." }); }
        if (!slack && input?.attachments?.length) return json(res, 400, { error: "Native attachments are unavailable in this installation." });
        body = JSON.stringify(input);
      }
    }
    handler ??= import("../vendor/messages-ui/portable-messages.mjs").then(({ createMessagesHandler }) => createMessagesHandler(
      port,
      {
        list: listDirects,
        async send(roomId, input) {
          const room = (await rt.rooms()).find((item) => item.id === roomId && item.kind === "direct");
          if (!room) throw new Error("This direct room is no longer available.");
          const { key, problem } = operatorKey();
          if (!key) throw new Error(problem || "Posting is unavailable.");
          return rt.post({ conversationId: room.id, target: room.askTarget, ...input }, key);
        },
      },
      features,
    ));
    const headers = new Headers();
    for (const name of ["content-type", "accept", "cookie", "origin"]) if (req.headers[name]) headers.set(name, req.headers[name]);
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    req.on("close", onClose);
    try {
      const request = new Request(url, {
        method: req.method,
        headers,
        body,
        signal: abort.signal,
        ...(body ? { duplex: "half" } : {}),
      });
      const response = await (await handler)(request);
      if (abort.signal.aborted) return;
      const outgoing = Object.fromEntries(response.headers);
      res.writeHead(response.status, { ...outgoing, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      if (!response.body) return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch (error) {
      if (abort.signal.aborted || error?.code === "ERR_STREAM_PREMATURE_CLOSE" || error?.name === "AbortError") return;
      throw error;
    } finally {
      req.off("close", onClose);
    }
  };
}

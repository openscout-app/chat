import assert from "node:assert/strict";
import test from "node:test";
import { createServer as createHttpServer, request } from "node:http";
import net from "node:net";
import { allowedWrite, createServer, sameHost } from "./serve.mjs";
import { messagesRoute } from "./messages.mjs";

import { createIntegrations } from "./integrations.mjs";
test("answers only to its own host and port", () => {
  assert.ok(sameHost("127.0.0.1:4802", 4802));
  assert.ok(sameHost("localhost:4802", 4802));
  assert.ok(!sameHost("localhost:4803", 4802));
  assert.ok(!sameHost("evil.example:4802", 4802)); // a DNS name pointed at 127.0.0.1
  assert.ok(!sameHost(undefined, 4802));
});

test("takes a post only from its own page", () => {
  const ok = { host: "localhost:4802", origin: "http://localhost:4802" };
  assert.ok(allowedWrite(ok, 4802));
  assert.ok(allowedWrite({ host: "127.0.0.1:4802", origin: "http://127.0.0.1:4802" }, 4802));
  assert.ok(!allowedWrite({ host: "localhost:4802" }, 4802), "no Origin");
  assert.ok(!allowedWrite({ host: "localhost:4802", origin: "https://evil.example" }, 4802), "another site");
  assert.ok(!allowedWrite({ host: "localhost:4802", origin: "null" }, 4802), "a sandboxed frame");
  assert.ok(!allowedWrite({ host: "localhost:4802", origin: "http://localhost:4803" }, 4802), "another local port");
});

test("integration routes enforce the write guard and delegate only valid inputs", async (t) => {
  const calls = [];
  let oldBoard = true;
  const integrations = createIntegrations({
    up: async () => true,
    find: () => "fake-scout",
    hasCompanion: () => false,
    run: async (_bin, argv) => {
      calls.push(argv);
      if (argv[1] === "status") return oldBoard ? { ok: false, stderr: "Integration setup operation not found." } : { ok: true };
      if (argv[1] === "--help") return { ok: true, stdout: "scout integration setup slack" };
      if (argv[1] === "setup") return { ok: true, stdout: JSON.stringify({ operation: { id: "slack-setup", revision: 1 }, extra: "private-output" }) };
      return { ok: true, stdout: "private-output" };
    },
  });
  const server = createServer({ port: 0, integrations });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const endpoint = `${origin}/api/integrations`;
  const post = (kind, data, headers = { origin, "content-type": "application/json" }) => fetch(`${endpoint}/${kind}`, {
    method: "POST", headers, body: typeof data === "string" ? data : JSON.stringify(data),
  });
  for (const [kind, data] of [["board", { team: "team_demo", credential: "secret_cli:board-demo" }], ["slack", { project: "/project" }]]) {
    for (const headers of [
      { "content-type": "application/json" },
      { origin: "https://example.com", "content-type": "application/json" },
      { origin: `http://localhost:${port}`, "content-type": "application/json" },
      { origin, "content-type": "text/plain" },
      { origin, "content-type": "application/json-other" },
    ]) assert.equal((await post(kind, data, headers)).status, 403);
    const wrongHost = await new Promise((resolve, reject) => {
      const req = request(`${endpoint}/${kind}`, {
        method: "POST", headers: { host: "invalid.example", origin, "content-type": "application/json" },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject).end(JSON.stringify(data));
    });
    assert.equal(wrongHost, 421);
    assert.equal((await post(kind, "{bad JSON")).status, 400);
    assert.equal((await post(kind, null)).status, 400);
  }
  const fakeToken = "vcp_fake_test_token_do_not_use";
  for (const credential of [fakeToken, `secret_cli:${fakeToken}`, "secret_cli:abcdefghijklmnopqrstuvwxyz", "env:VERCEL_TOKEN"]) {
    const response = await post("board", { team: "team_demo", credential });
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /vcp_fake|abcdefghijklmnopqrstuvwxyz|VERCEL_TOKEN/);
  }
  const boardUrl = "https://api.vercel.com/v1/messageboard/boards/scout?teamId=team_demo";
  const credential = "secret_cli:board-demo";
  assert.equal((await post("board", { url: `${boardUrl}&token=${fakeToken}`, credential })).status, 400);
  assert.equal(calls.length, 0, "rejected requests do not run Scout");

  const support = await (await fetch(endpoint)).json();
  assert.equal(support.board.available, false);
  assert.match(support.board.message, /Board needs Scout 0\.5\.4 or newer/);
  assert.equal(support.slack.available, true);
  assert.match(support.slack.message, /Slack companion is unavailable/);
  assert.equal((await post("board", { team: "team_demo", credential })).status, 409);
  assert.ok(!calls.some((argv) => argv[1] === "connect"));

  oldBoard = false;
  for (const [target, flag, value] of [[{ team: "team_demo" }, "--team", "team_demo"], [{ url: boardUrl }, "--url", boardUrl]]) {
    const response = await post("board", { ...target, credential });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.at(-1), ["integration", "connect", "vercel-board", flag, value, "--credential", credential]);
    assert.doesNotMatch(await response.text(), /private-output|board-demo/);
  }
  const slack = await post("slack", { project: "/project", agent: "my-agent" });
  assert.equal(slack.status, 200);
  assert.deepEqual(calls.at(-1), ["integration", "setup", "slack", "--project", "/project", "--agent", "my-agent", "--json"]);
  const receipt = await slack.json();
  assert.match(receipt.steps[0], /status slack-setup/);
  assert.match(receipt.steps[2], /manifest slack-setup --json/);
  assert.match(receipt.steps.at(-1), /verify slack-setup/);
  assert.doesNotMatch(JSON.stringify(receipt), /private-output/);
});

test("thin HTML shell, reusable bundle assets, and feature flags gate routes cleanly", async (t) => {
  const server = createServer({ port: 0, features: { vercelBoard: false, slack: false } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const config = await (await fetch(`${origin}/api/config`)).json();
  assert.deepEqual(config, { vercelBoard: false, slack: false, connections: false });

  // Disabled integration routes stay 404.
  assert.equal((await fetch(`${origin}/api/vercel-board/rooms`)).status, 404);
  assert.equal((await fetch(`${origin}/api/vercel-board/boards`)).status, 404);
  assert.equal((await fetch(`${origin}/api/slack/client/status`)).status, 404);
  assert.equal((await fetch(`${origin}/api/room-connections`)).status, 404);
  assert.equal((await fetch(`${origin}/api/room-connections/status`)).status, 404);

  // Thin HTML page and bundled core UI assets serve 200.
  for (const [route, expectedType] of [
    ["/", "text/html"],
    ["/chats", "text/html"],
    ["/app.js", "text/javascript"],
    ["/app.css", "text/css"],
    ["/messages-ui/messages.js", "text/javascript"],
    ["/messages-ui/messages.css", "text/css"],
    ["/scout-ui/frame.js", "text/javascript"],
    ["/scout-ui/frame.css", "text/css"],
  ]) {
    const res = await fetch(`${origin}${route}`);
    assert.equal(res.status, 200, route);
    assert.match(res.headers.get("content-type") || "", new RegExp(expectedType));
    await res.body?.cancel();
  }

  const voiceCaps = await (await fetch(`${origin}/api/voice/transcription/capabilities`)).json();
  assert.deepEqual(voiceCaps, { available: false, processing: "on-device", provider: null });
  assert.ok(messagesRoute("GET", "/api/channels/chn-1/invites"));
  assert.ok(messagesRoute("POST", "/api/chat/channels"));
  assert.ok(messagesRoute("POST", "/api/chat/spaces"));
});

test("proxies same-origin /ws/events upgrades to runtime /trpc and rejects cross-origin upgrades", async (t) => {
  const upstream = createHttpServer((_req, res) => { res.writeHead(204); res.end(); });
  let seenUpgradePath = null;
  const upstreamSockets = new Set();
  upstream.on("upgrade", (req, socket) => {
    seenUpgradePath = req.url;
    upstreamSockets.add(socket);
    socket.on("close", () => upstreamSockets.delete(socket));
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    for (const s of upstreamSockets) s.destroy();
    upstream.close(resolve);
    upstream.closeAllConnections();
  }));
  const prevUrl = process.env.SCOUT_RUNTIME_URL;
  process.env.SCOUT_RUNTIME_URL = `http://127.0.0.1:${upstream.address().port}`;
  t.after(() => {
    if (prevUrl === undefined) delete process.env.SCOUT_RUNTIME_URL;
    else process.env.SCOUT_RUNTIME_URL = prevUrl;
  });

  const server = createServer({ port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;

  const rawUpgrade = (reqPath, origin) => new Promise((resolve, reject) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => {
      const headers = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
      ];
      if (origin) headers.push(`Origin: ${origin}`);
      s.write(`${headers.join("\r\n")}\r\n\r\n`);
    });
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        s.off("data", onData);
        resolve({ head: buf, socket: s });
      }
    };
    s.on("data", onData);
    s.on("error", reject);
  });

  // Cross-origin rejected with 403.
  const evil = await rawUpgrade("/ws/events", "https://evil.example");
  assert.match(evil.head, /^HTTP\/1\.1 403 /);
  evil.socket.destroy();

  // Unknown path rejected with 404.
  const missing = await rawUpgrade("/ws/other", `http://127.0.0.1:${port}`);
  assert.match(missing.head, /^HTTP\/1\.1 404 /);
  missing.socket.destroy();

  // Same-origin /ws/events upgrades and echoes through upstream /trpc.
  const ok = await rawUpgrade("/ws/events?test=1", `http://127.0.0.1:${port}`);
  assert.match(ok.head, /^HTTP\/1\.1 101 /);
  assert.equal(seenUpgradePath, "/trpc?test=1");
  const echoed = await new Promise((resolve, reject) => {
    ok.socket.once("data", (d) => resolve(d.toString("utf8")));
    ok.socket.once("error", reject);
    ok.socket.write("ping-frame");
  });
  assert.equal(echoed, "ping-frame");
  ok.socket.destroy();
});

import { findRoomSpace, mountMessages } from "/messages-ui/messages.js";

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
const api = async (p, init) => {
  const r = await fetch(p, init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `${r.status}`);
  return d;
};

if (["/", "/rooms", "/rooms/", "/chats/"].includes(location.pathname)) {
  history.replaceState(history.state, "", "/chats" + location.search + location.hash);
}

async function openLinkedRoom() {
  const url = new URL(location.href);
  let room;
  try { room = decodeURIComponent(url.hash.slice(1)) || url.searchParams.get("dm"); } catch { room = url.hash.slice(1); }
  if (!room) return true;
  const original = url.href;
  try {
    const space = await findRoomSpace(room);
    if (location.href !== original) return false;
    if (!space) throw new Error("This discussion is unavailable on this host.");
    url.searchParams.set("channel", room);
    if (space !== "home") url.searchParams.set("space", space);
    else url.searchParams.delete("space");
    url.searchParams.delete("dm");
    url.hash = "";
    history.replaceState(null, "", url);
    return true;
  } catch (error) {
    if (location.href !== original) return false;
    $("#messages").replaceChildren(el("p", { role: "status" }, error.message), el("a", { href: "/chats" }, "Open Messages"));
    return false;
  }
}

const config = await api("/api/config").catch(() => ({ vercelBoard: true, slack: false, connections: true }));
window.addEventListener("hashchange", () => location.reload());
if (await openLinkedRoom()) {
  mountMessages("#messages", {
    searchHost: "#room-picker",
    vercelBoard: config.vercelBoard,
    slack: config.slack,
    connections: config.connections,
  });
  const home = $('a[slot="brand"]');
  home?.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (location.href === home.href) return;
    history.pushState(null, "", home.href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

api("/api/status").then((status) => {
  $("#connection-notice").textContent = !status.runtime
    ? "Scout runtime is offline."
    : !status.canPost ? `Reading only · ${status.why}` : "";
}).catch(() => {});

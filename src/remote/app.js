"use strict";

const ui = Object.fromEntries([
  "open-chats", "close-chats", "chat-drawer", "chat-title", "connection", "workspace",
  "conversation", "messages", "conversation-empty", "empty-title", "empty-description",
  "composer-area", "composer-status", "composer", "message", "send", "shield",
  "shield-title", "shield-description", "retry", "chat-list", "open-security", "close-security",
  "security-dialog", "security-mode", "disconnect-browser", "model-details", "model-label", "reasoning-label",
  "workspace-actions", "composer-tools"
].map(id => [id.replace(/-([a-z])/g, (_, character) => character.toUpperCase()), document.getElementById(id)]));

const connectionCopy = {
  loading: ["Connecting", "Connecting to Convoke", "Keep Convoke open on your computer."],
  ready: ["Connected"],
  offline: ["Offline", "Convoke is unavailable", "Check your connection and make sure Convoke is open on your computer."],
  expired: ["Disconnected", "Phone link required", "Open a current phone link from Convoke or scan its QR code."],
  disconnected: ["Disconnected", "Disconnected from Convoke", "Reopen the phone link or scan its QR code to reconnect."]
};
const tokenStorage = "convoke-phone-key";
const activeStorage = "convoke-phone-chat";
const root = document.documentElement;
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const viewport = window.visualViewport;
const hexColor = /^#[\da-f]{6}$/i;
const drafts = new Map();
const notices = new Map();
const sending = new Map();

let token = "";
let activeId = "";
let chats = [];
let chat = null;
let connection = "loading";
let transport = "";
let appearance = null;
let revision = 0;
let selectionRevision = 0;
let sendRevision = 0;
let refreshedAt = 0;
let listRefreshedAt = 0;
let runningSince = 0;
let polling = null;
let refreshPending = false;
let refreshTimer = 0;
let renderedChats = [];
let renderedMessages = [];

function loadSession(key) {
  try { return sessionStorage.getItem(key) || ""; } catch { return ""; }
}

function saveSession(key, value) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // If storage is blocked, the current page still has the link in memory.
  }
}

function closeDrawer() {
  if (ui.chatDrawer.open) ui.chatDrawer.close();
}

function renderAppearance() {
  root.dataset.theme = appearance?.mode === "light" || appearance?.mode === "dark"
    ? appearance.mode : systemDark.matches ? "dark" : "light";
  const { background, foreground, blend } = appearance || {};
  const custom = typeof background === "string" && hexColor.test(background) &&
    typeof foreground === "string" && hexColor.test(foreground) && Number.isFinite(blend) && blend >= 0 && blend <= 1;
  root.toggleAttribute("data-custom-palette", custom);
  if (custom) {
    root.style.setProperty("--custom-window", background);
    root.style.setProperty("--custom-ink", foreground);
    root.style.setProperty("--palette-blend", String(blend));
  } else {
    root.style.removeProperty("--custom-window");
    root.style.removeProperty("--custom-ink");
    root.style.removeProperty("--palette-blend");
  }
}

function fitKeyboard() {
  if (viewport?.scale === 1 && document.activeElement === ui.message) {
    root.style.setProperty("--phone-viewport-height", `${viewport.height}px`);
  } else {
    root.style.removeProperty("--phone-viewport-height");
  }
}

function placeSecurity(inComposer) {
  const target = inComposer ? ui.composerTools : ui.workspaceActions;
  if (ui.openSecurity.parentElement !== target) target.append(ui.openSecurity);
}

function updateSecurity() {
  ui.openSecurity.hidden = !token;
  if (!token && ui.securityDialog.open) ui.securityDialog.close();
  const transportLabel = transport === "internet" ? "Internet link (HTTPS)" : transport === "lan" ? "Local network (LAN)" : "";
  const status = connectionCopy[connection][0];
  const label = connection === "ready" && transportLabel ? transportLabel : [status, transportLabel].filter(Boolean).join(" · ");
  if (ui.securityMode.textContent !== label) ui.securityMode.textContent = label;
}

function setConnection(next) {
  const changed = connection !== next;
  const wasReady = connection === "ready";
  connection = next;
  const [label, title, description] = connectionCopy[next];
  const ready = next === "ready";
  if (ui.connection.textContent !== label) ui.connection.textContent = label;
  ui.connection.dataset.state = next;
  ui.openChats.disabled = !ready;
  ui.workspace.hidden = !ready;
  ui.shield.hidden = ready;
  updateSecurity();
  if (ready) return;

  placeSecurity(false);
  ui.workspace.classList.remove("is-empty");
  closeDrawer();
  chats = [];
  chat = null;
  listRefreshedAt = 0;
  runningSince = 0;
  renderedChats = [];
  renderedMessages = [];
  ui.chatList.replaceChildren();
  ui.messages.replaceChildren();
  ui.message.value = "";
  ui.composerStatus.textContent = "";
  renderModel(null);
  ui.chatTitle.textContent = "Phone access";
  ui.shieldTitle.textContent = title;
  ui.shieldDescription.textContent = description;
  ui.retry.hidden = next !== "offline";
  if (changed && (wasReady || !token) && !ui.securityDialog.open) ui.shieldTitle.focus({ preventScroll: true });
}

function disconnect(next) {
  revision += 1;
  refreshedAt = 0;
  if (next === "expired" || next === "disconnected") {
    token = "";
    activeId = "";
    transport = "";
    appearance = null;
    renderAppearance();
    saveSession(tokenStorage, "");
    saveSession(activeStorage, "");
    drafts.clear();
    notices.clear();
    sending.clear();
  }
  setConnection(next);
  scheduleRefresh();
}

function applyLink() {
  if (!location.hash) return;
  const params = new URLSearchParams(location.hash.slice(1));
  const key = params.get("key") || "";
  const nextChat = params.get("chat") || "";
  history.replaceState(null, "", location.pathname);
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
    disconnect("expired");
    return;
  }
  if (key !== token) {
    transport = "";
    appearance = null;
    renderAppearance();
    drafts.clear();
    notices.clear();
    sending.clear();
  }
  token = key;
  activeId = nextChat;
  saveSession(tokenStorage, key);
  saveSession(activeStorage, activeId);
  revision += 1;
  setConnection("loading");
}

async function request(path, { method = "GET", text, historyVersion } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (method === "POST") headers["Content-Type"] = "application/json";
  if (historyVersion) headers["X-Convoke-History"] = historyVersion;

  try {
    const response = await fetch(`/remote/api${path}`, {
      method, headers, signal: controller.signal, cache: "no-store", credentials: "omit",
      redirect: "error", referrerPolicy: "no-referrer",
      body: method === "POST" ? JSON.stringify({ text }) : undefined
    });
    if (!response.ok) {
      const data = response.status === 503 && response.headers.get("content-type")?.startsWith("application/json")
        ? await response.json().catch(() => null)
        : null;
      return { status: response.status, data };
    }
    return { status: response.status, data: await response.json() };
  } finally {
    clearTimeout(timeout);
  }
}

function selectChat(id) {
  if (activeId === id) return;
  activeId = id;
  selectionRevision += 1;
  chat = null;
  runningSince = 0;
  saveSession(activeStorage, id);
  renderChat(true);
}

function chatRoute(id) {
  return `/chats/${encodeURIComponent(id)}`;
}

function pollDelay() {
  if (connection === "offline") return 7000;
  if (chat?.status !== "running") return 4500;
  return Date.now() - runningSince < 15_000 ? 650 : 1100;
}

function scheduleRefresh(delay = pollDelay()) {
  clearTimeout(refreshTimer);
  if (token && !document.hidden) refreshTimer = setTimeout(refresh, delay);
}

function refresh() {
  clearTimeout(refreshTimer);
  if (!token || document.hidden) return;
  if (polling) {
    refreshPending = true;
    return;
  }

  const currentRevision = revision;
  polling = loadChats(currentRevision).catch(() => {
    if (revision === currentRevision) disconnect("offline");
  }).finally(() => {
    polling = null;
    const followUp = refreshPending;
    refreshPending = false;
    scheduleRefresh(followUp ? 100 : undefined);
  });
}

async function loadChats(currentRevision) {
  if (Date.now() - listRefreshedAt >= 4000) {
    const list = await request("/chats");
    if (revision !== currentRevision) return;
    if (list.status === 401 || list.status === 403) {
      disconnect("expired");
      return;
    }
    if (!Array.isArray(list.data?.chats)) throw new Error("Unable to load chats");

    transport = list.data.mode;
    appearance = list.data.appearance;
    renderAppearance();
    chats = list.data.chats.filter(item => typeof item?.id === "string" && item.id);
    const available = new Set(chats.map(item => item.id));
    for (const id of drafts.keys()) {
      if (!available.has(id)) drafts.delete(id);
    }
    for (const id of notices.keys()) {
      if (!available.has(id)) notices.delete(id);
    }
    if (!available.has(activeId)) selectChat(chats[0]?.id || "");
    listRefreshedAt = Date.now();
    renderDrawer();
  }

  if (activeId) {
    const id = activeId;
    const selection = selectionRevision;
    const beforeSend = sendRevision;
    const historyVersion = chat?.historyVersion;
    const result = await request(chatRoute(id), { historyVersion });
    if (revision !== currentRevision) return;
    if (result.status === 401 || result.status === 403) {
      disconnect("expired");
      return;
    }
    if (selection !== selectionRevision || beforeSend !== sendRevision) {
      refreshPending = true;
      return;
    }
    if (result.status === 404) {
      chats = chats.filter(item => item.id !== id);
      drafts.delete(id);
      notices.delete(id);
      selectChat(chats[0]?.id || "");
      renderDrawer();
      listRefreshedAt = 0;
      refreshPending = true;
    } else {
      const detail = result.data?.chat;
      const messages = detail?.messages ?? (historyVersion && detail?.historyVersion === historyVersion ? chat.messages : null);
      if (detail?.id !== id || !Array.isArray(messages)) throw new Error("Unable to load conversation");
      chat = { ...detail, messages };
      runningSince = chat.status === "running" ? runningSince || Date.now() : 0;
    }
  }

  const wasHidden = connection !== "ready";
  refreshedAt = Date.now();
  setConnection("ready");
  renderChat(wasHidden || renderedMessages.length === 0);
}

function titleOf(item) {
  return typeof item?.title === "string" && item.title.trim() ? item.title : "Untitled chat";
}

function svgIcon(id) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const use = document.createElementNS(namespace, "use");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", id);
  svg.append(use);
  return svg;
}

function renderDrawer() {
  const rows = chats.map(item => ({ id: item.id, title: titleOf(item), running: item.status === "running" }));
  const changed = rows.length !== renderedChats.length || rows.some((row, index) => {
    const previous = renderedChats[index];
    return row.id !== previous.id || row.title !== previous.title || row.running !== previous.running;
  });

  if (changed || !ui.chatList.firstChild) {
    const focusedId = document.activeElement?.dataset.chatId;
    const tree = document.createDocumentFragment();
    for (const row of rows) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      const title = document.createElement("span");
      button.type = "button";
      button.className = "chat-row";
      button.dataset.chatId = row.id;
      title.className = "chat-name";
      title.textContent = row.title;
      button.append(svgIcon("#i-chat"), title);
      if (row.running) {
        const progress = document.createElement("span");
        progress.className = "chat-progress";
        progress.setAttribute("aria-hidden", "true");
        button.append(progress);
        button.setAttribute("aria-label", `${row.title}, working`);
      }
      item.append(button);
      tree.append(item);
    }
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.className = "drawer-empty";
      empty.textContent = "No chats available";
      tree.append(empty);
    }
    ui.chatList.replaceChildren(tree);
    renderedChats = rows;
    if (focusedId && ui.chatDrawer.open) {
      const focusedRow = Array.from(ui.chatList.querySelectorAll("button")).find(button => button.dataset.chatId === focusedId);
      (focusedRow || ui.closeChats).focus({ preventScroll: true });
    }
  }

  for (const button of ui.chatList.querySelectorAll("button")) {
    if (button.dataset.chatId === activeId) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

function messageBody(message) {
  if (message.role === "assistant" && typeof markdown !== "undefined") {
    const body = markdown.render(message.text);
    body.classList.add("message-body");
    return body;
  }
  const body = document.createElement("p");
  body.className = "message-body message-body--text";
  body.textContent = message.text;
  return body;
}

function renderMessages(forceBottom) {
  const messages = (chat?.messages || []).filter(message => {
    return (message?.role === "user" || message?.role === "assistant") && typeof message.text === "string";
  });
  if (chat?.status === "running" && typeof chat.pendingText === "string" && chat.pendingText) {
    messages.push({ id: null, role: "assistant", text: chat.pendingText, pending: true });
  }
  const { scrollHeight, clientHeight, scrollTop } = ui.conversation;
  const stickToBottom = forceBottom || scrollHeight - clientHeight - scrollTop < 64;

  for (const [index, message] of messages.entries()) {
    const previous = renderedMessages[index];
    if (previous && previous.id === message.id && previous.role === message.role && previous.text === message.text) continue;
    const existing = ui.messages.children[index];
    const body = messageBody(message);
    if (existing && previous && previous.id === message.id && previous.role === message.role) {
      existing.lastElementChild.replaceWith(body);
      continue;
    }
    const row = document.createElement("li");
    row.className = `message message--${message.role}`;
    if (message.role === "assistant") {
      const heading = document.createElement("div");
      const label = document.createElement("strong");
      heading.className = "message-heading";
      label.textContent = "Assistant";
      heading.append(svgIcon("#i-mark"), label);
      if (message.pending) {
        const state = document.createElement("span");
        state.textContent = "Working…";
        heading.append(state);
        row.setAttribute("aria-live", "off");
      }
      row.append(heading);
    } else {
      const label = document.createElement("span");
      label.className = "screen-reader-only";
      label.textContent = "You";
      row.append(label);
    }
    row.append(body);
    if (existing) existing.replaceWith(row);
    else ui.messages.append(row);
  }
  while (ui.messages.children.length > messages.length) ui.messages.lastElementChild.remove();
  renderedMessages = messages;

  if (stickToBottom) ui.conversation.scrollTop = ui.conversation.scrollHeight;
  return messages.length;
}

function renderComposer() {
  const busy = chat?.status === "running";
  const submitting = sending.has(activeId);
  const notice = notices.get(activeId);
  const status = notice || (submitting ? "Sending…" : busy ? "Convoke is working…" : "");
  ui.composerArea.hidden = !chat;
  placeSecurity(Boolean(chat));
  const draft = drafts.get(activeId) || "";
  if (ui.message.value !== draft) ui.message.value = draft;
  if (ui.composerStatus.textContent !== status) ui.composerStatus.textContent = status;
  ui.composerStatus.dataset.tone = notice ? "error" : "status";
  ui.composerStatus.hidden = !status;
  ui.send.disabled = !chat || !draft.trim() || busy || submitting;
  renderModel(chat?.model);
}

function renderModel(model) {
  const label = [model?.provider, model?.model].filter(Boolean).join(" · ");
  const reasoning = model?.reasoning || "";
  ui.modelDetails.hidden = !label;
  if (ui.modelLabel.textContent !== label) {
    ui.modelLabel.textContent = label;
    ui.modelLabel.title = label;
  }
  ui.reasoningLabel.hidden = !reasoning;
  if (ui.reasoningLabel.textContent !== reasoning) {
    ui.reasoningLabel.textContent = reasoning;
    ui.reasoningLabel.title = reasoning ? `Reasoning effort ${reasoning}` : "";
  }
}

function renderChat(forceBottom = false) {
  const entry = chats.find(item => item.id === activeId);
  const title = entry ? titleOf(chat || entry) : "Phone access";
  if (ui.chatTitle.textContent !== title) ui.chatTitle.textContent = title;
  renderComposer();
  const count = renderMessages(forceBottom);
  ui.conversationEmpty.hidden = count > 0;
  ui.workspace.classList.toggle("is-empty", Boolean(chat && !count));
  if (count) return;

  const [heading, description] = chat
    ? ["How can I help?", ""]
    : activeId
      ? ["Opening conversation", ""]
      : ["No chats available", "Enable Phone access for a chat in Convoke on your computer."];
  ui.emptyTitle.textContent = heading;
  ui.emptyDescription.textContent = description;
  ui.emptyDescription.hidden = !description;
}

function openDrawer() {
  if (connection !== "ready" || ui.chatDrawer.open) return;
  ui.chatDrawer.showModal();
  ui.openChats.setAttribute("aria-expanded", "true");
  ui.chatDrawer.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  if (Date.now() - listRefreshedAt > 1200) {
    listRefreshedAt = 0;
    refresh();
  }
}

async function sendMessage(event) {
  event.preventDefault();
  if (connection !== "ready" || ui.send.disabled) return;
  const id = activeId;
  const currentRevision = revision;
  const draft = drafts.get(id);
  const attempt = Symbol();
  sending.set(id, attempt);
  notices.delete(id);
  renderComposer();

  try {
    const response = await request(`${chatRoute(id)}/messages`, { method: "POST", text: draft.trim() });
    if (revision !== currentRevision) return;
    if (response.status === 202 && response.data?.accepted) {
      sendRevision += 1;
      if (drafts.get(id) === draft) drafts.delete(id);
      if (chat?.id === id) {
        chat = { ...chat, status: "running" };
        runningSince = Date.now();
      }
    } else if (response.status === 401 || response.status === 403) {
      disconnect("expired");
    } else if (response.status === 404) {
      sendRevision += 1;
      drafts.delete(id);
      if (activeId === id) {
        chats = chats.filter(item => item.id !== id);
        selectChat(chats[0]?.id || "");
        renderDrawer();
      }
    } else if (response.status === 409) {
      sendRevision += 1;
      if (chat?.id === id) {
        chat = { ...chat, status: "running" };
        runningSince ||= Date.now();
      }
    } else if (response.status === 429) {
      notices.set(id, "Too many requests. Wait a moment and try again.");
    } else if (response.status === 400) {
      notices.set(id, "Enter a message with up to 20,000 characters.");
    } else if (response.status === 503 && response.data?.error === "The chat’s model is unavailable. Check the provider on your desktop.") {
      notices.set(id, "The chat’s model is unavailable. Check its provider in Convoke on your computer.");
    } else {
      throw new Error("Unable to send message");
    }
  } catch {
    if (revision === currentRevision) {
      notices.set(id, "Check whether your message arrived before sending it again.");
      disconnect("offline");
    }
  } finally {
    if (sending.get(id) === attempt) sending.delete(id);
    if (connection === "ready") {
      renderComposer();
      refresh();
    }
  }
}

function watchSwipe(element, direction, action) {
  let start = null;
  element.addEventListener("touchstart", event => {
    const touch = event.touches[0];
    start = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  element.addEventListener("touchcancel", () => { start = null; }, { passive: true });
  element.addEventListener("touchend", event => {
    if (!start) return;
    const touch = event.changedTouches[0];
    const distance = (touch.clientX - start.x) * direction;
    const vertical = Math.abs(touch.clientY - start.y);
    start = null;
    if (distance >= 66 && distance > vertical * 1.6 && !window.getSelection()?.toString()) action();
  }, { passive: true });
}

ui.openChats.addEventListener("click", openDrawer);
ui.closeChats.addEventListener("click", closeDrawer);
ui.chatDrawer.addEventListener("close", () => ui.openChats.setAttribute("aria-expanded", "false"));
ui.openSecurity.addEventListener("click", () => {
  if (!token || ui.securityDialog.open) return;
  ui.securityDialog.showModal();
  ui.openSecurity.setAttribute("aria-expanded", "true");
});
ui.closeSecurity.addEventListener("click", () => ui.securityDialog.close());
ui.securityDialog.addEventListener("close", () => ui.openSecurity.setAttribute("aria-expanded", "false"));
ui.disconnectBrowser.addEventListener("click", () => disconnect("disconnected"));
for (const dialog of [ui.chatDrawer, ui.securityDialog]) {
  dialog.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      dialog.close();
    }
  });
  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });
}
ui.chatList.addEventListener("click", event => {
  const row = event.target.closest("button[data-chat-id]");
  if (!row || !chats.some(item => item.id === row.dataset.chatId)) return;
  selectChat(row.dataset.chatId);
  renderDrawer();
  closeDrawer();
  ui.chatTitle.focus({ preventScroll: true });
  refresh();
});
watchSwipe(ui.conversation, 1, openDrawer);
watchSwipe(ui.chatDrawer, -1, closeDrawer);

ui.message.addEventListener("input", () => {
  drafts.set(activeId, ui.message.value);
  notices.delete(activeId);
  renderComposer();
});
ui.message.addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
});
ui.composer.addEventListener("submit", sendMessage);
ui.retry.addEventListener("click", () => {
  setConnection("loading");
  refresh();
});

window.addEventListener("hashchange", () => {
  applyLink();
  refresh();
});
window.addEventListener("offline", () => { if (token) disconnect("offline"); });
window.addEventListener("online", refresh);
window.addEventListener("pagehide", () => { if (token) disconnect("loading"); });
window.addEventListener("pageshow", event => { if (event.persisted) refresh(); });
systemDark.addEventListener("change", renderAppearance);
viewport?.addEventListener("resize", fitKeyboard);
ui.message.addEventListener("focus", fitKeyboard);
ui.message.addEventListener("blur", fitKeyboard);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearTimeout(refreshTimer);
  } else if (token) {
    if (connection === "ready" && (chat?.status === "running" || Date.now() - refreshedAt > 5000)) disconnect("loading");
    refresh();
  }
});

token = loadSession(tokenStorage);
activeId = loadSession(activeStorage);
renderAppearance();
applyLink();
if (token) refresh();
else setConnection("expired");

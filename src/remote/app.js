"use strict";

const ui = Object.fromEntries([
  "open-chats", "close-chats", "chat-drawer", "chat-title", "connection", "workspace",
  "conversation", "messages", "conversation-empty", "empty-title", "empty-description",
  "composer-area", "composer-context", "composer-status", "composer", "message", "send", "shield",
  "shield-title", "shield-description", "retry", "chat-list", "open-security", "close-security",
  "security-dialog", "security-mode", "disconnect-browser", "model-details", "model-label", "reasoning-label",
  "models-dialog", "close-models", "model-providers", "model-options", "models-status",
  "open-agents", "close-agents", "agents-count", "agents-dialog", "agents-title", "agents-back",
  "agents-content", "agents-list", "agent-detail", "agent-detail-status", "agent-assignment", "agent-report",
  "workspace-actions", "composer-tools", "follow-up-mode", "follow-up-select", "follow-up-queue", "follow-up-list", "follow-up-heading", "phone-question",
  "queued-message-dialog", "queued-message-form", "queued-message-title", "queued-message-edit", "queued-message-confirm",
  "queued-message-error", "queued-message-cancel", "queued-message-apply"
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
const permissionsPanel = document.getElementById("phone-permissions");
const permissionStatus = document.getElementById("phone-permission-status");
const accessModes = { ask: "Ask for approval", auto: "Approve for me", full: "Full access" };
let phonePermissionSignature = "";
let pendingPermission;
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const viewport = window.visualViewport;
const hexColor = /^#[\da-f]{6}$/i;
const drafts = new Map();
const notices = new Map();
const sending = new Map();
const steering = new Map();
const stopping = new Map();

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
let selectedAgentId = "";
let renderedAgents = "";
let renderedAgentDetail = "";
let modelPicker = null;
let viewportFrame = 0;
let renderedQueue = "";
let queuedMessageAction;
let renderedQuestion = "";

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

function nearLatestMessage() {
  const { scrollHeight, scrollTop, clientHeight } = ui.conversation;
  return scrollHeight - scrollTop - clientHeight < 64;
}

function showLatestMessage() {
  ui.conversation.scrollTop = ui.conversation.scrollHeight;
}

function fitKeyboard() {
  if (viewportFrame) return;
  viewportFrame = window.requestAnimationFrame(() => {
    viewportFrame = 0;
    if (viewport && viewport.scale !== 1) return;

    // Some phone browsers pan the visual viewport instead of shrinking the layout.
    const height = Math.floor(viewport?.height || window.innerHeight);
    const roomToPan = window.innerHeight - height;
    // Ignore stale offsets near full height while the browser's own toolbar settles.
    const top = roomToPan > 48 ? Math.round(Math.max(0, Math.min(viewport?.offsetTop || 0, roomToPan))) : 0;
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    const nextHeight = `${height}px`;
    const nextTop = `${top}px`;
    if (root.style.getPropertyValue("--phone-viewport-height") === nextHeight &&
        root.style.getPropertyValue("--phone-viewport-top") === nextTop) return;

    const followLatest = nearLatestMessage();
    root.style.setProperty("--phone-viewport-height", nextHeight);
    root.style.setProperty("--phone-viewport-top", nextTop);
    root.toggleAttribute("data-short-phone-viewport", height <= 430);
    if (followLatest) showLatestMessage();
  });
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

function renderPhonePermissions() {
  const access = chat?.permissions;
  const approvalPending = Boolean(access?.approvals?.length);
  ui.openSecurity.toggleAttribute("data-pending", approvalPending);
  ui.openSecurity.setAttribute("aria-label", approvalPending ? "Phone connection and permissions, approval needed" : "Phone connection and permissions");
  if (!ui.securityDialog.open) return;
  const waiting = pendingPermission === activeId;
  const signature = JSON.stringify([activeId, access, waiting]);
  if (signature === phonePermissionSignature) return;
  phonePermissionSignature = signature;
  const heading = document.createElement("h3");
  heading.textContent = "Desktop permissions";
  const note = document.createElement("p");
  note.textContent = access?.granted ? (access.runId ? "Applies to the current desktop turn." : "Desktop permissions are available during a desktop turn.") :
    "Enable phone approvals for this chat on your desktop to make decisions here.";
  const contents = [heading, note];
  const action = (label, operation) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "outline-button";
    button.textContent = label;
    button.disabled = waiting;
    button.addEventListener("click", operation);
    return button;
  };
  if (access?.runId) {
    const options = document.createElement("div");
    options.className = "phone-access-options";
    for (const [accessMode, label] of Object.entries(accessModes)) {
      const button = action(label, () => void changePhonePermission("permissions", { runId: access.runId, accessMode }));
      button.setAttribute("aria-pressed", String(accessMode === access.accessMode));
      options.append(button);
    }
    contents.push(options);
  }
  for (const approval of access?.approvals ?? []) {
    const row = document.createElement("article");
    row.className = "phone-approval";
    const title = document.createElement("h4");
    title.textContent = [approval.title, approval.agent].filter(Boolean).join(" · ");
    row.append(title);
    if (approval.justification) {
      const purpose = document.createElement("p");
      purpose.textContent = approval.justification;
      row.append(purpose);
    }
    if (approval.details) {
      const details = document.createElement("pre");
      details.textContent = approval.details;
      row.append(details);
    }
    const options = document.createElement("div");
    options.className = "phone-approval-actions";
    options.append(action("Deny", () => void changePhonePermission("approvals", { id: approval.id, decision: "deny" })),
      action("Allow once", () => void changePhonePermission("approvals", { id: approval.id, decision: "allow" })));
    row.append(options);
    contents.push(row);
  }
  permissionsPanel.replaceChildren(...contents);
}

async function changePhonePermission(resource, body) {
  const id = activeId;
  if (!id || pendingPermission) return;
  pendingPermission = id;
  permissionStatus.hidden = false;
  permissionStatus.textContent = "Updating permissions…";
  renderPhonePermissions();
  try {
    const response = await request(`${chatRoute(id)}/${resource}`, { method: "POST", body });
    if (chat?.id !== id) return;
    if (response.status === 200 && response.data?.permissions) {
      chat = { ...chat, permissions: response.data.permissions };
      permissionStatus.textContent = "Permissions updated.";
    } else permissionStatus.textContent = response.status === 403 ? "Phone approvals are off for this chat." : "The desktop turn or approval changed.";
  } catch {
    if (chat?.id === id) permissionStatus.textContent = "Could not reach Convoke.";
  } finally {
    pendingPermission = undefined;
    renderPhonePermissions();
    refresh();
  }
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
  ui.queuedMessageDialog.close();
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
  renderAgents();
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
    steering.clear();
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
    steering.clear();
  }
  token = key;
  activeId = nextChat;
  saveSession(tokenStorage, key);
  saveSession(activeStorage, activeId);
  revision += 1;
  setConnection("loading");
}

async function request(path, { method = "GET", body, historyVersion, agentId, runId } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (historyVersion) headers["X-Convoke-History"] = historyVersion;
  if (agentId) headers["X-Convoke-Agent"] = agentId;
  if (runId) headers["X-Convoke-Run"] = runId;

  try {
    const response = await fetch(`/remote/api${path}`, {
      method, headers, signal: controller.signal, cache: "no-store", credentials: "omit",
      redirect: "error", referrerPolicy: "no-referrer",
      body: body === undefined ? undefined : JSON.stringify(body)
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
  ui.queuedMessageDialog.close();
  activeId = id;
  selectionRevision += 1;
  chat = null;
  ui.composerContext.scrollTop = 0;
  ui.followUpSelect.value = "queue";
  runningSince = 0;
  saveSession(activeStorage, id);
  renderChat(true);
}

function chatRoute(id) {
  return `/chats/${encodeURIComponent(id)}`;
}

function pollDelay() {
  if (connection === "offline") return 7000;
  if (chat?.status !== "running") {
    const activeWorker = ui.agentsDialog.open && chat?.agents?.some(agent => workingAgentStatuses.has(agent.status));
    return activeWorker ? 1100 : 4500;
  }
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
    const agentId = ui.agentsDialog.open ? selectedAgentId : "";
    const result = await request(chatRoute(id), { historyVersion, agentId });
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

const workingAgentStatuses = new Set(["queued", "planning", "running"]);
const agentStatusLabels = {
  ready: "Ready", queued: "Queued", planning: "Planning", running: "Working", completed: "Complete",
  waiting_for_input: "Waiting for input", failed: "Failed", cancelled: "Stopped"
};

function modelDescription(model) {
  return [model?.provider, model?.model, model?.reasoning].filter(Boolean).join(" · ");
}

function renderAgentList(agents) {
  const signature = JSON.stringify(agents);
  if (signature === renderedAgents) return;
  renderedAgents = signature;
  const focused = document.activeElement?.dataset.agentId;
  const rows = agents.map(agent => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const identity = document.createElement("span");
    const name = document.createElement("strong");
    const model = document.createElement("span");
    const status = document.createElement("span");
    button.type = "button";
    button.className = "agent-row";
    button.dataset.agentId = agent.id;
    name.textContent = agent.label;
    model.className = "agent-model";
    model.textContent = modelDescription(agent.model);
    status.className = "agent-status";
    status.dataset.status = agent.status;
    status.textContent = agentStatusLabels[agent.status] || "Ready";
    identity.append(name, model);
    button.append(svgIcon("#i-agents"), identity, status);
    item.append(button);
    return item;
  });
  if (!rows.length) {
    const empty = document.createElement("li");
    empty.className = "drawer-empty";
    empty.textContent = "No sub-agents in this chat";
    rows.push(empty);
  }
  ui.agentsList.replaceChildren(...rows);
  if (focused) [...ui.agentsList.querySelectorAll("button")].find(button => button.dataset.agentId === focused)?.focus({ preventScroll: true });
}

function renderAgentSection(host, label, text, role) {
  host.hidden = !text;
  if (!text) { host.replaceChildren(); return; }
  const heading = document.createElement("h3");
  heading.textContent = label;
  host.replaceChildren(heading, messageBody({ role, text }));
}

function renderAgents() {
  const available = connection === "ready" && chat?.id && chat.id === activeId;
  ui.openAgents.hidden = !available;
  if (!available) {
    if (ui.agentsDialog.open) ui.agentsDialog.close();
    selectedAgentId = "";
    renderedAgents = renderedAgentDetail = "";
    ui.agentsList.replaceChildren();
    ui.agentDetailStatus.textContent = "";
    ui.agentAssignment.replaceChildren();
    ui.agentReport.replaceChildren();
    return;
  }
  const agents = Array.isArray(chat.agents) ? chat.agents : [];
  const working = agents.filter(agent => workingAgentStatuses.has(agent.status)).length;
  ui.agentsCount.hidden = working === 0;
  ui.agentsCount.textContent = working > 9 ? "9+" : String(working);
  ui.openAgents.setAttribute("aria-label", working ? `Open Agents, ${working} working` : "Open Agents");
  if (!ui.agentsDialog.open) return;

  const selected = agents.find(agent => agent.id === selectedAgentId);
  if (!selected) selectedAgentId = "";
  const title = selected?.label || "Agents";
  if (ui.agentsTitle.textContent !== title) ui.agentsTitle.textContent = title;
  ui.agentsBack.hidden = !selected;
  ui.agentsList.hidden = Boolean(selected);
  ui.agentDetail.hidden = !selected;
  if (!selected) { renderAgentList(agents); return; }

  const data = chat.agent?.id === selected.id ? chat.agent : null;
  const summary = [modelDescription(selected.model), data?.activity || agentStatusLabels[selected.status], !data && "Loading…"]
    .filter(Boolean).join(" · ");
  if (ui.agentDetailStatus.textContent !== summary) ui.agentDetailStatus.textContent = summary;
  const response = [...new Set([data?.update, data?.text])].filter(Boolean).join("\n\n");
  const signature = JSON.stringify([selected.id, data?.assignment, response, selected.status]);
  if (renderedAgentDetail === signature) return;
  renderedAgentDetail = signature;
  renderAgentSection(ui.agentAssignment, "Assignment", data?.assignment, "user");
  renderAgentSection(ui.agentReport, workingAgentStatuses.has(selected.status) ? "Live response" : "Report", response, "assistant");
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

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // A phone connected over local HTTP can still use the browser's copy command.
    }
  }
  const focused = document.activeElement;
  const buffer = document.createElement("textarea");
  buffer.className = "screen-reader-only clipboard-buffer";
  buffer.value = text;
  buffer.readOnly = true;
  buffer.tabIndex = -1;
  document.body.append(buffer);
  buffer.select();
  buffer.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    buffer.remove();
    if (focused && focused !== document.body) focused.focus({ preventScroll: true });
  }
}

function messageCopyButton(index) {
  const button = document.createElement("button");
  const icon = svgIcon("#i-copy");
  const symbol = icon.querySelector("use");
  let feedbackTimer;
  function showFeedback(label, href) {
    button.setAttribute("aria-label", label);
    button.title = label;
    symbol.setAttribute("href", href);
  }
  button.className = "icon-button message-copy";
  button.type = "button";
  showFeedback("Copy message", "#i-copy");
  button.append(icon);
  button.addEventListener("click", async () => {
    const message = renderedMessages[index];
    if (!message || message.pending) return;
    const copied = await copyText(message.text);
    showFeedback(copied ? "Copied" : "Couldn’t copy message", copied ? "#i-check" : "#i-close");
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => showFeedback("Copy message", "#i-copy"), 1500);
  });
  return button;
}

function renderMessages(forceBottom) {
  const messages = (chat?.messages || []).filter(message => {
    return (message?.role === "user" || message?.role === "assistant") && typeof message.text === "string";
  });
  if (chat?.status === "running") {
    const progress = [...new Set([chat.pendingUpdate, chat.pendingText])]
      .filter(text => typeof text === "string" && text).join("\n\n");
    if (progress) messages.push({ id: null, role: "assistant", text: progress, pending: true });
  }
  const stickToBottom = forceBottom || nearLatestMessage();

  for (const [index, message] of messages.entries()) {
    const previous = renderedMessages[index];
    const sameMessage = previous && previous.id === message.id && previous.role === message.role &&
      previous.pending === message.pending && Boolean(previous.text.trim()) === Boolean(message.text.trim());
    if (sameMessage && previous.text === message.text) continue;
    const existing = ui.messages.children[index];
    const body = messageBody(message);
    if (existing && sameMessage) {
      existing.querySelector(".message-body").replaceWith(body);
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
      if (message.pending) row.setAttribute("aria-live", "off");
      row.append(heading);
    } else {
      const label = document.createElement("span");
      label.className = "screen-reader-only";
      label.textContent = "You";
      row.append(label);
    }
    row.append(body);
    if (!message.pending && message.text.trim()) row.append(messageCopyButton(index));
    if (existing) existing.replaceWith(row);
    else ui.messages.append(row);
  }
  while (ui.messages.children.length > messages.length) ui.messages.lastElementChild.remove();
  renderedMessages = messages;

  if (stickToBottom) showLatestMessage();
  return messages.length;
}

function queueActionButton(entry, kind, label, icon) {
  const action = document.createElement("button");
  action.type = "button";
  action.dataset.queuedMessageId = entry.id;
  action.dataset.queueAction = kind;
  action.setAttribute("aria-label", label);
  action.title = label;
  if (icon) {
    action.className = "follow-up-icon";
    action.append(svgIcon(icon));
  } else action.textContent = entry.steering ? "Steering…" : "Steer";
  action.disabled = entry.steering;
  return action;
}

function renderQueue(canSteer) {
  const paused = chat?.queuePaused === true;
  const entries = Array.isArray(chat?.queue) ? chat.queue.map(({ id, text, steering: active, version }) => ({
    id, text, version, steering: active || steering.has(id)
  })) : [];
  const key = JSON.stringify([activeId, canSteer, paused, entries]);
  if (renderedQueue === key) return;
  renderedQueue = key;

  const followLatest = nearLatestMessage();
  const focused = ui.followUpList.contains(document.activeElement) ? document.activeElement.dataset : {};
  let restoreFocus;
  ui.followUpHeading.textContent = paused ? "Queue paused" : "Queued messages";
  ui.followUpList.replaceChildren(...entries.map(entry => {
    const row = document.createElement("li");
    const text = document.createElement("span");
    text.className = "follow-up-text";
    text.textContent = text.title = entry.text;
    const actions = document.createElement("div");
    actions.className = "follow-up-actions";
    const steer = queueActionButton(entry, "steer", entry.steering ? "Steering queued message" : "Steer with this queued message");
    steer.disabled ||= !canSteer || paused;
    actions.append(steer, queueActionButton(entry, "edit", "Edit queued message", "#i-queue-edit"),
      queueActionButton(entry, "remove", "Remove queued message", "#i-queue-remove"));
    if (focused.queuedMessageId === entry.id) {
      restoreFocus = [...actions.children].find(action => action.dataset.queueAction === focused.queueAction && !action.disabled);
    }
    row.append(text, actions);
    return row;
  }));
  ui.followUpQueue.hidden = entries.length === 0;
  restoreFocus?.focus({ preventScroll: true });
  if (followLatest) showLatestMessage();
}

function renderComposer() {
  const busy = chat?.status === "running";
  const canSteer = busy && chat.canSteer === true;
  const submitting = sending.has(activeId);
  const requestingStop = stopping.has(activeId);
  const notice = notices.get(activeId);
  const status = notice || (requestingStop ? "Stopping…" : submitting ? "Sending…" : chat?.activity || (busy ? "Starting this turn…" : ""));
  ui.composerArea.hidden = !chat;
  placeSecurity(Boolean(chat));
  const draft = drafts.get(activeId) || "";
  const hasMessage = Boolean(draft.trim());
  const showStop = busy && !hasMessage && (requestingStop || (chat.canStop === true && Boolean(chat.stopRunId)));
  if (ui.message.value !== draft) ui.message.value = draft;
  if (ui.composerStatus.textContent !== status) ui.composerStatus.textContent = status;
  ui.composerStatus.dataset.tone = notice || chat?.status === "failed" ? "error" : "status";
  ui.composerStatus.hidden = !status;
  ui.followUpMode.hidden = !busy;
  ui.followUpSelect.options[1].disabled = !canSteer;
  if (!canSteer) ui.followUpSelect.value = "queue";
  ui.followUpSelect.disabled = submitting;
  ui.send.disabled = !chat || submitting || requestingStop || (!hasMessage && !showStop);
  const action = showStop ? "stop" : "send";
  if (ui.send.dataset.action !== action) {
    ui.send.dataset.action = action;
    ui.send.querySelector("use").setAttribute("href", showStop ? "#i-stop" : "#i-send");
    if (showStop) ui.send.removeAttribute("aria-keyshortcuts");
    else ui.send.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
  }
  const messageAction = busy && ui.followUpSelect.value === "steer" ? "Steer with message" : busy ? "Queue message" : "Send message";
  ui.send.setAttribute("aria-label", showStop ? "Stop current turn" : messageAction);
  renderQuestion(submitting);
  renderQueue(canSteer);
  renderModel(chat?.model);
}

function renderQuestion(submitting) {
  const question = chat?.status === "waiting_for_input" ? chat.question : undefined;
  const key = JSON.stringify([activeId, question, submitting]);
  if (renderedQuestion === key) return;
  renderedQuestion = key;
  const followLatest = nearLatestMessage();
  const questionChanged = ui.phoneQuestion.dataset.runId !== question?.runId;
  ui.phoneQuestion.dataset.runId = question?.runId || "";
  ui.phoneQuestion.hidden = !question;
  ui.phoneQuestion.replaceChildren();
  if (!question) return;
  const heading = document.createElement("h2");
  heading.textContent = "Needs your input";
  ui.phoneQuestion.append(heading);
  if (question.prompt && !chat.messages?.at(-1)?.text.includes(question.prompt)) {
    const prompt = document.createElement("p");
    prompt.textContent = question.prompt;
    ui.phoneQuestion.append(prompt);
  }
  const addChoice = (text, choose, recommended = false) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `outline-button${recommended ? " recommended" : ""}`;
    button.textContent = text;
    button.disabled = submitting;
    button.addEventListener("click", choose);
    ui.phoneQuestion.append(button);
  };
  question.options.forEach((option, index) => addChoice(option,
    () => void sendText(option, { questionRunId: question.runId }), index === question.recommended));
  addChoice("Other", () => ui.message.focus({ preventScroll: true }));
  if (questionChanged) ui.composerContext.scrollTop = 0;
  if (followLatest) showLatestMessage();
}

function renderModel(model) {
  const available = connection === "ready" && chat?.id === activeId && chat?.canChangeModel;
  if (ui.modelsDialog.open && (!available || modelPicker?.chatId !== activeId)) ui.modelsDialog.close();
  const label = [model?.provider, model?.model].filter(Boolean).join(" · ") || (available ? "Choose model" : "");
  const reasoning = model?.reasoning || "";
  ui.modelDetails.hidden = !label;
  ui.modelDetails.disabled = !available || chat.status === "running";
  ui.modelDetails.title = chat?.status === "running" ? "Change model when the turn finishes" : [label, reasoning].filter(Boolean).join(" · ");
  ui.modelDetails.setAttribute("aria-label", label ? ["Change chat model", label, reasoning].filter(Boolean).join(", ") : "Choose chat model");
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

function modelOption(label, selected, icon) {
  const button = document.createElement("button");
  button.type = "button";
  if (selected) button.setAttribute("aria-current", "true");
  const text = document.createElement("span");
  text.textContent = label;
  button.append(text);
  if (icon) button.append(svgIcon(icon));
  return button;
}

function renderModelOptions() {
  const state = modelPicker;
  const provider = state.providers.find(item => item.id === state.provider);
  const providerButtons = state.providers.map(item => {
    const button = modelOption(item.label, item.id === provider?.id);
    button.dataset.provider = item.id;
    return button;
  });
  const rows = (provider?.models || []).map(item => {
    const row = document.createElement("li");
    const chosen = state.selection?.provider === provider.id && state.selection?.model === item.id;
    const expanded = state.expanded === item.id;
    const button = modelOption(item.label, chosen, item.modes.length ? "#i-follow-up-chevron" : chosen ? "#i-check" : null);
    button.dataset.model = item.id;
    if (item.modes.length) button.setAttribute("aria-expanded", String(expanded));
    row.append(button);
    if (item.modes.length && expanded) {
      const modes = document.createElement("ul");
      const currentMode = state.selection?.reasoningMode || item.defaultMode;
      for (const mode of item.modes) {
        const option = document.createElement("li");
        const selected = chosen && currentMode === mode.id;
        const choice = modelOption(mode.label, selected, selected ? "#i-check" : null);
        choice.dataset.reasoning = mode.id;
        choice.dataset.forModel = item.id;
        option.append(choice);
        modes.append(option);
      }
      row.append(modes);
    }
    return row;
  });
  ui.modelProviders.replaceChildren(...providerButtons);
  ui.modelProviders.hidden = !providerButtons.length;
  ui.modelOptions.replaceChildren(...rows);
  ui.modelOptions.hidden = !rows.length;
  ui.modelsStatus.textContent = rows.length ? "Applies to future replies in this chat." : "No connected models are available.";
}

async function openModelPicker() {
  if (ui.modelDetails.disabled || ui.modelsDialog.open) return;
  const state = { chatId: activeId, providers: [], provider: "", expanded: "", pending: false };
  modelPicker = state;
  ui.modelProviders.hidden = ui.modelOptions.hidden = true;
  ui.modelsStatus.textContent = "Loading models…";
  ui.modelsDialog.showModal();
  ui.modelDetails.setAttribute("aria-expanded", "true");
  const response = await request(`${chatRoute(state.chatId)}/model`).catch(() => null);
  if (modelPicker !== state || !ui.modelsDialog.open) return;
  if (response?.status !== 200) {
    ui.modelsStatus.textContent = "Could not load models. Check the connection and try again.";
    return;
  }
  state.providers = response.data.providers;
  state.selection = response.data.selection;
  state.provider = state.selection?.provider || state.providers[0]?.id || "";
  state.expanded = state.selection?.model || "";
  renderModelOptions();
  ui.modelProviders.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

async function savePhoneModel(model, reasoningMode) {
  const state = modelPicker;
  if (!state || state.pending) return;
  if (chat?.status === "running") {
    ui.modelsStatus.textContent = "Wait for the current turn to finish.";
    return;
  }
  state.pending = true;
  ui.modelProviders.inert = ui.modelOptions.inert = true;
  ui.modelsStatus.textContent = "Saving model…";
  const response = await request(`${chatRoute(state.chatId)}/model`, {
    method: "POST", body: { provider: state.provider, model, reasoningMode }
  }).catch(() => null);
  if (modelPicker !== state || !ui.modelsDialog.open) return;
  state.pending = false;
  ui.modelProviders.inert = ui.modelOptions.inert = false;
  if (response?.status !== 200) {
    ui.modelsStatus.textContent = response?.status === 409
      ? "Could not change the model. Check whether a turn is running."
      : "Could not save the model. Try again.";
    return;
  }
  chat.model = response.data.model;
  ui.modelsDialog.close();
  renderModel(chat.model);
  refresh();
}

function renderChat(forceBottom = false) {
  const entry = chats.find(item => item.id === activeId);
  const title = entry ? titleOf(chat || entry) : "Phone access";
  if (ui.chatTitle.textContent !== title) ui.chatTitle.textContent = title;
  renderPhonePermissions();
  renderAgents();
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
  ui.chatDrawer.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", container: "nearest" });
  if (Date.now() - listRefreshedAt > 1200) {
    listRefreshedAt = 0;
    refresh();
  }
}

async function sendMessage(event) {
  event.preventDefault();
  if (connection !== "ready" || ui.send.disabled) return;
  if (ui.send.dataset.action === "stop") {
    if (event.submitter === ui.send) await stopTurn();
    return;
  }
  return sendText(drafts.get(activeId)?.trim(), {
    clearDraft: true, questionRunId: chat?.status === "waiting_for_input" ? chat.question?.runId : undefined
  });
}

async function sendText(text, { clearDraft = false, questionRunId } = {}) {
  const id = activeId;
  if (connection !== "ready" || !id || !text || sending.has(id)) return;
  const currentRevision = revision;
  const draft = drafts.get(id);
  const followUpMode = chat?.status === "running" ? ui.followUpSelect.value : undefined;
  const attempt = Symbol();
  sending.set(id, attempt);
  notices.delete(id);
  renderComposer();

  try {
    const response = await request(`${chatRoute(id)}/messages`, { method: "POST", body: { text, followUpMode, questionRunId } });
    if (revision !== currentRevision) return;
    if (response.status === 202 && response.data?.accepted) {
      sendRevision += 1;
      if (clearDraft && drafts.get(id) === draft) drafts.delete(id);
      const result = response.data.followUpResult;
      if (result?.mode === "queue" && result.reason) notices.set(id, result.reason);
      if (chat?.id === id && chat.status !== "running") {
        chat = { ...chat, status: "running", activity: "Starting this turn…", canSteer: false, question: undefined };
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
      notices.set(id, questionRunId ? "This question no longer needs an answer." : "Convoke could not send your message. Try again.");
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

async function stopTurn() {
  const id = activeId;
  const runId = chat?.stopRunId;
  if (chat?.status !== "running" || !chat.canStop || !runId || stopping.has(id)) return;
  const currentRevision = revision;
  const attempt = Symbol();
  stopping.set(id, attempt);
  notices.delete(id);
  renderComposer();

  try {
    const response = await request(`${chatRoute(id)}/stop`, { method: "POST", runId });
    if (revision !== currentRevision) return;
    if (response.status === 202 && response.data?.accepted) {
      sendRevision += 1;
      if (chat?.id === id && chat.stopRunId === runId) {
        chat = { ...chat, canStop: false, stopRunId: undefined, activity: "Stopping…" };
      }
    } else if (response.status === 401) {
      disconnect("expired");
    } else if ([403, 404, 409].includes(response.status)) {
      notices.set(id, "This turn can no longer be stopped from your phone.");
    } else if (response.status === 429) {
      notices.set(id, "Too many requests. Wait a moment and try again.");
    } else {
      throw new Error("Unable to stop turn");
    }
  } catch {
    if (revision === currentRevision) notices.set(id, "Check whether the turn stopped before trying again.");
  } finally {
    if (stopping.get(id) === attempt) stopping.delete(id);
    if (connection === "ready") {
      renderComposer();
      refresh();
    }
  }
}

async function steerQueuedMessage(messageId) {
  if (connection !== "ready" || chat?.status !== "running" || !chat.canSteer || chat.queuePaused || steering.has(messageId)) return;
  const entry = chat.queue?.find(message => message.id === messageId);
  if (!entry || entry.steering) return;
  const id = activeId;
  const currentRevision = revision;
  const attempt = Symbol();
  steering.set(messageId, attempt);
  notices.delete(id);
  renderComposer();

  try {
    const response = await request(`${chatRoute(id)}/queue/${encodeURIComponent(messageId)}/steer`, { method: "POST" });
    if (revision !== currentRevision) return;
    if (response.status === 202 && response.data?.accepted) {
      sendRevision += 1;
      const result = response.data.followUpResult;
      if (result?.mode === "queue") {
        notices.set(id, result.reason || "The message is still queued.");
      } else if (chat?.id === id && chat.queue?.some(message => message.id === messageId)) {
        chat = { ...chat, queue: chat.queue.map(message => message.id === messageId ? { ...message, steering: true } : message) };
      }
    } else if (response.status === 401 || response.status === 403) {
      disconnect("expired");
    } else if (response.status === 404) {
      notices.set(id, "That message is no longer queued.");
    } else if (response.status === 409) {
      notices.set(id, "That message cannot steer the current turn.");
    } else if (response.status === 429) {
      notices.set(id, "Too many requests. Wait a moment and try again.");
    } else {
      throw new Error("Unable to steer queued message");
    }
  } catch {
    if (revision === currentRevision) notices.set(id, "Check whether the queued message was steered before trying again.");
  } finally {
    if (steering.get(messageId) === attempt) steering.delete(messageId);
    if (connection === "ready") {
      renderComposer();
      refresh();
    }
  }
}

function openQueuedMessageAction(messageId, action) {
  const entry = chat?.queue?.find(message => message.id === messageId);
  if (!entry || entry.steering || steering.has(messageId) || ui.queuedMessageDialog.open) return;
  const editing = action === "edit";
  queuedMessageAction = { id: activeId, messageId, version: entry.version ?? 0, action, saving: false };
  ui.queuedMessageDialog.dataset.action = action;
  ui.queuedMessageTitle.textContent = editing ? "Edit queued message" : "Remove queued message?";
  ui.queuedMessageEdit.hidden = !editing;
  ui.queuedMessageEdit.value = editing ? entry.text : "";
  ui.queuedMessageConfirm.hidden = editing;
  ui.queuedMessageError.hidden = true;
  ui.queuedMessageApply.textContent = editing ? "Save edit" : "Remove";
  ui.queuedMessageApply.disabled = false;
  ui.queuedMessageDialog.showModal();
  if (editing) {
    ui.queuedMessageEdit.focus({ preventScroll: true });
    ui.queuedMessageEdit.setSelectionRange(entry.text.length, entry.text.length);
  } else ui.queuedMessageCancel.focus({ preventScroll: true });
  fitKeyboard();
}

async function saveQueuedMessageAction(event) {
  event.preventDefault();
  const pending = queuedMessageAction;
  if (!pending || pending.saving || pending.id !== activeId) return;
  const { id, messageId, version, action } = pending;
  const editing = action === "edit";
  const text = ui.queuedMessageEdit.value.trim();
  if (editing && !text) return;
  pending.saving = ui.queuedMessageApply.disabled = true;
  ui.queuedMessageError.hidden = true;
  const currentRevision = revision;
  let message = "Could not update the queued message. Try again.";
  try {
    const response = await request(`${chatRoute(id)}/queue/${encodeURIComponent(messageId)}/${action}`, {
      method: "POST", body: { version, ...(editing && { text }) }
    });
    if (revision !== currentRevision) return;
    if (response.status === 200 && response.data?.accepted) {
      sendRevision += 1;
      if (chat?.id === id && chat.queue) {
        const queue = editing ? chat.queue.map(row => row.id === messageId ? { ...row, text, version: response.data.version } : row)
          : chat.queue.filter(row => row.id !== messageId);
        chat = { ...chat, queue };
      }
      if (queuedMessageAction === pending) ui.queuedMessageDialog.close();
      renderComposer();
      refresh();
      return;
    }
    if (response.status === 401) {
      disconnect("expired");
      return;
    }
    if ([404, 409].includes(response.status)) message = "This queued message changed or was already sent.";
    if (response.status === 429) message = "Too many requests. Wait a moment and try again.";
  } catch { /* Keep the edit available for a retry. */ }
  finally {
    if (queuedMessageAction === pending) pending.saving = ui.queuedMessageApply.disabled = false;
  }
  if (queuedMessageAction !== pending || revision !== currentRevision) return;
  ui.queuedMessageError.textContent = message;
  ui.queuedMessageError.hidden = false;
  refresh();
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
ui.openAgents.addEventListener("click", () => {
  if (connection !== "ready" || !chat || ui.agentsDialog.open) return;
  selectedAgentId = "";
  ui.agentsDialog.showModal();
  ui.openAgents.setAttribute("aria-expanded", "true");
  renderAgents();
  ui.agentsContent.scrollTop = 0;
});
ui.closeAgents.addEventListener("click", () => ui.agentsDialog.close());
ui.modelDetails.addEventListener("click", openModelPicker);
ui.closeModels.addEventListener("click", () => ui.modelsDialog.close());
ui.modelsDialog.addEventListener("close", () => {
  if (ui.modelsDialog.open) return;
  modelPicker = null;
  ui.modelProviders.inert = ui.modelOptions.inert = false;
  ui.modelDetails.setAttribute("aria-expanded", "false");
});
ui.modelProviders.addEventListener("click", event => {
  const button = event.target.closest("button[data-provider]");
  if (!button || !modelPicker || modelPicker.provider === button.dataset.provider) return;
  modelPicker.provider = button.dataset.provider;
  modelPicker.expanded = modelPicker.selection?.provider === modelPicker.provider ? modelPicker.selection.model : "";
  renderModelOptions();
  ui.modelProviders.querySelector("[aria-current]")?.focus({ preventScroll: true });
});
ui.modelOptions.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || !modelPicker) return;
  if (button.dataset.reasoning) {
    void savePhoneModel(button.dataset.forModel, button.dataset.reasoning);
  } else if (button.hasAttribute("aria-expanded")) {
    modelPicker.expanded = button.getAttribute("aria-expanded") === "true" ? "" : button.dataset.model;
    renderModelOptions();
    [...ui.modelOptions.querySelectorAll("button[data-model]")].find(row => row.dataset.model === button.dataset.model)?.focus({ preventScroll: true });
  } else {
    void savePhoneModel(button.dataset.model, "");
  }
});
ui.agentsDialog.addEventListener("close", () => {
  selectedAgentId = "";
  ui.openAgents.setAttribute("aria-expanded", "false");
});
ui.agentsList.addEventListener("click", event => {
  const button = event.target.closest("button[data-agent-id]");
  if (!button || !chat?.agents?.some(agent => agent.id === button.dataset.agentId)) return;
  selectedAgentId = button.dataset.agentId;
  renderAgents();
  ui.agentsContent.scrollTop = 0;
  ui.agentsTitle.focus({ preventScroll: true });
  refresh();
});
ui.agentsBack.addEventListener("click", () => {
  const id = selectedAgentId;
  selectedAgentId = "";
  renderAgents();
  [...ui.agentsList.querySelectorAll("button")].find(button => button.dataset.agentId === id)?.focus();
});
ui.openSecurity.addEventListener("click", () => {
  if (!token || ui.securityDialog.open) return;
  ui.securityDialog.showModal();
  permissionStatus.hidden = true;
  renderPhonePermissions();
  ui.openSecurity.setAttribute("aria-expanded", "true");
});
ui.closeSecurity.addEventListener("click", () => ui.securityDialog.close());
ui.securityDialog.addEventListener("close", () => ui.openSecurity.setAttribute("aria-expanded", "false"));
ui.disconnectBrowser.addEventListener("click", () => disconnect("disconnected"));
for (const dialog of [ui.chatDrawer, ui.securityDialog, ui.agentsDialog, ui.modelsDialog]) {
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
ui.followUpSelect.addEventListener("change", renderComposer);
ui.followUpList.addEventListener("click", event => {
  const action = event.target.closest("[data-queued-message-id]");
  if (!action || action.disabled) return;
  const { queuedMessageId, queueAction } = action.dataset;
  if (queueAction === "steer") void steerQueuedMessage(queuedMessageId);
  else openQueuedMessageAction(queuedMessageId, queueAction);
});
ui.queuedMessageForm.addEventListener("submit", saveQueuedMessageAction);
ui.queuedMessageCancel.addEventListener("click", () => ui.queuedMessageDialog.close());
ui.queuedMessageDialog.addEventListener("close", () => { queuedMessageAction = undefined; fitKeyboard(); });
ui.queuedMessageDialog.addEventListener("click", event => { if (event.target === ui.queuedMessageDialog) ui.queuedMessageDialog.close(); });
ui.queuedMessageEdit.addEventListener("blur", fitKeyboard);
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
window.addEventListener("pageshow", event => { fitKeyboard(); if (event.persisted) refresh(); });
systemDark.addEventListener("change", renderAppearance);
window.addEventListener("resize", fitKeyboard);
window.addEventListener("scroll", fitKeyboard, { passive: true });
viewport?.addEventListener("resize", fitKeyboard);
viewport?.addEventListener("scroll", fitKeyboard, { passive: true });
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
fitKeyboard();
applyLink();
if (token) refresh();
else setConnection("expired");

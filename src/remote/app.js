"use strict";

const ui = Object.fromEntries([
  "open-chats", "close-chats", "chat-drawer", "chat-title", "connection", "workspace",
  "toggle-chat-filter", "chat-filter",
  "conversation", "messages", "conversation-empty", "empty-title", "empty-description",
  "composer-area", "composer-context", "composer-status", "composer", "message", "send", "shield",
  "attach-files", "attachment-input", "attachment-previews", "attachment-status",
  "phone-dictate", "dictation-status", "dictation-message", "dictation-wave", "dictation-actions", "retry-dictation", "discard-dictation",
  "shield-title", "shield-description", "retry", "chat-list", "chat-navigation", "drawer-nav", "workspace-chats", "workspace-chats-nav",
  "workspace-chat-status", "new-chat", "composer-project", "new-chat-project", "open-security", "close-security",
  "security-dialog", "security-mode", "security-mark", "security-title", "disconnect-browser", "model-details", "model-label", "reasoning-label",
  "models-dialog", "close-models", "model-providers", "model-options", "models-status",
  "open-chat-actions", "chat-actions-dialog", "open-rename-chat", "rename-chat-dialog", "rename-chat-form", "rename-chat-title", "rename-chat-status",
  "cancel-rename-chat", "save-rename-chat", "open-chat-permissions", "open-chat-files", "chat-files-dialog", "close-chat-files", "chat-files-list", "chat-files-empty",
  "open-agents", "close-agents", "agents-count", "agents-dialog", "agents-title", "agents-back", "agents-grip",
  "agents-content", "agents-list", "agent-detail", "agent-detail-status", "agent-assignment",
  "agent-messages", "agent-composer", "agent-composer-status", "agent-message", "send-agent-message",
  "attach-agent-files", "agent-attachment-input", "agent-attachment-previews", "agent-attachment-status",
  "workspace-actions", "composer-tools", "follow-up-mode", "follow-up-select", "follow-up-queue", "follow-up-list", "follow-up-heading", "phone-question",
  "queued-message-dialog", "queued-message-form", "queued-message-title", "queued-message-edit", "queued-message-confirm",
  "queued-message-error", "queued-message-cancel", "queued-message-apply",
  "app-header", "workspace-tabs", "show-chats", "show-screens", "screen-viewer", "screen-display", "screen-playback", "screen-fullscreen", "screen-frame",
  "screen-viewer-empty", "screen-viewer-message", "screen-viewer-detail", "screen-viewer-status", "screen-viewer-size", "screen-retry"
].map(id => [id.replace(/-([a-z])/g, (_, character) => character.toUpperCase()), document.getElementById(id)]));

const connectionCopy = {
  loading: ["Connecting", "Connecting to Convoke", "Keep Convoke open on your computer."],
  ready: ["Connected"],
  offline: ["Reconnecting", "Reconnecting to Convoke", "This page will retry. If the Internet link changed, scan the new QR code on your computer."],
  expired: ["Disconnected", "Phone link required", "Open a current phone link from Convoke or scan its QR code."],
  disconnected: ["Disconnected", "Disconnected from Convoke", "Reopen the phone link or scan its QR code to reconnect."]
};
const tokenStorage = "convoke-phone-key";
const activeStorage = "convoke-phone-chat";
const root = document.documentElement;
const permissionsPanel = document.getElementById("phone-permissions");
const permissionStatus = document.getElementById("phone-permission-status");
const accessModes = {
  ask: { label: "Ask for approval", icon: "shield", detail: "Allow built-in reads and screenshots. Ask before running shell commands, controlling the desktop, or installing integrations." },
  auto: { label: "Approve for me", icon: "shield-check", detail: "Allow routine actions. Ask about actions that need your judgment." },
  full: { label: "Full access", icon: "shield-alert", detail: "Allow all actions without Convoke approval prompts, including file uploads to websites, subagents and plugin installs." }
};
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
const workerDrafts = new Map();
const workerSending = new Map();
const workerNotices = new Map();
const attachmentDrafts = new Map();
const emptyAttachments = Object.freeze([]);
const phoneAttachmentLimit = 4;
const attachmentLimitMessage = "Attach up to 4 files.";
let attachmentRevision = 0;

let token = "";
let activeId = "";
let chats = [];
let chat = null;
let connection = "loading";
let transport = "";
let workspaceScope = false;
let openingChat = "";
let projects = [];
let newChatDraft = null;
let composingNewChat = false;
let renderedProjects = "";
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
let renderedAgentHistory = "";
let renderedAgentMessages = [];
let renameOperation;
let renderedChatFiles = "";
let modelPicker = null;
let viewportFrame = 0;
let renderedQueue = "";
let queuedMessageAction;
let renderedQuestion = "";
let workspaceView = "chats";
let screenActive = false;
let screenPaused = false;
let screenDisplays = [];
let screenDisplayId = "";
let screenRequest;
let screenRetryTimer = 0;
let screenRetryCount = 0;
const screenFrameLimit = 4 * 1024 * 1024;
const screenIdleTimeout = 15_000;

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

function showChatListStatus(text) {
  ui.workspaceChatStatus.textContent = text;
  ui.workspaceChatStatus.hidden = !text;
}

function renderNavigation() {
  const ready = connection === "ready";
  if (!workspaceScope) workspaceView = "chats";
  const showScreens = ready && workspaceView === "screens";
  const showList = ready && !showScreens && workspaceScope && !activeId && !composingNewChat;
  const listHost = showList ? ui.workspaceChatsNav : ui.drawerNav;
  if (ui.chatNavigation.parentElement !== listHost) listHost.append(ui.chatNavigation);
  ui.workspaceTabs.hidden = !ready || !workspaceScope;
  ui.showChats.setAttribute("aria-current", showScreens ? "false" : "page");
  ui.showScreens.setAttribute("aria-current", showScreens ? "page" : "false");
  ui.screenViewer.hidden = !showScreens;
  ui.workspaceChats.hidden = !showList;
  ui.workspace.hidden = !ready || showList || showScreens;
  ui.openChats.hidden = showList || showScreens;
  ui.openChats.disabled = !ready || Boolean(newChatDraft?.sending);
  ui.newChat.hidden = !workspaceScope;
  ui.newChat.disabled = !ready || Boolean(newChatDraft?.sending) || Boolean(openingChat);
  syncScreenViewer(showScreens && !document.hidden);
}

function selectWorkspaceView(view) {
  if (connection !== "ready" || !workspaceScope || workspaceView === view) return;
  workspaceView = view;
  if (view === "screens") {
    closeDrawer();
    void phoneVoice.stop({ upload: false });
  }
  renderNavigation();
  renderWorkspaceTitle();
  renderChatActions();
  renderPhonePermissions();
  fitKeyboard();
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

function updateSecurity() {
  ui.openSecurity.hidden = !token;
  if (!token && ui.securityDialog.open) ui.securityDialog.close();
  const transportLabel = transport === "internet" ? "Internet link (HTTPS)" : transport === "lan" ? "Local network (LAN)" : "";
  const status = connectionCopy[connection][0];
  const label = connection === "ready" && transportLabel ? transportLabel : [status, transportLabel].filter(Boolean).join(" · ");
  if (ui.securityMode.textContent !== label) ui.securityMode.textContent = label;
}

function renderPhonePermissions() {
  const phoneChat = workspaceView === "screens" ? null : chat;
  const access = phoneChat?.permissions;
  const desktopActions = access?.granted === true;
  const nextTurnOnly = desktopActions && access.chatOnlyTurn === true;
  const mode = desktopActions && !nextTurnOnly && Object.hasOwn(accessModes, access?.accessMode) ? accessModes[access.accessMode] : null;
  const approvalPending = Boolean(access?.approvals?.length);
  const title = phoneChat ? "Computer access" : "Phone access";
  const icon = approvalPending ? "shield-alert" : mode?.icon || (phoneChat ? "shield" : "phone");
  const alert = approvalPending || (desktopActions && access.accessMode === "full");
  const toolsLabel = nextTurnOnly ? "Chat only for this turn" : desktopActions ? "Workspace and tools" : "Chat only";
  const label = approvalPending ? `${title}, approval needed` : [title, phoneChat && toolsLabel, mode?.label].filter(Boolean).join(" · ");
  for (const control of [ui.openSecurity, ui.securityMark]) {
    control.classList.toggle("security-alert", alert);
    control.querySelector("use").setAttribute("href", `#i-${icon}`);
  }
  ui.openChatPermissions.classList.toggle("security-alert", alert);
  ui.openChatPermissions.querySelector("use").setAttribute("href", `#i-${icon}`);
  ui.openSecurity.setAttribute("aria-label", label);
  ui.openSecurity.title = label;
  ui.openSecurity.classList.toggle("chat-only", access?.granted === false);
  if (!ui.securityDialog.open) return;
  ui.securityTitle.textContent = title;
  permissionsPanel.hidden = !phoneChat;
  const waiting = pendingPermission === activeId;
  const signature = JSON.stringify([activeId, access, waiting, workspaceScope]);
  if (signature === phonePermissionSignature) return;
  phonePermissionSignature = signature;
  const tools = document.createElement("strong");
  tools.textContent = toolsLabel;
  const note = document.createElement("p");
  note.className = "phone-permissions-note";
  note.textContent = nextTurnOnly
    ? "Desktop access was enabled after this turn started. Your next turn can use project files and tools."
    : desktopActions ? "Phone turns can use this chat’s project files and tools under its current permissions."
    : workspaceScope
      ? "For project tools, enable ‘Allow desktop actions from the workspace phone link’ in this chat’s Remote Control panel on your computer."
      : "For project tools, enable ‘Allow desktop actions from this chat link’ in this chat’s Remote Control panel on your computer.";
  const contents = [tools, note];
  const action = (label, className, key, operation) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.dataset.permissionControl = key;
    button.setAttribute("aria-disabled", String(waiting));
    button.addEventListener("click", operation);
    return button;
  };
  if (desktopActions && access.runId) {
    const options = document.createElement("div");
    options.className = "phone-access-options";
    options.setAttribute("role", "group");
    options.setAttribute("aria-label", "Computer access for the current turn");
    for (const [accessMode, option] of Object.entries(accessModes)) {
      const button = action("", "phone-access-option", accessMode,
        () => void changePhonePermission("permissions", { runId: access.runId, accessMode }));
      button.dataset.mode = accessMode;
      button.setAttribute("aria-pressed", String(accessMode === access.accessMode));
      const copy = document.createElement("span");
      copy.className = "phone-access-option-text";
      const name = document.createElement("strong");
      name.textContent = option.label;
      const detail = document.createElement("span");
      detail.textContent = option.detail;
      copy.append(name, detail);
      const check = svgIcon("#i-check");
      check.classList.add("phone-access-check");
      button.append(svgIcon(`#i-${option.icon}`), copy, check);
      options.append(button);
    }
    contents.push(options);
  }
  for (const approval of access?.approvals ?? []) {
    const row = document.createElement("article");
    row.className = "phone-approval";
    const header = document.createElement("header");
    const heading = document.createElement("div");
    const label = document.createElement("h3");
    label.textContent = "Approve this action?";
    const byline = document.createElement("p");
    byline.textContent = [approval.agent, approval.title].filter(Boolean).join(" · ");
    heading.append(label, byline);
    header.append(svgIcon("#i-shield-alert"), heading);
    row.append(header);
    if (approval.justification) {
      const field = document.createElement("h4");
      field.textContent = "Agent’s purpose";
      const purpose = document.createElement("p");
      purpose.textContent = approval.justification;
      row.append(field, purpose);
    }
    if (approval.details) {
      const field = document.createElement("h4");
      field.textContent = "Requested action";
      const details = document.createElement("pre");
      details.textContent = approval.details;
      row.append(field, details);
    }
    const options = document.createElement("div");
    options.className = "phone-approval-actions";
    options.append(action("Deny", "outline-button", `${approval.id}:deny`,
      () => void changePhonePermission("approvals", { id: approval.id, decision: "deny" })),
    action("Allow once", "outline-button phone-allow-once", `${approval.id}:allow`,
      () => void changePhonePermission("approvals", { id: approval.id, decision: "allow" })));
    row.append(options);
    contents.push(row);
  }
  const focused = document.activeElement?.dataset.permissionControl;
  permissionsPanel.replaceChildren(...contents);
  if (focused) {
    const control = [...permissionsPanel.querySelectorAll("button")].find(button => button.dataset.permissionControl === focused);
    (control || ui.closeSecurity).focus({ preventScroll: true });
  }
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
    } else permissionStatus.textContent = response.status === 403 ? "Desktop actions are off for this phone link." : "The desktop turn or approval changed.";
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
  renderNavigation();
  ui.shield.hidden = ready;
  updateSecurity();
  if (ready) return;

  ui.workspace.classList.remove("is-empty");
  closeDrawer();
  ui.queuedMessageDialog.close();
  openingChat = "";
  ui.chatList.removeAttribute("aria-busy");
  showChatListStatus("");
  chats = [];
  projects = [];
  chat = null;
  listRefreshedAt = 0;
  runningSince = 0;
  renderedChats = [];
  renderedMessages = [];
  showChatFilter(false);
  ui.chatList.replaceChildren();
  ui.messages.replaceChildren();
  ui.message.value = "";
  ui.composerStatus.textContent = "";
  renderModel(null);
  renderAgents();
  renderChatActions();
  renderPhonePermissions();
  ui.chatTitle.textContent = "Phone access";
  ui.shieldTitle.textContent = title;
  ui.shieldDescription.textContent = description;
  ui.retry.hidden = next !== "offline";
  if (changed && (wasReady || !token) && !ui.securityDialog.open) ui.shieldTitle.focus({ preventScroll: true });
}

function disconnect(next) {
  revision += 1;
  refreshedAt = 0;
  listRefreshedAt = 0;
  if (next === "expired" || next === "disconnected") {
    phoneVoice.clear();
    resetScreenViewer();
    token = "";
    activeId = "";
    transport = "";
    workspaceScope = false;
    newChatDraft = null;
    composingNewChat = false;
    appearance = null;
    renderAppearance();
    saveSession(tokenStorage, "");
    saveSession(activeStorage, "");
    drafts.clear();
    resetPhoneAttachments();
    notices.clear();
    workerDrafts.clear();
    workerSending.clear();
    workerNotices.clear();
    sending.clear();
    steering.clear();
  } else void phoneVoice.stop({ upload: false });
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
  selectWorkspaceView("chats");
  if (key !== token) {
    phoneVoice.clear();
    resetScreenViewer();
    transport = "";
    workspaceScope = false;
    newChatDraft = null;
    appearance = null;
    renderAppearance();
    drafts.clear();
    resetPhoneAttachments();
    notices.clear();
    workerDrafts.clear();
    workerSending.clear();
    workerNotices.clear();
    sending.clear();
    steering.clear();
  }
  token = key;
  activeId = nextChat;
  composingNewChat = false;
  saveSession(tokenStorage, key);
  saveSession(activeStorage, activeId);
  revision += 1;
  setConnection("loading");
}

async function request(path, options = {}) {
  const files = options.body?.attachments;
  if (!files?.length) return fetchRemote(path, options);
  const link = token;
  const failed = error => ({ status: 400, data: { error: "Message not sent. " + error } });
  const start = await fetchRemote("/chats/uploads", {
    method: "POST", body: files.map(({ name, size }) => ({ name, size }))
  }).catch(() => null);
  if (!start) return failed("Could not start the upload. Check your connection and try again.");
  if (start.status !== 201) return start.status === 401 || start.status === 429 ? start
    : failed(start.data?.error || "Could not start the upload. Refresh Remote and try again.");
  const { key, chunkBytes } = start.data;
  const route = "/chats/uploads/" + key;
  try {
    for (const [index, file] of files.entries()) {
      for (let offset = 0; offset < file.size; offset += chunkBytes) {
        // Materialize only this chunk. Mobile browsers may lose access to the
        // original video or fail to transmit a file-backed Blob directly.
        let part;
        try { part = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer()); }
        catch { return failed("Could not read " + file.name + ". Download the file locally and select it again."); }
        const url = route + "/" + index + "/" + offset;
        for (let attempt = 0; ; attempt++) {
          if (token !== link) return failed("Remote link changed.");
          const response = await fetchRemote(url, { method: "POST", body: part }).catch(() => null);
          if (response?.status === 200 && response.data?.offset === offset + part.length) break;
          if (response?.status === 401) return response;
          if (attempt >= 2 || [400, 413].includes(response?.status)) {
            return failed(response?.data?.error || "Upload interrupted for " + file.name + ". Try sending again.");
          }
          await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
    }
    if (token !== link) return failed("Remote link changed.");
    // Only chunks are safe to replay. Never retry the actual message here.
    const body = { ...options.body, attachments: undefined, upload: key };
    return await fetchRemote(path, { ...options, body });
  } finally {
    if (token === link) void fetchRemote(route, { method: "DELETE" }).catch(() => {});
  }
}

// Never repeat the message POST after a lost acknowledgement. Poll the
// desktop for its original result, even across temporary offline revisions.
async function sendWithReceipt(path, body, checking) {
  const link = token;
  const deliveryId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
  const response = await request(path, { method: "POST", body: { ...body, deliveryId } }).catch(() => null);
  if (response && response.status < 500 && response.status !== 408) return response;
  if (response?.status === 503 && response.data?.error?.includes("model is unavailable")) return response;
  if (token === link) checking();
  let delay = 500;
  while (link && token === link) {
    const check = await fetchRemote("/chats/receipts/" + deliveryId, { method: "POST" }).catch(() => null);
    if (check?.status === 200 && check.data?.status) return check.data;
    if ([401, 403, 404].includes(check?.status)) return check;
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 7000);
  }
  return { status: 401 };
}

async function fetchPhoneResponse(path, { method = "GET", headers, signal, body } = {}) {
  const response = await fetch(`/remote/api${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...headers }, signal,
    cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", body
  });
  if (response.headers.get("x-convoke-phone") !== "1") throw new Error("Convoke could not be reached");
  return response;
}

async function fetchRemote(path, { method = "GET", body, historyVersion, agentId, agentHistoryVersion, runId } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), body instanceof Uint8Array || body?.upload ? 90_000 : 7000);
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = body instanceof Uint8Array ? "application/octet-stream" : "application/json";
  if (historyVersion) headers["X-Convoke-History"] = historyVersion;
  if (agentId) headers["X-Convoke-Agent"] = agentId;
  if (agentHistoryVersion) headers["X-Convoke-Agent-History"] = agentHistoryVersion;
  if (runId) headers["X-Convoke-Run"] = runId;

  try {
    const response = await fetchPhoneResponse(path, {
      method, headers, signal: controller.signal,
      body: body instanceof Uint8Array ? body : JSON.stringify(body)
    });
    if (!response.ok) {
      const data = [400, 413, 503].includes(response.status) && response.headers.get("content-type")?.startsWith("application/json")
        ? await response.json().catch(() => null)
        : null;
      return { status: response.status, data };
    }
    return { status: response.status, data: await response.json() };
  } finally {
    clearTimeout(timeout);
  }
}

function selectChat(id, { newChat = false } = {}) {
  if (activeId === id && composingNewChat === newChat) return;
  void phoneVoice.stop();
  ui.queuedMessageDialog.close();
  activeId = id;
  composingNewChat = newChat;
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

function setScreenStatus(state, title = "", detail = "", retry = false) {
  const label = {
    connecting: "Connecting", live: "Live", paused: "Paused", retrying: "Reconnecting",
    off: "Streaming off", unavailable: "Unavailable"
  }[state];
  ui.screenViewerStatus.dataset.state = state;
  if (ui.screenViewerStatus.textContent !== label) ui.screenViewerStatus.textContent = label;
  ui.screenViewerEmpty.hidden = !ui.screenFrame.hidden;
  ui.screenViewerMessage.textContent = title;
  ui.screenViewerDetail.textContent = detail;
  ui.screenViewerDetail.hidden = !detail;
  ui.screenRetry.hidden = !retry;
}

function refreshScreenControls() {
  const display = screenDisplays.find(item => item.id === screenDisplayId);
  const playback = screenPaused ? "Play stream" : "Pause stream";
  ui.screenPlayback.disabled = !display;
  ui.screenPlayback.title = playback;
  ui.screenPlayback.setAttribute("aria-label", playback);
  ui.screenPlayback.querySelector("use").setAttribute("href", screenPaused ? "#i-play" : "#i-pause");
  ui.screenFrame.setAttribute("aria-label", display ? `${display.label} screen` : "Display preview");
  ui.screenViewerSize.textContent = display ? `${display.width} × ${display.height}` : "";
  ui.screenViewerSize.hidden = !display;
}

function updateScreenDisplays(displays) {
  const ids = new Set();
  screenDisplays = displays.filter(display => {
    if (typeof display?.id !== "string" || !display.id || display.id === "." || display.id === ".." || ids.has(display.id) ||
        typeof display.label !== "string" || !display.label.trim() || !Number.isFinite(display.width) || display.width < 1 ||
        !Number.isFinite(display.height) || display.height < 1) return false;
    ids.add(display.id);
    return true;
  });
  screenDisplayId = ids.has(screenDisplayId) ? screenDisplayId :
    (screenDisplays.find(display => display.primary) || screenDisplays[0])?.id || "";
  const options = screenDisplays.map(display => new Option(
    display.primary ? `${display.label} (Primary)` : display.label, display.id));
  ui.screenDisplay.replaceChildren(...(options.length ? options : [new Option("Select a display", "")]));
  ui.screenDisplay.value = screenDisplayId;
  ui.screenDisplay.disabled = !screenDisplays.length;
  refreshScreenControls();
}

function clearScreenFrame() {
  ui.screenFrame.hidden = true;
  ui.screenFrame.width = ui.screenFrame.height = 0;
  ui.screenViewerEmpty.hidden = false;
}

function stopScreenRequest() {
  clearTimeout(screenRetryTimer);
  if (!screenRequest) return;
  const request = screenRequest;
  screenRequest = undefined;
  clearTimeout(request.timeout);
  request.pendingFrame = null;
  request.controller.abort();
}

function showScreenExpansion() {
  const expanded = document.fullscreenElement === ui.screenViewer || ui.screenViewer.hasAttribute("data-expanded");
  const label = expanded ? "Exit expanded viewer" : "Expand viewer";
  ui.screenFullscreen.title = label;
  ui.screenFullscreen.setAttribute("aria-label", label);
  ui.screenFullscreen.querySelector("use").setAttribute("href", expanded ? "#i-shrink" : "#i-expand");
}

function closeScreenExpansion() {
  ui.screenViewer.removeAttribute("data-expanded");
  ui.appHeader.inert = false;
  if (document.fullscreenElement === ui.screenViewer) void document.exitFullscreen().catch(() => {});
  showScreenExpansion();
}

async function toggleScreenExpansion() {
  if (document.fullscreenElement === ui.screenViewer || ui.screenViewer.hasAttribute("data-expanded")) {
    closeScreenExpansion();
    return;
  }
  try {
    if (ui.screenViewer.requestFullscreen && document.fullscreenEnabled) {
      await ui.screenViewer.requestFullscreen();
      if (!screenActive) closeScreenExpansion();
      return;
    }
  } catch {
    // Use the full browser viewport when native fullscreen is unavailable.
  }
  if (screenActive) {
    ui.screenViewer.setAttribute("data-expanded", "");
    ui.appHeader.inert = true;
    ui.screenFullscreen.focus({ preventScroll: true });
  }
  showScreenExpansion();
}

function syncScreenViewer(active) {
  if (screenActive === active) return;
  screenActive = active;
  stopScreenRequest();
  clearScreenFrame();
  screenRetryCount = 0;
  if (active) void startScreenRequest(true);
  else closeScreenExpansion();
}

function resetScreenViewer() {
  syncScreenViewer(false);
  workspaceView = "chats";
  screenPaused = false;
  updateScreenDisplays([]);
}

async function readScreenFrames(body, onFrame) {
  const reader = body.getReader();
  const header = new DataView(new ArrayBuffer(4));
  let headerBytes = 0;
  let frame;
  let frameBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        if (!frame) {
          while (headerBytes < 4 && offset < value.length) header.setUint8(headerBytes++, value[offset++]);
          if (headerBytes < 4) break;
          const length = header.getUint32(0);
          if (length < 1 || length > screenFrameLimit) throw new Error("Invalid screen frame length");
          frame = new Uint8Array(length);
          frameBytes = 0;
          headerBytes = 0;
        }
        const count = Math.min(frame.length - frameBytes, value.length - offset);
        frame.set(value.subarray(offset, offset + count), frameBytes);
        frameBytes += count;
        offset += count;
        if (frameBytes === frame.length) {
          onFrame(frame);
          frame = undefined;
        }
      }
    }
    if (headerBytes || frame) throw new Error("Incomplete screen frame");
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function paintScreenFrame(request, frame) {
  const signal = request.controller.signal;
  const image = new Image();
  const url = URL.createObjectURL(new Blob([frame], { type: "image/jpeg" }));
  const cancel = () => image.removeAttribute("src");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
    if (screenRequest !== request || signal.aborted) return;
    const canvas = ui.screenFrame;
    if (canvas.width !== image.naturalWidth) canvas.width = image.naturalWidth;
    if (canvas.height !== image.naturalHeight) canvas.height = image.naturalHeight;
    canvas.getContext("2d", { alpha: false }).drawImage(image, 0, 0);
    canvas.hidden = false;
    if (ui.screenViewerStatus.dataset.state !== "live") {
      screenRetryCount = 0;
      setScreenStatus("live");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    URL.revokeObjectURL(url);
  }
}

async function decodeScreenFrames(request) {
  request.decoding = true;
  try {
    while (request.pendingFrame && screenRequest === request && !request.controller.signal.aborted) {
      const frame = request.pendingFrame;
      request.pendingFrame = null;
      await paintScreenFrame(request, frame);
    }
  } catch {
    request.controller.abort();
  } finally {
    request.decoding = false;
  }
}

function scheduleScreenRetry(title, detail, refreshDisplays = false) {
  clearScreenFrame();
  setScreenStatus("retrying", title, detail, true);
  const delay = Math.min(8000, 650 * 2 ** Math.min(screenRetryCount++, 4));
  screenRetryTimer = setTimeout(() => { void startScreenRequest(refreshDisplays); }, delay);
}

function screenTakenOver() {
  clearScreenFrame();
  screenPaused = true;
  refreshScreenControls();
  setScreenStatus("paused", "Live view ended", "Select Play to resume on this device.");
}

async function handleScreenResponse(request, response, checkingDisplays) {
  const { status } = response;
  if (status === 401) {
    disconnect("expired");
  } else if (status === 403) {
    clearScreenFrame();
    updateScreenDisplays([]);
    setScreenStatus("off", "Screen streaming is off", "On your computer, open Settings → Remote Control and turn on Screen streaming.", true);
  } else if (status === 409) {
    const data = await response.json().catch(() => null);
    if (screenRequest !== request) return;
    if (data?.replaced) return screenTakenOver();
    scheduleScreenRetry("Display changed", "Looking for available displays…", true);
  } else if (status === 503) {
    const data = response.headers.get("content-type")?.startsWith("application/json")
      ? await response.json().catch(() => null) : null;
    if (screenRequest !== request) return;
    const detail = typeof data?.error === "string" ? data.error.slice(0, 240) : "Keep Convoke open on your computer.";
    scheduleScreenRetry("Display capture unavailable", detail, checkingDisplays);
  } else {
    scheduleScreenRetry("Screen connection interrupted", "Trying to reconnect…", checkingDisplays);
  }
}

async function startScreenRequest(refreshDisplays = false) {
  stopScreenRequest();
  if (!screenActive || !token) return;
  if (screenPaused && !refreshDisplays) {
    setScreenStatus("paused", "Stream paused", "Select Play to view this display.");
    return;
  }

  let checkingDisplays = refreshDisplays || !screenDisplayId;
  setScreenStatus("connecting", checkingDisplays ? "Finding displays…" : "Connecting to display…");
  const request = { controller: new AbortController(), timeout: 0, pendingFrame: null, decoding: false };
  const { signal } = request.controller;
  const resetTimeout = () => {
    clearTimeout(request.timeout);
    request.timeout = setTimeout(() => request.controller.abort(), screenIdleTimeout);
  };
  screenRequest = request;
  resetTimeout();
  try {
    if (checkingDisplays) {
      const response = await fetchPhoneResponse("/chats/screens", { signal, headers: { Accept: "application/json" } });
      if (screenRequest !== request) return;
      if (!response.ok) return await handleScreenResponse(request, response, true);
      const data = await response.json();
      if (screenRequest !== request) return;
      if (!Array.isArray(data?.displays)) throw new Error("Unable to load displays");
      updateScreenDisplays(data.displays);
      if (!screenDisplayId) {
        setScreenStatus("unavailable", "No displays found", "Connect a display to your computer and try again.", true);
        return;
      }
      if (screenPaused) {
        setScreenStatus("paused", "Stream paused", "Select Play to view this display.");
        return;
      }
      setScreenStatus("connecting", "Connecting to display…");
      checkingDisplays = false;
      resetTimeout();
    }

    const response = await fetchPhoneResponse(`/chats/screens/${encodeURIComponent(screenDisplayId)}`, {
      signal, headers: { Accept: "application/octet-stream" }
    });
    if (screenRequest !== request) return;
    if (!response.ok) return await handleScreenResponse(request, response, false);
    if (!response.body || !response.headers.get("content-type")?.startsWith("application/octet-stream")) {
      throw new Error("Screen stream unavailable");
    }
    await readScreenFrames(response.body, frame => {
      if (screenRequest !== request || signal.aborted) return;
      resetTimeout();
      // Decode at most one frame at a time and replace older frames while busy.
      request.pendingFrame = frame;
      if (!request.decoding) void decodeScreenFrames(request);
    });
    if (screenRequest === request) screenTakenOver();
  } catch {
    if (screenRequest === request) scheduleScreenRetry("Screen connection interrupted", "Trying to reconnect…", checkingDisplays);
  } finally {
    clearTimeout(request.timeout);
    if (screenRequest === request) {
      screenRequest = undefined;
      request.pendingFrame = null;
      request.controller.abort();
    }
  }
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
    const beforeSend = sendRevision;
    const list = await request("/chats");
    if (revision !== currentRevision) return;
    if (list.status === 401 || list.status === 403) {
      disconnect("expired");
      return;
    }
    if (!Array.isArray(list.data?.chats)) throw new Error("Unable to load chats");
    if (beforeSend !== sendRevision) {
      refreshPending = true;
      return;
    }

    transport = list.data.mode;
    workspaceScope = list.data.scope === "workspace";
    projects = workspaceScope && Array.isArray(list.data.projects)
      ? list.data.projects.filter(item => typeof item?.id === "string" && item.id && typeof item.name === "string") : [];
    appearance = list.data.appearance;
    renderAppearance();
    chats = list.data.chats.filter(item => typeof item?.id === "string" && item.id);
    const available = new Set(chats.map(item => item.id));
    for (const id of drafts.keys()) {
      if (!available.has(id)) drafts.delete(id);
    }
    for (const target of attachmentDrafts.keys()) {
      if (typeof target === "string" && !available.has(target.split("/", 2)[1])) attachmentDrafts.delete(target);
    }
    for (const id of notices.keys()) {
      if (!available.has(id)) notices.delete(id);
    }
    if (!(workspaceScope && composingNewChat) && !available.has(activeId)) selectChat(workspaceScope ? "" : chats[0]?.id || "");
    listRefreshedAt = Date.now();
    renderDrawer();
  }

  if (activeId) {
    const id = activeId;
    const selection = selectionRevision;
    const beforeSend = sendRevision;
    const historyVersion = chat?.historyVersion;
    const agentId = ui.agentsDialog.open ? selectedAgentId : "";
    const previousAgent = chat?.agent?.id === agentId ? chat.agent : undefined;
    const result = await request(chatRoute(id), { historyVersion, agentId, agentHistoryVersion: previousAgent?.historyVersion });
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
      attachmentDrafts.delete(`lead/${id}`);
      notices.delete(id);
      selectChat(workspaceScope ? "" : chats[0]?.id || "");
      renderDrawer();
      listRefreshedAt = 0;
      refreshPending = true;
    } else {
      const detail = result.data?.chat;
      const messages = detail?.messages ?? (historyVersion && detail?.historyVersion === historyVersion ? chat.messages : null);
      if (detail?.id !== id || !Array.isArray(messages)) throw new Error("Unable to load conversation");
      const turns = detail.turns ?? (detail.historyVersion === historyVersion ? chat?.turns : undefined);
      const agent = detail.agent;
      if (agent && previousAgent?.historyVersion && agent.id === previousAgent.id && agent.historyVersion === previousAgent.historyVersion) {
        agent.messages ??= previousAgent.messages;
        agent.turns ??= previousAgent.turns;
      }
      chat = { ...detail, messages, turns, agent };
      const entry = chats.find(item => item.id === id);
      if (entry && entry.sidebarStatus !== chat.sidebarStatus) {
        entry.sidebarStatus = chat.sidebarStatus;
        renderDrawer();
      }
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

function leadAttachmentTarget() {
  return composingNewChat ? newChatDraft : activeId && `lead/${activeId}`;
}

function agentAttachmentTarget() {
  return activeId && selectedAgentId && `agent/${workerKey()}`;
}

function attachmentFiles(target) {
  return attachmentDrafts.get(target)?.files ?? emptyAttachments;
}

const leadAttachmentUI = { button: ui.attachFiles, input: ui.attachmentInput, list: ui.attachmentPreviews,
  status: ui.attachmentStatus, editor: ui.message, target: leadAttachmentTarget, render: renderComposer };
const agentAttachmentUI = { button: ui.attachAgentFiles, input: ui.agentAttachmentInput, list: ui.agentAttachmentPreviews,
  status: ui.agentAttachmentStatus, editor: ui.agentMessage, target: agentAttachmentTarget, render: renderAgents };

function resetPhoneAttachments() {
  attachmentDrafts.clear();
  for (const controls of [leadAttachmentUI, agentAttachmentUI]) {
    controls.renderedFiles = emptyAttachments;
    controls.list.replaceChildren();
    controls.list.hidden = true;
    controls.status.textContent = "";
    controls.status.hidden = true;
    controls.input.value = "";
  }
}

function bindAttachmentPicker(controls) {
  const { button, input, target, render } = controls;
  let selection;
  button.addEventListener("click", () => {
    const key = target();
    if (!key || button.disabled) return;
    if (!attachmentDrafts.has(key)) attachmentDrafts.set(key, { files: emptyAttachments });
    selection = { key, state: attachmentDrafts.get(key) };
    input.click();
  });
  input.addEventListener("change", () => {
    const files = Array.from(input.files);
    input.value = "";
    const picked = selection;
    selection = undefined;
    if (!picked || !files.length || attachmentDrafts.get(picked.key) !== picked.state) return;
    const { state } = picked;
    if (state.files.length + files.length > phoneAttachmentLimit) {
      state.error = attachmentLimitMessage;
      render();
      return;
    }
    if (files.some(file => !file.size)) {
      state.error = "Empty files cannot be attached.";
      render();
      return;
    }
    state.error = "";
    state.files = [...state.files, ...files];
    state.version = ++attachmentRevision;
    render();
  });
  input.addEventListener("cancel", () => { selection = undefined; });
}

function renderAttachments(controls, { canPick, locked, needsAnswerText }) {
  const { button, list, status, editor, target, render } = controls;
  const key = target();
  const state = attachmentDrafts.get(key);
  const files = state?.files ?? emptyAttachments;
  const full = files.length >= phoneAttachmentLimit;
  button.disabled = !canPick || locked || full;
  button.title = full ? attachmentLimitMessage : "Attach files";
  const message = state?.error || (needsAnswerText && files.length ? "Type an answer to send these files with it." : "");
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  status.dataset.tone = state?.error ? "error" : "status";
  list.hidden = !files.length;
  if (controls.renderedFiles === files && controls.locked === Boolean(locked)) return;
  controls.renderedFiles = files;
  controls.locked = Boolean(locked);
  list.replaceChildren(...files.map(file => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    const remove = document.createElement("button");
    let preview = svgIcon("#i-file");
    item.className = "attachment-preview";
    label.textContent = label.title = file.name;
    remove.type = "button";
    remove.className = "icon-button";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.disabled = controls.locked;
    remove.append(svgIcon("#i-close"));
    remove.addEventListener("click", () => {
      if (target() !== key || attachmentDrafts.get(key) !== state) return;
      const index = state.files.indexOf(file);
      state.files = state.files.filter(entry => entry !== file);
      state.version = ++attachmentRevision;
      state.error = "";
      render();
      const next = list.children[Math.min(index, state.files.length - 1)]?.querySelector("button");
      (next ?? (button.disabled ? editor : button)).focus({ preventScroll: true });
    });
    if (/^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.type)) {
      preview = document.createElement("img");
      preview.alt = "";
      const url = URL.createObjectURL(file);
      preview.onload = preview.onerror = () => URL.revokeObjectURL(url);
      preview.src = url;
      preview.addEventListener("error", () => preview.replaceWith(svgIcon("#i-file")), { once: true });
    }
    item.append(preview, label, remove);
    return item;
  }));
}

function attachmentBody(files) {
  return files.length ? { attachments: files } : {};
}

function attachmentSendError(response) {
  if (response?.status === 413) return response.data?.error || "Upload failed. Try sending the files again.";
  if (response?.status === 400) return response.data?.error || "Check the selected files and try again.";
}

const chatStatusLabels = { running: "Working", waiting_for_input: "Needs your input", unread: "Unread", completed: "Complete", failed: "Failed" };

function chatIndicator(status) {
  const label = chatStatusLabels[status];
  if (!label) return null;
  const mark = document.createElement("span");
  mark.className = "chat-indicator";
  mark.dataset.status = status;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", label);
  mark.title = label;
  return mark;
}

function showChatFilter(open) {
  ui.chatFilter.hidden = !open;
  ui.toggleChatFilter.setAttribute("aria-expanded", String(open));
  ui.toggleChatFilter.setAttribute("aria-label", open ? "Close chat search" : "Search by chat name");
  ui.toggleChatFilter.querySelector("use").setAttribute("href", open ? "#i-close" : "#i-search");
  if (open) ui.chatFilter.focus();
  else ui.chatFilter.value = "";
}

function renderDrawer() {
  const query = ui.chatFilter.value.trim().toLowerCase();
  const matches = query ? chats.filter(item => titleOf(item).toLowerCase().includes(query)) : chats;
  const rows = matches.map(item => ({ id: item.id, title: titleOf(item), status: item.sidebarStatus ?? (item.status === "running" ? "running" : "") }));
  const changed = rows.length !== renderedChats.length || rows.some((row, index) => {
    const previous = renderedChats[index];
    return row.id !== previous.id || row.title !== previous.title || row.status !== previous.status;
  });

  if (changed || !ui.chatList.firstChild || !rows.length && ui.chatList.dataset.filtered !== String(Boolean(query))) {
    ui.chatList.dataset.filtered = String(Boolean(query));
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
      button.append(title);
      const indicator = chatIndicator(row.status);
      if (indicator) button.append(indicator);
      item.append(button);
      tree.append(item);
    }
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.className = "drawer-empty";
      empty.textContent = query ? "No matching chats." : "No chats available";
      tree.append(empty);
    }
    ui.chatList.replaceChildren(tree);
    renderedChats = rows;
    if (focusedId && (ui.chatDrawer.open || !ui.workspaceChats.hidden)) {
      const focusedRow = Array.from(ui.chatList.querySelectorAll("button")).find(button => button.dataset.chatId === focusedId);
      (focusedRow || (workspaceScope ? ui.chatTitle : ui.closeChats)).focus({ preventScroll: true });
    }
  }

  for (const button of ui.chatList.querySelectorAll("button")) {
    if (button.dataset.chatId === activeId) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

function renderChatActions() {
  const available = connection === "ready" && workspaceView === "chats" && chat?.id === activeId;
  ui.openChatActions.hidden = !available;
  if (!available) {
    for (const dialog of [ui.chatActionsDialog, ui.renameChatDialog, ui.chatFilesDialog]) {
      if (dialog.open) dialog.close();
    }
    return;
  }
  if (!ui.chatFilesDialog.open) return;
  const artifacts = new Map();
  for (const message of chat.messages ?? []) {
    for (const artifact of message?.artifacts ?? []) {
      if (artifact?.id) artifacts.set(artifact.id, artifact);
    }
  }
  const values = [...artifacts.values()];
  const signature = JSON.stringify([activeId, values]);
  if (signature === renderedChatFiles) return;
  renderedChatFiles = signature;
  ui.chatFilesEmpty.hidden = values.length > 0;
  ui.chatFilesList.replaceChildren(...values.map(artifact => {
    const row = document.createElement("li");
    row.append(svgIcon(artifact.kind === "folder" ? "#i-folder" : "#i-file"), replyFile(artifact, artifact.name, false));
    return row;
  }));
}

function renameChatNotice(text, error = false) {
  ui.renameChatStatus.textContent = text;
  ui.renameChatStatus.hidden = !text;
  ui.renameChatStatus.classList.toggle("chat-detail-error", error);
}

function openRenameChat() {
  if (!chat || renameOperation) return;
  ui.chatActionsDialog.close();
  ui.renameChatTitle.value = titleOf(chat);
  renameChatNotice("");
  ui.renameChatDialog.showModal();
  ui.renameChatTitle.select();
}

async function saveRenameChat(event) {
  event.preventDefault();
  const id = activeId;
  const title = ui.renameChatTitle.value.trim();
  if (!id || !title || renameOperation) return;
  const operation = { id, revision };
  renameOperation = operation;
  ui.saveRenameChat.disabled = ui.renameChatTitle.readOnly = true;
  renameChatNotice("Saving…");
  const response = await request(`${chatRoute(id)}/rename`, { method: "POST", body: { title } }).catch(() => null);
  renameOperation = null;
  ui.saveRenameChat.disabled = ui.renameChatTitle.readOnly = false;
  if (revision !== operation.revision || activeId !== id) return;
  if (response?.status === 401 || response?.status === 403) {
    disconnect("expired");
    return;
  }
  if (response?.status !== 200) {
    renameChatNotice("Could not rename this chat. Try again.", true);
    return;
  }
  sendRevision += 1;
  const savedTitle = response.data?.title || title;
  chat = { ...chat, title: savedTitle };
  chats = chats.map(item => item.id === id ? { ...item, title: savedTitle } : item);
  ui.renameChatDialog.close();
  renderDrawer();
  renderChat();
  ui.openChatActions.focus({ preventScroll: true });
  refresh();
}

const workingAgentStatuses = new Set(["queued", "planning", "running"]);
const finishedAgentStatuses = new Set(["completed", "failed", "cancelled"]);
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
  function row(agent) {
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
    const indicator = chatIndicator(workingAgentStatuses.has(agent.status) ? "running" : agent.status);
    const statusGroup = document.createElement("span");
    statusGroup.className = "agent-row-state";
    if (indicator) {
      indicator.setAttribute("aria-hidden", "true");
      statusGroup.append(indicator);
    }
    statusGroup.append(status);
    button.append(svgIcon("#i-agents"), identity, statusGroup);
    item.append(button);
    return item;
  }
  function group(label, entries, emptyText) {
    const section = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = label;
    section.append(heading);
    if (entries.length) {
      const list = document.createElement("ul");
      list.append(...entries.map(row));
      section.append(list);
    } else {
      const empty = document.createElement("p");
      empty.textContent = emptyText;
      section.append(empty);
    }
    return section;
  }
  ui.agentsList.replaceChildren(
    group("Active sub-agents", agents.filter(agent => !finishedAgentStatuses.has(agent.status)), "No active sub-agents."),
    group("Done", agents.filter(agent => finishedAgentStatuses.has(agent.status)), "No finished sub-agents.")
  );
  if (focused) [...ui.agentsList.querySelectorAll("button")].find(button => button.dataset.agentId === focused)?.focus({ preventScroll: true });
}

function renderAgentSection(host, label, text, role) {
  host.hidden = !text;
  if (!text) { host.replaceChildren(); return; }
  const heading = document.createElement("h3");
  heading.textContent = label;
  host.replaceChildren(heading, messageBody({ role, text }));
}

function workerKey(agentId = selectedAgentId) {
  return `${activeId}/${agentId}`;
}

function renderAgentComposer(data) {
  const key = workerKey();
  const draft = workerDrafts.get(key) || "";
  const attachments = attachmentDrafts.get(agentAttachmentTarget());
  const hasDraft = Boolean(draft.trim() || attachments?.files.length);
  const pending = workerSending.has(key);
  const canSend = data?.canSend === true;
  const notice = workerNotices.get(key);
  const message = notice?.text || (pending ? "Sending…" : !canSend && hasDraft ? "This sub-agent cannot accept a message right now." : "");
  ui.agentComposer.hidden = !canSend && !pending && !hasDraft && !notice;
  if (ui.agentComposerStatus.textContent !== message) ui.agentComposerStatus.textContent = message;
  ui.agentComposerStatus.hidden = !message;
  ui.agentComposerStatus.dataset.tone = notice?.tone || "status";
  if (ui.agentMessage.value !== draft) ui.agentMessage.value = draft;
  ui.agentMessage.readOnly = pending;
  window.convokeSuggestions.update(ui.agentMessage, data, appearance?.messageSuggestions && canSend &&
    !pending && !hasDraft && !data?.activity && !data?.question && !workingAgentStatuses.has(data?.status), true);
  renderAttachments(agentAttachmentUI, { canPick: canSend && connection === "ready", locked: pending });
  ui.sendAgentMessage.disabled = !canSend || pending || !hasDraft;
}

function renderAgentMessages(agentId, messages) {
  const switched = agentId !== renderedAgentHistory;
  if (!switched && messages.length === renderedAgentMessages.length &&
      messages.every((message, index) => samePhoneMessage(renderedAgentMessages[index], message))) return;
  const scroll = ui.agentsContent;
  const followLatest = switched || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 44;
  if (switched) {
    renderedAgentHistory = agentId;
    renderedAgentMessages = [];
    ui.agentMessages.replaceChildren();
  }
  ui.agentMessages.hidden = !messages.length;
  for (const [index, message] of messages.entries()) {
    if (samePhoneMessage(renderedAgentMessages[index], message)) continue;
    const row = phoneMessageRow(message, agentId, ui.agentsTitle.textContent);
    const existing = ui.agentMessages.children[index];
    if (existing) existing.replaceWith(row);
    else ui.agentMessages.append(row);
  }
  while (ui.agentMessages.children.length > messages.length) ui.agentMessages.lastElementChild.remove();
  renderedAgentMessages = messages;
  if (followLatest) scroll.scrollTop = scroll.scrollHeight;
}

async function sendAgentMessage(event) {
  event.preventDefault();
  const id = activeId;
  const agentId = selectedAgentId;
  const key = workerKey();
  const draft = workerDrafts.get(key);
  const target = agentAttachmentTarget();
  const files = attachmentFiles(target);
  if (connection !== "ready" || ui.sendAgentMessage.disabled || !id || !agentId) return;
  const ticket = Symbol();
  workerSending.set(key, ticket);
  workerNotices.delete(key);
  renderAgents();
  const response = await sendWithReceipt(`${chatRoute(id)}/agents/${encodeURIComponent(agentId)}/messages`,
    { text: draft?.trim() || "", ...attachmentBody(files) }, () => {
      workerNotices.set(key, { text: "Checking delivery…" });
      renderAgents();
    });
  if (workerSending.get(key) !== ticket) return;
  workerSending.delete(key);
  workerNotices.delete(key);
  if (response?.status === 202 && response.data?.accepted) {
    sendRevision += 1;
    if (workerDrafts.get(key) === draft) workerDrafts.delete(key);
    if (files.length && attachmentFiles(target) === files) attachmentDrafts.delete(target);
    if (response.data.followUpResult?.mode === "queue") workerNotices.set(key, { text: "Message queued." });
  } else if (response?.status === 401) {
    disconnect("expired");
    return;
  } else {
    const text = response?.data?.notDelivered ? "Message not delivered. Try again." : (files.length && attachmentSendError(response)) || (response?.status === 409 ? "This sub-agent cannot accept messages right now."
      : "Could not send the message. Your draft is saved.");
    workerNotices.set(key, { tone: "error", text });
  }
  renderAgents();
  refresh();
}

function renderAgents() {
  const available = connection === "ready" && chat?.id && chat.id === activeId;
  ui.openAgents.hidden = !available;
  if (!available) {
    if (ui.agentsDialog.open) ui.agentsDialog.close();
    selectedAgentId = "";
    renderedAgents = renderedAgentDetail = renderedAgentHistory = "";
    ui.agentsList.replaceChildren();
    ui.agentDetailStatus.textContent = "";
    ui.agentAssignment.replaceChildren();
    ui.agentMessages.replaceChildren();
    renderedAgentMessages = [];
    ui.agentComposer.hidden = true;
    return;
  }
  const agents = Array.isArray(chat.agents) ? chat.agents : [];
  const working = agents.filter(agent => workingAgentStatuses.has(agent.status)).length;
  ui.agentsCount.hidden = working === 0;
  ui.agentsCount.textContent = String(working);
  ui.openAgents.setAttribute("aria-label", working ? `Sub-agents, ${working} working` : "Sub-agents");
  if (!ui.agentsDialog.open) return;

  const selected = agents.find(agent => agent.id === selectedAgentId);
  if (!selected) selectedAgentId = "";
  const title = selected?.label || "Sub-agents";
  if (ui.agentsTitle.textContent !== title) ui.agentsTitle.textContent = title;
  ui.agentsDialog.classList.toggle("agents-sheet", Boolean(selected));
  ui.agentsBack.hidden = ui.agentsGrip.hidden = !selected;
  ui.agentsList.hidden = Boolean(selected);
  ui.agentDetail.hidden = !selected;
  if (!selected) {
    ui.agentComposer.hidden = true;
    renderAgentList(agents);
    return;
  }

  const data = chat.agent?.id === selected.id ? chat.agent : null;
  const summary = [modelDescription(selected.model), !data?.turn && agentStatusLabels[selected.status], !data && "Loading…"]
    .filter(Boolean).join(" · ");
  if (ui.agentDetailStatus.textContent !== summary) ui.agentDetailStatus.textContent = summary;
  const savedMessages = data?.messages ?? [];
  const report = data?.turn || !savedMessages.some(message => message.role === "assistant" && message.text === data?.text)
    ? data?.text : "";
  const messages = phoneTimeline(savedMessages, data?.turns, data?.turn,
    data?.turn ? report : [...new Set([data?.update, report])].filter(Boolean).join("\n\n"), data?.activity);
  renderAgentComposer(data);
  const signature = JSON.stringify([selected.id, data?.assignment]);
  if (renderedAgentDetail !== signature) {
    renderedAgentDetail = signature;
    renderAgentSection(ui.agentAssignment, "Assignment", data?.assignment, "user");
  }
  renderAgentMessages(selected.id, messages);
}

function unavailableReplyFile(label, detail) {
  const file = document.createElement("span");
  const note = document.createElement("small");
  file.className = "reply-file-unavailable";
  note.textContent = ` (${detail})`;
  file.append(label, note);
  return file;
}

function replyFile(artifact, label = artifact.name, preview = true) {
  const caption = label || artifact.name || "File";
  const prefix = `/remote/api${chatRoute(activeId)}/artifacts/`;
  const source = artifact.url;
  if (!activeId || typeof source !== "string" || !source.startsWith(prefix) ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(source.slice(prefix.length))) {
    return unavailableReplyFile(caption, artifact.kind === "folder" ? "View on desktop" : "File unavailable");
  }

  const download = document.createElement("a");
  download.className = "reply-file-download";
  download.href = source;
  download.download = artifact.name || "";
  download.target = "_blank";
  download.rel = "noopener noreferrer";
  download.textContent = caption;
  download.setAttribute("aria-label", `Download ${caption}`);
  if (!preview || (artifact.kind !== "image" && artifact.kind !== "video")) return download;

  const figure = document.createElement("span");
  const media = document.createElement(artifact.kind === "image" ? "img" : "video");
  const note = document.createElement("small");
  figure.className = "reply-file-preview";
  download.textContent = `Download ${caption}`;
  note.hidden = true;
  note.textContent = "Preview unavailable";
  note.setAttribute("role", "status");
  if (artifact.kind === "image") {
    media.alt = caption;
    media.loading = "lazy";
    media.decoding = "async";
  } else {
    media.controls = true;
    media.playsInline = true;
    media.preload = "metadata";
    media.setAttribute("aria-label", caption);
  }
  media.addEventListener("error", () => {
    media.hidden = true;
    note.hidden = false;
  }, { once: true });
  figure.append(media, download, note);
  media.src = source;
  return figure;
}

function messageBody(message) {
  const artifacts = Array.isArray(message.artifacts) ? message.artifacts : [];
  const byReference = new Map(artifacts.filter(artifact => artifact.reference).map(artifact => [artifact.reference, artifact]));
  const used = new Set();
  let body;
  if (message.role === "assistant" && typeof markdown !== "undefined") {
    const text = artifacts.length ? markdown.imagePathMarkup(message.text) : message.text;
    body = markdown.render(text, url => window.open(url, "_blank", "noopener,noreferrer"), 0,
      (reference, label, local) => {
        const artifact = byReference.get(reference);
        if (artifact) {
          const preview = !used.has(artifact.id);
          used.add(artifact.id);
          return replyFile(artifact, label, preview);
        }
        if (local || /^(?:file:\/\/|sandbox:\/)/i.test(reference)) {
          return unavailableReplyFile(label || "File", "File unavailable");
        }
      });
    body.classList.add("message-body");
  } else {
    body = document.createElement("div");
    body.className = "message-body message-body--text";
    body.textContent = message.text;
  }
  const remaining = artifacts.filter(artifact => !used.has(artifact.id));
  const names = Array.isArray(message.fileNames) ? message.fileNames : [];
  if (remaining.length || names.length) {
    const files = document.createElement("div");
    files.className = "reply-file-list";
    files.append(...remaining.map(artifact => replyFile(artifact)));
    for (const fileName of names) {
      const file = document.createElement("span");
      file.className = "message-file-name";
      file.append(svgIcon("#i-file"), fileName);
      files.append(file);
    }
    body.append(files);
  }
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

const phoneWork = window.convokeConversationWork.create();

function phoneTimeline(messages = [], turns = {}, current, text, status) {
  const steers = new Map();
  const rows = [];
  for (const message of messages) {
    if (message?.role !== "user" || message.followUpMode !== "steer" || !message.runId) continue;
    if (turns[message.runId] || current?.id === message.runId) {
      const entries = steers.get(message.runId) ?? [];
      entries.push(message);
      steers.set(message.runId, entries);
    }
  }
  for (const message of messages) {
    if (!["assistant", "user"].includes(message?.role) || typeof message.text !== "string") continue;
    if (message.role === "user" && steers.get(message.runId)?.includes(message)) continue;
    if (message.role === "assistant" && current && message.runId === current.id) continue;
    const turn = message.role === "assistant" && turns[message.runId];
    rows.push(turn ? { ...message, turn, steers: steers.get(turn.id) } : message);
  }
  if (current || text || status) {
    rows.push({ id: current?.id ?? "pending-reply", role: "assistant", text: text || "",
      pending: !current || current.status === "running", turn: current, status, steers: steers.get(current?.id) });
  }
  return rows;
}

function formatPhoneActivity(text) {
  return messageBody({ role: "assistant", text });
}

function phoneSteerMessage({ message }) {
  const row = document.createElement("div");
  row.className = "message--user phone-steer-message";
  row.append(messageBody(message));
  return row;
}

function phoneAssistantBody(message, lane) {
  const run = message.turn;
  if (!run && !message.pending) return messageBody(message);
  const content = document.createElement("div");
  content.className = "message-body phone-response";
  if (run) {
    const agentId = run.agentId || (lane === "lead" ? "lead" : lane);
    const key = JSON.stringify([activeId, lane, run.id]);
    const record = { run, agentId, text: message.text, steers: message.steers };
    const renderers = { formatMarkup: formatPhoneActivity, makeSteerMessage: phoneSteerMessage };
    const work = message.pending ? window.convokeConversationWork.renderLive(record) : phoneWork.renderTurn(key, record, renderers);
    if (work) content.append(work);
    const { activity, leadingSteers } = window.convokeResponseActivity.render({
      ...record, ...renderers, key, live: message.pending,
      formatAnswer: text => messageBody({ ...message, text }),
    });
    if (leadingSteers.length) content.prepend(...leadingSteers);
    if (activity) content.append(activity);
    const tasks = run.events?.findLast(event => event.type === "checklist" && event.agentId === agentId)?.items;
    const checklist = window.ConvokeChecklist.render(tasks, { live: message.pending });
    if (checklist) content.append(checklist);
    const stopped = { failed: "This turn failed.", cancelled: "This turn was stopped.", interrupted: "This turn was interrupted." }[run.status];
    if (stopped) {
      const note = document.createElement("p");
      note.className = "phone-turn-failed";
      note.textContent = stopped;
      content.append(note);
    }
  } else if (message.text) content.append(messageBody(message));

  if (message.status && !(content.querySelector(".response-thinking-label[data-active]") && /^Thinking[.…]*$/i.test(message.status))) {
    const status = document.createElement("p");
    status.className = "phone-turn-progress";
    const indicator = chatIndicator("running");
    if (message.pending && indicator) status.append(indicator);
    status.append(message.status);
    content.append(status);
  }
  return content;
}

function phoneMessageRow(message, lane = "lead", agentName, index) {
  const row = document.createElement("li");
  row.className = `message message--${message.role}`;
  if (message.role === "assistant") {
    const heading = document.createElement("div");
    const label = document.createElement("strong");
    const model = message.turn?.modelDisplay ?? (message.pending && lane === "lead" ? chat?.model : undefined);
    heading.className = "message-heading";
    label.textContent = agentName || model?.provider || "Assistant";
    const provider = message.turn?.model?.provider;
    const brand = provider === "claude" ? "anthropic" : provider;
    let mark = svgIcon("#i-mark");
    if (["anthropic", "codex", "gemini", "openai", "ollama", "lmstudio"].includes(brand)) {
      mark = document.createElement("img");
      mark.alt = "";
      mark.src = `/remote/brand/${brand}.png`;
      mark.addEventListener("error", () => mark.replaceWith(svgIcon("#i-mark")), { once: true });
    }
    heading.append(mark, label);
    const modelName = [model?.model, model?.reasoning].filter(Boolean).join(" · ");
    if (modelName) {
      const detail = document.createElement("span");
      detail.className = "phone-message-model";
      detail.textContent = modelName;
      heading.append(detail);
    }
    if (message.turn) {
      row.dataset.runId = message.turn.id;
      const data = window.convokeResponseActivity.metadata({
        run: message.turn, agentId: message.turn.agentId || lane, text: message.text,
        key: JSON.stringify([activeId, lane, message.turn.id]), live: message.pending,
      });
      if (data) heading.append(data);
    }
    if (message.pending) row.setAttribute("aria-live", "off");
    row.append(heading, phoneAssistantBody(message, lane));
  } else {
    const label = document.createElement("span");
    label.className = "screen-reader-only";
    label.textContent = "You";
    row.append(label, messageBody(message));
  }
  if (Number.isInteger(index) && !message.pending && message.text.trim()) row.append(messageCopyButton(index));
  return row;
}

function samePhoneMessage(previous, message) {
  if (previous === message) return true;
  if (!previous || previous.id !== message.id || previous.role !== message.role || previous.pending !== message.pending ||
      previous.text !== message.text || previous.status !== message.status) return false;
  if (previous.turn !== message.turn && JSON.stringify(previous.turn) !== JSON.stringify(message.turn)) return false;
  if (previous.steers !== message.steers && JSON.stringify(previous.steers) !== JSON.stringify(message.steers)) return false;
  if (previous.fileNames !== message.fileNames && JSON.stringify(previous.fileNames) !== JSON.stringify(message.fileNames)) return false;
  return previous.artifacts === message.artifacts || JSON.stringify(previous.artifacts) === JSON.stringify(message.artifacts);
}

function renderMessages(forceBottom) {
  const busy = chat?.status === "running";
  const liveText = chat?.turn ? (busy ? chat.pendingText : "") : busy ?
    [...new Set([chat.pendingUpdate, chat.pendingText])].filter(Boolean).join("\n\n") : "";
  const messages = phoneTimeline(chat?.messages, chat?.turns, chat?.turn, liveText,
    busy ? chat.activity || "Starting this turn…" : "");
  const stickToBottom = forceBottom || nearLatestMessage();

  for (const [index, message] of messages.entries()) {
    if (samePhoneMessage(renderedMessages[index], message)) continue;
    const existing = ui.messages.children[index];
    const row = phoneMessageRow(message, "lead", undefined, index);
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
  } else action.textContent = kind === "cancel" ? "Cancel" : entry.submitted ? "Confirming…" : entry.steering ? "Steering…" : "Steer";
  action.disabled = entry.steering && kind !== "cancel";
  return action;
}

function renderQueue(canSteer) {
  const paused = chat?.queuePaused === true;
  const entries = Array.isArray(chat?.queue) ? chat.queue.map(({ id, text, fileNames, steering: active, submitted, version }) => ({
    id, text, version, fileNames, submitted, cancellable: active && !submitted, steering: active || steering.has(id)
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
    const description = document.createElement("div");
    const text = document.createElement("span");
    description.className = "follow-up-description";
    text.className = "follow-up-text";
    text.textContent = text.title = entry.text;
    if (entry.text) description.append(text);
    if (entry.fileNames?.length) {
      const files = document.createElement("span");
      files.className = "follow-up-files";
      files.textContent = entry.fileNames.join(" · ");
      description.append(files);
    }
    const actions = document.createElement("div");
    actions.className = "follow-up-actions";
    const steer = queueActionButton(entry, "steer", entry.steering ? "Steering queued message" : "Steer with this queued message");
    steer.disabled ||= !canSteer || paused;
    if (entry.cancellable) actions.append(queueActionButton(entry, "cancel", "Cancel steering"));
    else actions.append(steer, queueActionButton(entry, "edit", "Edit queued message", "#i-queue-edit"),
      queueActionButton(entry, "remove", "Remove queued message", "#i-queue-remove"));
    if (focused.queuedMessageId === entry.id) {
      restoreFocus = [...actions.children].find(action => action.dataset.queueAction === focused.queueAction && !action.disabled);
    }
    row.append(description, actions);
    return row;
  }));
  ui.followUpQueue.hidden = entries.length === 0;
  restoreFocus?.focus({ preventScroll: true });
  if (followLatest) showLatestMessage();
}

function renderProjectPicker(draft) {
  ui.composerProject.hidden = !draft;
  if (!draft) return;
  const signature = JSON.stringify([projects, draft.projectId]);
  if (signature !== renderedProjects) {
    renderedProjects = signature;
    const options = [new Option("No project", ""), ...projects.map(project => new Option(project.name, project.id))];
    if (draft.projectId && !projects.some(project => project.id === draft.projectId)) {
      const unavailable = new Option("Unavailable project", draft.projectId);
      unavailable.disabled = true;
      options.push(unavailable);
    }
    ui.newChatProject.replaceChildren(...options);
    ui.newChatProject.value = draft.projectId;
  }
  ui.newChatProject.disabled = draft.sending;
}

function dictationTarget() {
  if (connection !== "ready") return null;
  return composingNewChat ? newChatDraft : chat?.id === activeId ? activeId : null;
}

async function transcribePhoneAudio(owner, wav, signal) {
  const path = typeof owner.target === "string" ? `${chatRoute(owner.target)}/dictation` : "/chats/dictation";
  let response;
  try {
    response = await fetch(`/remote/api${path}`, {
      method: "POST", signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "audio/wav", Accept: "application/json" },
      body: wav
    });
  } catch {
    throw new Error("Could not reach Convoke to transcribe the recording. Try again.");
  }
  if (response.headers.get("x-convoke-phone") !== "1") {
    throw Object.assign(new Error("Could not reach Convoke to transcribe the recording. Try again."), { retryable: true });
  }
  if (response.status === 401 && owner.token === token) disconnect("expired");
  const data = await response.json().catch(() => null);
  if (response.ok && typeof data?.text === "string") return data.text.trim();
  throw Object.assign(new Error(typeof data?.error === "string" ? data.error.slice(0, 320)
    : "Could not transcribe the recording. Try again."), {
    retryable: response.status >= 500 || response.status === 429 || response.status === 408
  });
}

let dictationSend;
const dictationLevels = new Array(12).fill(0);

function drawDictationWave() {
  const path = dictationLevels.map((level, index) => {
    const x = index * 6 + 3;
    const height = 1 + 5 * level;
    return `M${x} ${7 - height}v${height * 2}`;
  }).join("");
  ui.dictationWave.querySelector("path").setAttribute("d", path);
}

const phoneVoice = window.phoneDictation.create({
  transcribe: transcribePhoneAudio,
  onText(owner, text) {
    if (owner.token !== token) return;
    const id = typeof owner.target === "string" ? owner.target : null;
    const draft = id ? null : owner.target;
    if (draft && newChatDraft !== draft) return;
    const value = draft ? draft.text : drafts.get(id) || "";
    const selection = dictationSend?.target === owner.target && dictationSend.append
      ? { value, start: value.length, end: value.length } : owner.selection;
    const next = window.phoneDictation.insertTranscript(value, selection, text, ui.message.maxLength);
    if (draft) draft.text = next.value;
    else drafts.set(id, next.value);
    if (owner.target === dictationTarget()) {
      renderComposer();
      ui.message.setSelectionRange(next.caret, next.caret);
    }
  },
  onChange() { if (connection === "ready") renderComposer(); },
  onLevel(level) {
    if (ui.dictationWave.hasAttribute("hidden")) return;
    dictationLevels.shift();
    dictationLevels.push(level);
    drawDictationWave();
  }
});

function renderPhoneDictation(target, submitting) {
  const state = phoneVoice.state;
  const labels = { idle: "Start dictation", starting: "Cancel microphone request", recording: "Stop recording and transcribe",
    transcribing: "Finishing transcription…", retry: "Recording ready to transcribe" };
  const elsewhere = phoneVoice.owner && phoneVoice.owner.target !== target;
  const context = elsewhere ? " in the previous draft" : "";
  const status = phoneVoice.message || ({ starting: "Starting microphone…", recording: "Dictating…",
    transcribing: `Transcribing${context}…` }[state] || "");
  if (state === "recording" && ui.dictationStatus.dataset.state !== state) {
    dictationLevels.fill(0);
    drawDictationWave();
  }
  ui.dictationWave.toggleAttribute("hidden", state !== "recording");
  ui.phoneDictate.dataset.state = ui.dictationStatus.dataset.state = state;
  ui.phoneDictate.disabled = !target || submitting || state === "transcribing" || state === "retry";
  ui.phoneDictate.title = state === "idle" ? window.phoneDictation.unavailableReason() || labels[state] : labels[state];
  ui.phoneDictate.setAttribute("aria-label", labels[state]);
  ui.phoneDictate.setAttribute("aria-pressed", String(state === "recording"));
  ui.phoneDictate.setAttribute("aria-busy", String(state === "starting" || state === "transcribing"));
  ui.phoneDictate.querySelector("use").setAttribute("href", state === "recording" ? "#i-stop" : "#i-microphone");
  if (ui.dictationMessage.textContent !== status) ui.dictationMessage.textContent = status;
  ui.dictationStatus.hidden = !status;
  ui.dictationActions.hidden = state !== "retry";
  ui.retryDictation.disabled = connection !== "ready";
}

function renderComposer() {
  const newDraft = composingNewChat ? newChatDraft : null;
  const busy = chat?.status === "running";
  const answering = chat?.question && !chat.question.answerPending;
  const canSteer = busy && chat.canSteer === true;
  const submitting = newDraft ? newDraft.sending : sending.has(activeId);
  const requestingStop = stopping.has(activeId);
  const notice = newDraft ? newDraft.error : notices.get(activeId);
  const status = notice || (requestingStop ? "Stopping…" : submitting ? "Sending…" : "");
  ui.composerArea.hidden = !chat && !newDraft;
  renderProjectPicker(newDraft);
  const draft = newDraft ? newDraft.text : drafts.get(activeId) || "";
  const attachments = attachmentDrafts.get(leadAttachmentTarget());
  const hasMessage = Boolean(draft.trim() || (!answering && attachments?.files.length));
  const voiceTarget = dictationTarget();
  const voiceState = voiceTarget && voiceTarget === phoneVoice.owner?.target ? phoneVoice.state : "idle";
  const dictating = voiceState === "recording";
  const transcribingToSend = Boolean(voiceTarget && dictationSend?.target === voiceTarget);
  const showStop = busy && !hasMessage && voiceState === "idle" && !transcribingToSend &&
    (requestingStop || (chat.canStop === true && Boolean(chat.stopRunId)));
  if (ui.message.value !== draft) ui.message.value = draft;
  ui.message.readOnly = Boolean(newDraft?.sending);
  window.convokeSuggestions.update(ui.message, chat, appearance?.messageSuggestions && !newDraft && !busy &&
    !submitting && !hasMessage && !chat?.question && !chat?.queue?.length && voiceState === "idle", true);
  if (ui.composerStatus.textContent !== status) ui.composerStatus.textContent = status;
  ui.composerStatus.dataset.tone = notice && !submitting ? "error" : "status";
  ui.composerStatus.hidden = !status;
  ui.followUpMode.hidden = !busy || Boolean(answering);
  ui.followUpSelect.options[1].disabled = !canSteer;
  if (!canSteer) ui.followUpSelect.value = "queue";
  ui.followUpSelect.disabled = submitting;
  const projectAvailable = !newDraft?.projectId || projects.some(project => project.id === newDraft.projectId);
  renderAttachments(leadAttachmentUI, {
    canPick: connection === "ready" && Boolean(chat || newDraft),
    locked: submitting || requestingStop || transcribingToSend,
    needsAnswerText: answering && !draft.trim()
  });
  renderPhoneDictation(voiceTarget, submitting);
  ui.send.disabled = (!chat && !newDraft) || submitting || requestingStop || !projectAvailable || transcribingToSend ||
    (!showStop && !dictating && (voiceState !== "idle" || !hasMessage));
  ui.send.setAttribute("aria-busy", String(transcribingToSend));
  const action = showStop ? "stop" : "send";
  if (ui.send.dataset.action !== action) {
    ui.send.dataset.action = action;
    ui.send.querySelector("use").setAttribute("href", showStop ? "#i-stop" : "#i-send");
    if (showStop) ui.send.removeAttribute("aria-keyshortcuts");
    else ui.send.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
  }
  const messageAction = answering ? "Send answer" : busy && ui.followUpSelect.value === "steer" ? "Steer with message"
    : busy ? "Queue message" : "Send message";
  ui.send.setAttribute("aria-label", showStop ? "Stop current turn" : transcribingToSend ? "Transcribing and sending…" :
    dictating ? "Transcribe and send" : messageAction);
  renderQuestion(submitting);
  renderQueue(canSteer);
  renderModel(chat?.model);
}

function renderQuestion(submitting) {
  const question = chat?.question;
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
  heading.textContent = question.answerPending ? "Answer queued" : "Needs your input";
  ui.phoneQuestion.append(heading);
  if (question.prompt && !chat.messages?.at(-1)?.text.includes(question.prompt)) {
    if (question.artifacts?.length) {
      ui.phoneQuestion.append(messageBody({ role: "assistant", text: question.prompt, artifacts: question.artifacts }));
    } else {
      const prompt = document.createElement("p");
      prompt.textContent = question.prompt;
      ui.phoneQuestion.append(prompt);
    }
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
  if (!question.answerPending) {
    question.options?.forEach((option, index) => addChoice(option,
      () => void sendText(option, { questionRunId: question.runId, questionId: question.questionId }), index === question.recommended));
    addChoice(question.options?.length ? "Other" : "Type an answer", () => ui.message.focus({ preventScroll: true }));
  }
  if (questionChanged) ui.composerContext.scrollTop = 0;
  if (followLatest) showLatestMessage();
}

function renderModel(model) {
  const draft = workspaceScope && composingNewChat ? newChatDraft : null;
  const available = connection === "ready" && (draft || chat?.id === activeId && chat?.canChangeModel);
  if (ui.modelsDialog.open && (!available || modelPicker?.chatId !== activeId || modelPicker?.draft !== draft)) ui.modelsDialog.close();
  model = draft ? draft.model : model;
  const label = [model?.provider, model?.model].filter(Boolean).join(" · ") || (available ? "Choose model" : "");
  const reasoning = model?.reasoning || "";
  ui.modelDetails.hidden = !label;
  ui.modelDetails.disabled = !available || chat?.status === "running" || Boolean(draft?.sending);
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
  const draft = workspaceScope && composingNewChat ? newChatDraft : null;
  const state = { chatId: activeId, draft, providers: [], provider: "", expanded: "", pending: false };
  modelPicker = state;
  ui.modelProviders.hidden = ui.modelOptions.hidden = true;
  ui.modelsStatus.textContent = "Loading models…";
  ui.modelsDialog.showModal();
  ui.modelDetails.setAttribute("aria-expanded", "true");
  const response = await request(draft ? "/chats/models" : `${chatRoute(state.chatId)}/model`).catch(() => null);
  if (modelPicker !== state || !ui.modelsDialog.open) return;
  if (response?.status !== 200) {
    ui.modelsStatus.textContent = "Could not load models. Check the connection and try again.";
    return;
  }
  state.providers = response.data.providers;
  state.selection = draft?.selection ?? response.data.selection;
  state.provider = state.selection?.provider || state.providers[0]?.id || "";
  state.expanded = state.selection?.model || "";
  renderModelOptions();
  ui.modelProviders.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

async function savePhoneModel(model, reasoningMode) {
  const state = modelPicker;
  if (!state || state.pending) return;
  if (state.draft) {
    const provider = state.providers.find(item => item.id === state.provider);
    const option = provider?.models.find(item => item.id === model);
    if (!option) return;
    state.draft.selection = { provider: provider.id, model, reasoningMode };
    state.draft.model = { provider: provider.label, model: option.label, reasoning: option.modes.find(item => item.id === reasoningMode)?.label };
    ui.modelsDialog.close();
    renderModel();
    return;
  }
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

function renderWorkspaceTitle() {
  const entry = chats.find(item => item.id === activeId);
  const title = workspaceView === "screens" ? "Screens" :
    entry ? titleOf(chat || entry) : composingNewChat ? "New chat" : workspaceScope ? "Chats" : "Phone access";
  if (ui.chatTitle.textContent !== title) ui.chatTitle.textContent = title;
}

function renderChat(forceBottom = false) {
  renderNavigation();
  renderWorkspaceTitle();
  renderPhonePermissions();
  renderAgents();
  renderChatActions();
  renderComposer();
  const count = renderMessages(forceBottom);
  ui.conversationEmpty.hidden = count > 0;
  ui.workspace.classList.toggle("is-empty", Boolean((chat || composingNewChat) && !count));
  if (count) return;

  const [heading, description] = chat || composingNewChat
    ? ["How can I help?", ""]
    : activeId
      ? ["Opening conversation", ""]
      : ["No chats available", "Enable Phone access for a chat in Convoke on your computer."];
  ui.emptyTitle.textContent = heading;
  ui.emptyDescription.textContent = description;
  ui.emptyDescription.hidden = !description;
}

function browseChats() {
  if (connection !== "ready" || ui.chatDrawer.open || ui.openChats.hidden || ui.openChats.disabled) return;
  ui.chatDrawer.showModal();
  ui.openChats.setAttribute("aria-expanded", "true");
  ui.chatDrawer.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", container: "nearest" });
  if (Date.now() - listRefreshedAt > 1200) {
    listRefreshedAt = 0;
    refresh();
  }
}

async function openChat(id) {
  if (connection !== "ready" || openingChat || newChatDraft?.sending) return;
  if (workspaceScope) {
    const currentRevision = revision;
    openingChat = id;
    renderNavigation();
    ui.chatList.setAttribute("aria-busy", "true");
    showChatListStatus("Opening chat on your computer…");
    const response = await request(`${chatRoute(id)}/open`, { method: "POST" }).catch(() => null);
    if (currentRevision !== revision) return;
    openingChat = "";
    renderNavigation();
    ui.chatList.removeAttribute("aria-busy");
    if (response?.status === 401 || response?.status === 403) {
      disconnect("expired");
      return;
    }
    if (response?.status !== 200 || response.data?.accepted !== true) {
      showChatListStatus(response?.status === 404 ? "That chat is no longer available." : "Could not open the chat. Try again.");
      if (response?.status === 404) {
        listRefreshedAt = 0;
        refresh();
      }
      return;
    }
    showChatListStatus("");
  }
  selectChat(id);
  showChatFilter(false);
  renderDrawer();
  closeDrawer();
  ui.chatTitle.focus({ preventScroll: true });
  refresh();
}

function startNewChat() {
  if (!workspaceScope || connection !== "ready" || openingChat || newChatDraft?.sending) return;
  newChatDraft ||= { projectId: "", text: "", error: "", sending: false, attempt: null };
  closeDrawer();
  selectChat("", { newChat: true });
  showChatFilter(false);
  renderDrawer();
  ui.chatTitle.focus({ preventScroll: true });
}

async function sendNewChat() {
  const draft = newChatDraft;
  if (!draft || draft.sending) return;
  const attachments = attachmentDrafts.get(draft);
  const files = attachmentFiles(draft);
  const text = draft.text.trim();
  if ((!text && !files.length)) return;
  const projectId = draft.projectId || null;
  if (draft.attempt?.projectId !== projectId || draft.attempt?.text !== text || draft.attempt?.selection !== draft.selection ||
      draft.attemptAttachmentVersion !== attachments?.version) {
    const clientMessageId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    draft.attempt = { projectId, text, clientMessageId, ...(draft.selection && { selection: draft.selection }) };
    draft.attemptAttachmentVersion = attachments?.version;
  }
  draft.sending = true;
  draft.error = "";
  renderNavigation();
  renderComposer();

  const response = await sendWithReceipt("/chats", { ...draft.attempt, ...attachmentBody(files) }, () => {
    draft.error = "Checking delivery…";
    renderComposer();
  });
  if (newChatDraft !== draft) return;
  draft.sending = false;
  draft.error = "";
  const created = response?.data?.chat;
  if (response?.status === 201 && typeof created?.id === "string" && created.id) {
    sendRevision += 1;
    attachmentDrafts.delete(draft);
    newChatDraft = null;
    if (!chats.some(item => item.id === created.id)) chats.unshift(created);
    selectChat(created.id);
    renderDrawer();
    ui.chatTitle.focus({ preventScroll: true });
    listRefreshedAt = 0;
    refresh();
    return;
  }
  if (response?.status === 401 || response?.status === 403) {
    disconnect("expired");
    return;
  }
  if (response?.status === 400 && response.data?.error === "Choose an available project or No project.") {
    draft.error = "Choose an available project or No project.";
    listRefreshedAt = 0;
    refresh();
  } else if (response?.status === 400 && response.data?.error === "This model or reasoning mode is unavailable.") {
    draft.error = "The selected model is unavailable. Choose another model.";
  } else if (response?.status === 503 && response.data?.error === "The chat’s model is unavailable. Check the provider on your desktop.") {
    draft.error = "The chat’s model is unavailable. Check its provider in Convoke on your computer.";
  } else if (response?.status === 429) {
    draft.error = "Too many requests. Wait a moment and try again.";
  } else {
    draft.error = (files.length && attachmentSendError(response)) || "Could not start the chat. Try sending again.";
  }
  renderNavigation();
  renderComposer();
}

async function sendMessage(event) {
  event.preventDefault();
  if (connection !== "ready" || ui.send.disabled) return;
  if (ui.send.dataset.action === "stop") {
    if (event.submitter === ui.send) await stopTurn();
    return;
  }
  const target = dictationTarget();
  if (target && phoneVoice.owner?.target === target && phoneVoice.state === "recording") {
    const attempt = dictationSend = { target, revision: selectionRevision,
      append: chat?.status === "running" && ui.followUpSelect.value === "queue" };
    renderComposer();
    let recognized;
    try { recognized = await phoneVoice.stop(); }
    finally {
      if (dictationSend === attempt) dictationSend = null;
      renderComposer();
    }
    if (!recognized || attempt.revision !== selectionRevision || target !== dictationTarget()) return;
  }
  if (composingNewChat) return sendNewChat();
  const question = chat?.question?.answerPending ? undefined : chat?.question;
  return sendText(drafts.get(activeId)?.trim() || "", {
    clearDraft: true, questionRunId: question?.runId, questionId: question?.questionId,
    files: attachmentFiles(leadAttachmentTarget()),
  });
}

async function sendText(text, { clearDraft = false, questionRunId, questionId, files = emptyAttachments } = {}) {
  const id = activeId;
  const target = `lead/${id}`;
  if (connection !== "ready" || !id || (!text && !files.length) || sending.has(id)) return;
  const draft = drafts.get(id);
  const followUpMode = chat?.status === "running" ? ui.followUpSelect.value : undefined;
  const attempt = Symbol();
  sending.set(id, attempt);
  notices.delete(id);
  renderComposer();

  try {
    const response = await sendWithReceipt(`${chatRoute(id)}/messages`,
      { text, followUpMode, questionRunId, questionId, ...attachmentBody(files) }, () => {
        notices.set(id, "Checking delivery…");
        renderComposer();
      });
    if (sending.get(id) !== attempt) return;
    notices.delete(id);
    if (response.status === 202 && response.data?.accepted) {
      sendRevision += 1;
      if (clearDraft && drafts.get(id) === draft) drafts.delete(id);
      if (files.length && attachmentFiles(target) === files) attachmentDrafts.delete(target);
      const result = response.data.followUpResult;
      if (result?.mode === "queue" && result.reason) notices.set(id, result.reason);
      if (questionRunId && chat?.id === id && chat.question?.runId === questionRunId && chat.question.questionId === questionId) {
        chat = { ...chat, question: result?.mode === "queue" ? { ...chat.question, answerPending: true } : undefined };
      }
      // Acceptance can arrive after a final poll. The refresh below supplies the actual run status.
    } else if (response.status === 401 || response.status === 403) {
      disconnect("expired");
    } else if (response.status === 404) {
      sendRevision += 1;
      drafts.delete(id);
      attachmentDrafts.delete(target);
      if (activeId === id) {
        chats = chats.filter(item => item.id !== id);
        selectChat(workspaceScope ? "" : chats[0]?.id || "");
        renderDrawer();
      }
    } else if (response.status === 409) {
      notices.set(id, response.data?.notDelivered ? "Message not delivered. Try again." : questionRunId ? "This question no longer needs an answer." : "Convoke could not send your message. Try again.");
    } else if (response.status === 429) {
      notices.set(id, "Too many requests. Wait a moment and try again.");
    } else if (response.status === 400 || response.status === 413) {
      notices.set(id, (files.length && attachmentSendError(response)) || "Enter a message with up to 20,000 characters.");
    } else if (response.status === 503 && response.data?.error === "The chat’s model is unavailable. Check the provider on your desktop.") {
      notices.set(id, "The chat’s model is unavailable. Check its provider in Convoke on your computer.");
    } else {
      notices.set(id, "Convoke could not send your message. Try again.");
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
  if (!entry || ui.queuedMessageDialog.open || entry.submitted) return;
  if (action === "cancel" ? !entry.steering : entry.steering || steering.has(messageId)) return;
  const editing = action === "edit";
  queuedMessageAction = { id: activeId, messageId, version: entry.version ?? 0, action, saving: false };
  ui.queuedMessageDialog.dataset.action = action;
  ui.queuedMessageTitle.textContent = editing ? "Edit queued message" : action === "cancel" ? "Cancel steering?" : "Remove queued message?";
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

ui.showChats.addEventListener("click", () => selectWorkspaceView("chats"));
ui.showScreens.addEventListener("click", () => selectWorkspaceView("screens"));
ui.screenDisplay.addEventListener("change", () => {
  if (!screenActive || ui.screenDisplay.value === screenDisplayId) return;
  screenDisplayId = ui.screenDisplay.value;
  screenRetryCount = 0;
  clearScreenFrame();
  refreshScreenControls();
  void startScreenRequest();
});
ui.screenPlayback.addEventListener("click", () => {
  screenPaused = !screenPaused;
  screenRetryCount = 0;
  if (screenPaused) clearScreenFrame();
  refreshScreenControls();
  void startScreenRequest();
});
ui.screenRetry.addEventListener("click", () => {
  screenRetryCount = 0;
  void startScreenRequest(true);
});
ui.screenFullscreen.addEventListener("click", toggleScreenExpansion);
document.addEventListener("fullscreenchange", showScreenExpansion);
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented && ui.screenViewer.hasAttribute("data-expanded")) closeScreenExpansion();
});

ui.openChats.addEventListener("click", browseChats);
ui.toggleChatFilter.addEventListener("click", () => {
  showChatFilter(ui.chatFilter.hidden);
  renderDrawer();
});
ui.chatFilter.addEventListener("input", renderDrawer);
ui.chatFilter.addEventListener("keydown", event => {
  if (event.isComposing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    showChatFilter(false);
    renderDrawer();
    ui.toggleChatFilter.focus();
  } else if (event.key === "Enter" && ui.chatFilter.value.trim()) {
    event.preventDefault();
    ui.chatList.querySelector("button[data-chat-id]")?.click();
  }
});
ui.closeChats.addEventListener("click", closeDrawer);
ui.newChat.addEventListener("click", startNewChat);
ui.chatDrawer.addEventListener("close", () => ui.openChats.setAttribute("aria-expanded", "false"));
ui.openChatActions.addEventListener("click", () => {
  if (!chat || ui.chatActionsDialog.open) return;
  ui.chatActionsDialog.style.setProperty("--chat-actions-top", `${ui.openChatActions.getBoundingClientRect().bottom + 4}px`);
  ui.chatActionsDialog.showModal();
  ui.openChatActions.setAttribute("aria-expanded", "true");
});
ui.chatActionsDialog.addEventListener("close", () => ui.openChatActions.setAttribute("aria-expanded", "false"));
ui.openRenameChat.addEventListener("click", openRenameChat);
ui.cancelRenameChat.addEventListener("click", () => ui.renameChatDialog.close());
ui.renameChatForm.addEventListener("submit", saveRenameChat);
ui.openChatFiles.addEventListener("click", () => {
  if (!chat || ui.chatFilesDialog.open) return;
  ui.chatActionsDialog.close();
  ui.chatFilesDialog.showModal();
  renderChatActions();
});
ui.closeChatFiles.addEventListener("click", () => ui.chatFilesDialog.close());
ui.openAgents.addEventListener("click", () => {
  if (connection !== "ready" || !chat || ui.agentsDialog.open) return;
  ui.chatActionsDialog.close();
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
  ui.agentsDialog.classList.remove("agents-sheet");
  ui.agentsDialog.style.removeProperty("--agent-sheet-drag");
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
function backToAgents() {
  const id = selectedAgentId;
  if (!id) return;
  selectedAgentId = "";
  renderAgents();
  [...ui.agentsList.querySelectorAll("button")].find(button => button.dataset.agentId === id)?.focus();
}

let agentDrag;
ui.agentsGrip.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0) return;
  agentDrag = { id: event.pointerId, top: event.clientY };
  ui.agentsGrip.setPointerCapture(event.pointerId);
});
ui.agentsGrip.addEventListener("pointermove", event => {
  if (event.pointerId !== agentDrag?.id) return;
  ui.agentsDialog.style.setProperty("--agent-sheet-drag", `${Math.max(0, event.clientY - agentDrag.top)}px`);
});
ui.agentsGrip.addEventListener("pointerup", event => {
  if (event.pointerId !== agentDrag?.id) return;
  const distance = event.clientY - agentDrag.top;
  agentDrag = null;
  ui.agentsDialog.style.removeProperty("--agent-sheet-drag");
  if (distance > 64) backToAgents();
});
ui.agentsGrip.addEventListener("lostpointercapture", () => {
  agentDrag = null;
  ui.agentsDialog.style.removeProperty("--agent-sheet-drag");
});
ui.agentsGrip.addEventListener("click", event => {
  if (event.detail === 0) backToAgents();
});
ui.agentsBack.addEventListener("click", backToAgents);
ui.agentMessage.addEventListener("input", () => {
  const key = workerKey();
  workerDrafts.set(key, ui.agentMessage.value);
  workerNotices.delete(key);
  renderAgentComposer(chat?.agent);
});
ui.agentComposer.addEventListener("submit", sendAgentMessage);
bindAttachmentPicker(agentAttachmentUI);

function openPhoneSecurity() {
  if (!token || ui.securityDialog.open) return;
  ui.securityDialog.showModal();
  permissionStatus.hidden = true;
  renderPhonePermissions();
  ui.openSecurity.setAttribute("aria-expanded", "true");
}

ui.openSecurity.addEventListener("click", openPhoneSecurity);
ui.openChatPermissions.addEventListener("click", () => {
  ui.chatActionsDialog.close();
  openPhoneSecurity();
});
ui.closeSecurity.addEventListener("click", () => ui.securityDialog.close());
ui.securityDialog.addEventListener("close", () => ui.openSecurity.setAttribute("aria-expanded", "false"));
ui.disconnectBrowser.addEventListener("click", () => disconnect("disconnected"));
for (const dialog of [ui.chatDrawer, ui.securityDialog, ui.agentsDialog, ui.modelsDialog, ui.chatActionsDialog, ui.renameChatDialog, ui.chatFilesDialog]) {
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
  void openChat(row.dataset.chatId);
});
watchSwipe(ui.conversation, 1, browseChats);
watchSwipe(ui.chatDrawer, -1, closeDrawer);

ui.phoneDictate.addEventListener("click", () => {
  if (ui.phoneDictate.disabled) return;
  if (phoneVoice.state !== "idle") {
    void phoneVoice.stop();
    return;
  }
  const target = dictationTarget();
  if (!target) return;
  const { value, selectionStart: start, selectionEnd: end } = ui.message;
  void phoneVoice.start({ target, token, selection: { value, start, end } });
});
ui.retryDictation.addEventListener("click", () => { if (connection === "ready") void phoneVoice.retry(); });
ui.discardDictation.addEventListener("click", () => phoneVoice.clear());

ui.message.addEventListener("input", () => {
  if (composingNewChat) {
    newChatDraft.text = ui.message.value;
    newChatDraft.error = "";
  } else {
    drafts.set(activeId, ui.message.value);
    notices.delete(activeId);
  }
  renderComposer();
});
ui.newChatProject.addEventListener("change", () => {
  if (!composingNewChat || newChatDraft.sending) return;
  newChatDraft.projectId = ui.newChatProject.value;
  newChatDraft.error = "";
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
bindAttachmentPicker(leadAttachmentUI);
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
window.addEventListener("pagehide", () => {
  phoneVoice.clear();
  if (token) disconnect("loading");
});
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
    syncScreenViewer(false);
    void phoneVoice.stop({ upload: false });
  } else if (token) {
    if (connection === "ready" && (chat?.status === "running" || Date.now() - refreshedAt > 5000)) disconnect("loading");
    syncScreenViewer(connection === "ready" && workspaceView === "screens");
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

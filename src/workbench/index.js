'use strict';

const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const { createTerminals } = require('./terminal');
const { createBrowsers } = require('./browser');

function createWorkbench({ dataDir, resolveCwd, onChange, getParentWindow, getGitPreferences = () => ({}) }) {
  const pending = new Map();
  let disposed = false;
  function notify(conversationId, type) {
    if (!onChange || disposed) return;
    const key = JSON.stringify([conversationId, type]);
    if (pending.has(key)) return;
    pending.set(key, setTimeout(() => {
      pending.delete(key);
      if (!disposed) onChange({ conversationId, type });
    }, type === 'terminal' ? 12 : 65));
  }
  const terminals = createTerminals(notify);
  let browsers;
  function id(options) {
    if (disposed) throw new Error('Workspace tools have closed.');
    const value = options?.conversationId;
    if (typeof value !== 'string' || !value || value.length > 256) throw new Error('Select a conversation first.');
    return value;
  }
  async function cwd(options) {
    const resolved = await resolveCwd(id(options));
    if (!resolved || !path.isAbsolute(resolved)) throw new Error('Select a workspace folder.');
    const directory = fs.realpathSync.native(resolved);
    if (!fs.statSync(directory).isDirectory()) throw new Error('The workspace folder is unavailable.');
    if (disposed) throw new Error('Workspace tools have closed.');
    return directory;
  }
  function browser() {
    if (!browsers) browsers = createBrowsers(notify, getParentWindow);
    return browsers;
  }
  return {
    gitStatus: async options => {
      const preferences = getGitPreferences();
      return { ...await git.status(await cwd(options), preferences), preferences };
    },
    gitDiff: async options => git.diff(await cwd(options), options),
    createWorktree: async options => git.createWorktree(await cwd(options), path.resolve(dataDir), options, getGitPreferences()),
    pullRequest: async options => git.pullRequest(await cwd(options), options, getGitPreferences()),
    mergeBranch: async options => git.mergeBranch(await cwd(options), options, getGitPreferences()),
    pushBranch: async options => git.pushBranch(await cwd(options), options, getGitPreferences()),
    toolsState(options) {
      const conversationId = id(options);
      return { terminals: terminals.list(conversationId), browserTabs: browsers?.list(conversationId) ?? [] };
    },
    terminalOpen: async options => terminals.open(id(options), await cwd(options), options),
    nativeProviderTerminal(conversationId, spec) {
      if (terminals.hasNativeSession(conversationId, spec.key)) throw new Error('This provider session is already open in Terminals.');
      const folder = fs.realpathSync.native(spec.cwd);
      if (!fs.statSync(folder).isDirectory()) throw new Error('The provider session folder is unavailable.');
      return terminals.open(id({ conversationId }), folder, { title: spec.title, interactive: true, cols: 100, rows: 28 }, spec);
    },
    hasNativeTerminal: terminals.hasNativeSession,
    terminalRename: options => terminals.rename(id(options), options.id, options.title),
    terminalRead: options => terminals.read(id(options), options.id, options.offset),
    terminalInput: options => terminals.input(id(options), options.id, options.data),
    terminalResize: options => terminals.resize(id(options), options.id, options),
    terminalRun: options => terminals.run(id(options), options.id, options.command),
    terminalStop: options => terminals.stop(id(options), options.id),
    terminalClose: options => terminals.close(id(options), options.id),
    async browserOpen(options) {
      await cwd(options);
      options.signal?.throwIfAborted();
      return browser().open(id(options), options.url);
    },
    browserInteract: options => browser().interact(id(options), options),
    browserFocus: options => browser().focus(id(options), options.id),
    browserClose: options => browser().close(id(options), options.id),
    browserNavigate: options => browser().navigate(id(options), options.id, options),
    browserViewport(options) {
      if (options?.bounds) browser().setViewport(id(options), options.bounds);
      else browsers?.setViewport(null);
    },
    refreshBrowserViewport() { browsers?.refreshViewport(); },
    async disposeConversation(conversationId) {
      browsers?.disposeConversation(conversationId);
      await Promise.all(terminals.list(conversationId).map(term => terminals.close(conversationId, term.id)));
    },
    async dispose() {
      disposed = true;
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      browsers?.dispose();
      await terminals.dispose();
    },
  };
}

module.exports = { createWorkbench };

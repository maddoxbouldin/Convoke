'use strict';

const skillDirectory = {
  type: 'function', name: 'list_codex_skills',
  description: 'Discover enabled Codex skills for the current project and profile. Filter by name or purpose. Load the selected SKILL.md before using it.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
};

function createCodexSkills(call, cwd, signal, features) {
  // A private stdio server initially sees only local skills. Listing plugins
  // first also materializes enabled remote skills. Do not block ordinary chat
  // startup on a remote marketplace refresh.
  const warm = features?.plugins !== false && features?.remote_plugin !== false
    ? call('plugin/list', { cwds: [cwd], forceRefetch: false }, 4000).catch(() => null) : null;
  let pending;
  async function list() {
    await warm;
    signal?.throwIfAborted();
    pending ??= call('skills/list', { cwds: [cwd] }, 5000).finally(() => { pending = null; });
    const { data } = await pending;
    return (data?.[0]?.skills ?? []).filter(skill => skill.enabled === true && skill.name && skill.path);
  }
  async function search({ query = '' } = {}) {
    if (typeof query !== 'string') throw new Error('Provide a skill name or search text.');
    const term = query.trim().toLowerCase();
    const entries = (await list()).filter(skill => [skill.name, skill.description].some(field => field?.toLowerCase().includes(term)));
    return JSON.stringify(entries.map(({ name, description, path }) => ({ name, description: description?.slice(0, 300), path })));
  }
  async function mentions(text) {
    // Match the actual user message, never historical text, filenames or tool output.
    const names = [...(text || '').matchAll(/(?:^|[\s[(])\$([a-z][\w-]*(?::[\w-]+)?)/gi)].map(m => m[1].toLowerCase());
    if (!names.length) return [];
    let entries;
    try { entries = await list(); }
    catch { signal?.throwIfAborted(); return []; } // Keep the original text on older servers.
    const selected = new Map();
    for (const name of new Set(names)) {
      const exact = entries.filter(skill => skill.name.toLowerCase() === name);
      const matches = exact.length ? exact : entries.filter(skill => skill.name.toLowerCase().endsWith(':' + name));
      if (matches.length !== 1) continue;
      const skill = matches[0];
      selected.set(skill.path, { type: 'skill', name: skill.name, path: skill.path });
    }
    return [...selected.values()];
  }
  return { list, search, mentions };
}

module.exports = { skillDirectory, createCodexSkills };

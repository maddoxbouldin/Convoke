'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { hasReference } = require('../renderer/markdown');

const soundFiles = {
  type: 'function', name: 'sound_files',
  description: 'Wait for Convoke to save completed native Sound results from this turn. Returns local file paths, not download URLs.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

// Accept only the native Sound resource format. Never send a signed URL to
// a shell, the model, the event archive, or an error message.
async function saveResource(link, folder, signal, download) {
  const { name, size, mimeType } = link;
  const wav = mimeType === 'audio/wav';
  const url = link._meta?.['openai/downloadUrl'];
  if ((!wav && mimeType !== 'application/octet-stream') ||
      !Number.isSafeInteger(size) || size <= 0 || size > (wav ? 116000000 : 10485760) ||
      typeof name !== 'string' || !/^(?:sound|music)-\d{1,3}(?:\.\d{1,2})?s-[0-9a-f]{12}\.(?:wav|dat|latents)$/.test(name) ||
      wav !== name.endsWith('.wav') || typeof url !== 'string' || !/^https:\/\/sdmnt[a-z0-9]+\.oaiusercontent\.com\//.test(url)) {
    throw new Error('Unexpected Sound resource.');
  }
  const target = path.join(await folder(), name.replace(/\.latents$/, '.dat'));
  const timeout = AbortSignal.timeout(60000);
  const response = await download(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status !== 200 || !response.body) throw new Error('Sound download failed.');
  const file = await fs.open(target, 'wx', 0o600);
  try {
    let remaining = size;
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        remaining -= chunk.length;
        if (remaining < 0) throw new Error('Oversized Sound file.');
        yield chunk;
      }
      if (remaining) throw new Error('Incomplete Sound file.');
    }, file.createWriteStream());
    return target;
  } catch (error) {
    await file.close().catch(() => {});
    await fs.unlink(target).catch(() => {});
    throw error;
  }
}

function createSoundFiles({ privateCwd, signal, onEvent }, download = fetch) {
  const files = new Map();
  const completed = new Set();
  let directory;
  const folder = () => directory ??= fs.mkdtemp(path.join(privateCwd, 'Sound-'));
  function observe(item, done) {
    if (item?.type !== 'mcpToolCall' || item.server !== 'codex_apps' || !item.id || completed.has(item.id) ||
        !['sound.generate_audio', 'sound.extend_audio', 'sound.get_audio_result'].includes(item.tool)) return;
    if (done) completed.add(item.id);
    onEvent({ type: 'mcp_tool_activity', activityId: 'sound/' + item.id, server: 'Sound', tool: item.tool,
      status: !done ? 'running' : item.status === 'completed' ? 'completed' : 'failed' });
    if (!done || item.status !== 'completed') return;
    for (const link of item.result?.content ?? []) {
      if (link?.type !== 'resource_link' || typeof link.uri !== 'string' || !link.uri.startsWith('sediment://') ||
          files.has(link.uri)) continue;
      files.set(link.uri, saveResource(link, folder, signal, download).catch(() => null));
    }
  }
  async function saved() {
    const results = await Promise.all(files.values());
    return { paths: results.filter(Boolean), failed: results.includes(null) };
  }
  async function links(answer) {
    const { paths, failed } = await saved();
    const result = [];
    for (const file of paths) {
      if (!file.endsWith('.wav')) continue;
      const target = file.replaceAll('\\', '/');
      if (!hasReference(answer, file) && !hasReference(answer, target)) result.push('[Download WAV](<' + target + '>)');
    }
    if (failed) result.push('Convoke could not save all Sound files. Retrieve the original clip from Sound history.');
    return result;
  }
  return { observe, saved, links };
}

module.exports = { createSoundFiles, soundFiles };

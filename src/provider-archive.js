const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');

function logIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) {
    throw new Error('The session ID is invalid.');
  }
  return value;
}

function archiveProviders({ providers, sessionRoot }) {
  const active = new Set();

  async function recordCall(options) {
    const { provider, model, reasoningMode, serviceTier, prompt, cwd, onEvent, sessionInfo } = options;
    const { conversationId, runId, callId, phase, agentId, agentLabel } = sessionInfo;
    const directory = path.join(sessionRoot(provider, cwd), logIdentifier(conversationId), logIdentifier(runId));
    let log;
    try {
      await files.mkdir(directory, { recursive: true });
      log = await files.open(path.join(directory, logIdentifier(callId) + '.jsonl'), 'wx');
    } catch (cause) {
      throw new Error('Convoke could not create its ' + provider + ' session log in ' + directory + '.', { cause });
    }

    function record(type, fields) {
      return JSON.stringify({ type, at: new Date().toISOString(), ...fields }) + '\n';
    }

    try {
      await log.writeFile(record('session_started', {
        version: 1, provider, model, reasoningMode, serviceTier, conversationId, runId, callId, phase, agentId, agentLabel, cwd, prompt,
      }), 'utf8');
      let acceptingEvents = true;
      let finish;
      try {
        const result = await providers.run({
          ...options,
          onEvent(event) {
            // Late tool events can arrive as the file is being finalized.
            if (!acceptingEvents) return;
            fs.writeFileSync(log.fd, record('provider_event', { event }), 'utf8');
            onEvent?.(event);
          },
        });
        finish = { status: options.signal?.aborted ? 'cancelled' : 'completed', text: result.text, usage: result.usage };
        return result;
      } catch (error) {
        finish = {
          status: options.signal?.aborted ? 'cancelled' : 'failed',
          error: error.message, usage: error.usage,
        };
        throw error;
      } finally {
        acceptingEvents = false;
        await log.writeFile(record('session_finished', finish), 'utf8');
      }
    } finally {
      try {
        await log.sync();
      } finally {
        await log.close();
      }
    }
  }

  function run(options) {
    const job = recordCall(options);
    active.add(job);
    const release = () => active.delete(job);
    job.then(release, release);
    return job;
  }

  async function close() {
    if (!active.size) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...active]),
        new Promise(resolve => { timer = setTimeout(resolve, 2800); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { list: providers.list, usage: providers.usage, forkCodex: providers.forkCodex,
    refreshClaudeCatalog: providers.refreshClaudeCatalog, run, close };
}

module.exports = { archiveProviders };

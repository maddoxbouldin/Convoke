const files = require('node:fs/promises');
const path = require('node:path');

const eventFlushDelay = 20;
const eventBatchLimit = 64 * 1024;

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
        ...(['claude', 'codex'].includes(provider) && { historyRequest: options.nativeSession ? 'linked' :
          options.logNativeUsage === true ? 'usage' : 'ephemeral' }),
      }), 'utf8');
      let acceptingEvents = true;
      let finish;
      let nativeUsage;
      const reportedModels = new Set();
      function captureNative(event) {
        if (!event?.sessionId || !['claude', 'codex'].includes(provider)) return;
        if (provider === 'codex' && !event.turnId) return;
        nativeUsage = { sessionId: event.sessionId, ...(event.turnId && { turnId: event.turnId }) };
      }
      let pendingLines = [];
      let pendingLength = 0;
      let flushTimer;
      let writing;
      let writeError;

      function flushEvents() {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        if (!pendingLines.length || writing || writeError) return;
        const output = pendingLines.join('');
        pendingLines = [];
        pendingLength = 0;
        writing = log.writeFile(output, 'utf8').catch(error => { writeError = error; }).finally(() => {
          writing = undefined;
          if (acceptingEvents) flushEvents();
        });
      }

      try {
        const result = await providers.run({
          ...options,
          onEvent(event) {
            // Late tool events can arrive as the file is being finalized.
            if (!acceptingEvents) return;
            if (writeError) throw writeError;
            if (provider === 'claude' && event.type === 'status' && event.resolvedModel) {
              reportedModels.add(event.resolvedModel);
            }
            if (['native_usage_session', 'native_session', 'native_turn_started'].includes(event.type)) captureNative(event);
            const line = record('provider_event', { event });
            pendingLines.push(line);
            pendingLength += line.length;
            if (pendingLength >= eventBatchLimit) flushEvents();
            else if (!writing) flushTimer ??= setTimeout(flushEvents, eventFlushDelay);
            onEvent?.(event);
          },
        });
        captureNative(result.nativeUsage);
        finish = { status: options.signal?.aborted ? 'cancelled' : 'completed', text: result.text, usage: result.usage };
        return result;
      } catch (error) {
        captureNative(error.nativeUsage);
        finish = {
          status: options.signal?.aborted ? 'cancelled' : 'failed',
          error: error.message, usage: error.usage,
        };
        throw error;
      } finally {
        acceptingEvents = false;
        clearTimeout(flushTimer);
        await writing;
        if (writeError) throw writeError;
        // Keep the archive available to Convoke. Only provider history is a Tokscale input.
        if (nativeUsage) Object.assign(finish, { nativeUsage, usageSource: 'native' });
        if (reportedModels.size === 1) finish.resolvedModel = reportedModels.values().next().value;
        pendingLines.push(record('session_finished', finish));
        await log.writeFile(pendingLines.join(''), 'utf8');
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

  return { list: providers.list, usage: providers.usage, forkCodex: providers.forkCodex, listCodexSkills: providers.listCodexSkills,
    refreshNativeCatalog: providers.refreshNativeCatalog, run, close };
}

module.exports = { archiveProviders };

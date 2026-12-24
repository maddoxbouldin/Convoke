'use strict';

// Local, offline reconciliation only. Never add synthesized transcripts to a provider's scan path.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { providerSessionRoot } = require('../src/providers/session-paths');
const { nativeIdPattern } = require('../src/native-conversations');

async function directories(root) {
  try {
    return (await fs.readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.isSymbolicLink());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function parseArchive(bytes, provider, conversation, run, callId) {
  const lines = bytes.toString('utf8').trimEnd().split('\n');
  const start = JSON.parse(lines[0]);
  if (start.type !== 'session_started' || start.version !== 1 || start.provider !== provider ||
      start.conversationId !== conversation || start.runId !== run || start.callId !== callId ||
      !nativeIdPattern.test(callId) || !start.agentId) return { skip: 'invalid' };
  if (!['coordination','worker'].includes(start.phase) ||
      (start.phase === 'coordination') !== (start.agentId === 'lead')) return { skip: 'otherPhase' };
  const end = JSON.parse(lines.at(-1));
  if (end.type !== 'session_finished') return { skip: 'unfinished' };
  if (start.historyRequest || end.nativeUsage || end.usageSource) return { skip: 'trackedOrNew' };
  const reportedModels = new Set();
  for (let i = 1; i < lines.length - 1; i++) {
    const record = JSON.parse(lines[i]);
    if (record.type !== 'provider_event' || !record.event) return { skip: 'invalid' };
    if (/^native_/.test(record.event.type) || record.event.nativeUsage) return { skip: 'trackedOrNew' };
    if (provider === 'claude' && record.event.type === 'status') {
      // Older Convoke builds only included Claude Code's init model in this status.
      const model = record.event.resolvedModel || /^Connected to (claude-[a-z0-9.-]+-\d[\w.-]*)\.$/i.exec(record.event.text)?.[1];
      if (model) reportedModels.add(model);
    }
  }
  if (reportedModels.size > 1) return { skip: 'conflictingModels' };
  const u = end.usage;
  if (!u || u.estimatedTokens || !Number.isSafeInteger(u.totalTokens) || u.totalTokens <= 0 ||
      u.inputTokens + u.outputTokens !== u.totalTokens) return { skip: 'noExactUsage' };
  const cacheReadTokens = u.cachedInputTokens ?? 0, cacheCreationTokens = u.cacheCreationInputTokens ?? 0;
  // Both adapters include cached input in inputTokens. Reasoning is already in output.
  const inputTokens = u.inputTokens - cacheReadTokens - cacheCreationTokens;
  const counts = {inputTokens, outputTokens: u.outputTokens, cacheReadTokens, cacheCreationTokens};
  if (Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 0) ||
      !Number.isFinite(Date.parse(end.at))) return { skip: 'invalid' };
  return { provider, callId, phase: start.phase, model: start.model, at: end.at,
    ...(reportedModels.size && { resolvedModel: reportedModels.values().next().value }),
    archiveSha256: createHash('sha256').update(bytes).digest('hex'), counts, totalTokens: u.totalTokens,
    ...(Number.isFinite(u.reportedCostUsd) && u.reportedCostUsd >= 0 && {reportedCostUsd:u.reportedCostUsd}) };
}

async function audit(roots = ['claude', 'codex'].map(provider => ({provider, root:providerSessionRoot(provider)}))) {
  const calls = new Map(), conflicts = new Set(), skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };
  for (const {provider,root} of roots) {
    for (const chat of await directories(root)) {
      const parent = path.join(root,chat.name);
      for (const run of await directories(parent)) {
        const dir = path.join(parent,run.name);
        for (const file of await fs.readdir(dir, {withFileTypes:true})) {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
          const callId = file.name.slice(0,-6), key = provider + ':' + callId;
          const filename = path.join(dir,file.name);
          let candidate;
          try {
            if ((await fs.stat(filename)).size > 64 * 1024 * 1024) candidate = {skip:'oversize'};
            else candidate = parseArchive(await fs.readFile(filename),provider,chat.name,run.name,callId);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            candidate = {skip:'invalid'};
          }
          if (candidate.skip) {
            conflicts.add(key);
            skip(candidate.skip);
          } else if (calls.has(key)) {
            if (calls.get(key).archiveSha256 !== candidate.archiveSha256) conflicts.add(key);
            skip('duplicate');
          } else calls.set(key,candidate);
        }
      }
    }
  }
  for (const key of conflicts) if (calls.delete(key)) skip('conflictingRecord');
  return { skipped, candidates: [...calls.values()].sort((a,b) => a.callId.localeCompare(b.callId)) };
}

// Only an independent reconciliation ledger can establish non-credit. The audit itself
// is never evidence. Require an exact archive match and reject contradictory receipts.
function prepare(candidates, evidence) {
  if (evidence?.format !== 'Convoke reconciliation v1' || !Array.isArray(evidence.records))
    throw Error('Expected an independent per-call reconciliation ledger.');
  const receipts = new Map();
  for (const record of evidence.records) {
    const key = record.provider + ':' + record.callId;
    receipts.set(key,receipts.has(key) ? null : record);
  }
  const rows = [], exported = new Set();
  for (const call of candidates) {
    const key = call.provider + ':' + call.callId;
    const proof = receipts.get(key);
    if (!proof || proof.archiveSha256 !== call.archiveSha256 || proof.totalTokens !== call.totalTokens ||
        proof.disposition !== 'never-counted' || proof.persistence !== 'ephemeral' ||
        ![proof.exclusionReference, proof.persistenceReference].every(ref => typeof ref === 'string' && ref.trim()) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(proof.day) || !Number.isFinite(Date.parse(proof.day)) ||
        new Date(proof.day).toISOString().slice(0,10) !== proof.day ||
        Date.parse(call.at) < Date.parse(proof.day) - 14 * 3600000 ||
        Date.parse(call.at) >= Date.parse(proof.day) + 36 * 3600000 ||
        typeof proof.resolvedModel !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(proof.resolvedModel) ||
        (call.provider === 'claude' && (!/^claude-[a-z0-9.-]+-\d/i.test(proof.resolvedModel) ||
          (call.resolvedModel && proof.resolvedModel !== call.resolvedModel))) ||
        exported.has(key)) continue;
    exported.add(key);
    const cost = call.reportedCostUsd;
    rows.push({date:proof.day,source:call.provider,...call.counts,modelsUsed:[proof.resolvedModel],
      ...(cost !== undefined && {totalCost:String(cost)}),
      modelBreakdowns:[{modelName:proof.resolvedModel,...call.counts,...(cost !== undefined && {cost})}]});
  }
  return { dailyAggregates: rows };
}

async function main() {
  const [ledger,output,...rest] = process.argv.slice(2);
  if (rest.length || !!ledger !== !!output) throw Error('Usage: node scripts/audit-native-usage.cjs [ledger.json new-output.json]');
  const {skipped,candidates} = await audit();
  if (!ledger) {
    console.log(JSON.stringify({skipped, candidates},null,2));
    return;
  }
  const data = prepare(candidates,JSON.parse(await fs.readFile(ledger,'utf8')));
  if (!data.dailyAggregates.length) throw Error('No independently verified uncounted calls. No export written.');
  await fs.writeFile(output, JSON.stringify(data),{flag:'wx',mode:0o600});
  console.log('Prepared ' + data.dailyAggregates.length + ' calls for review. Nothing uploaded.');
}

if (require.main === module) main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports = { audit, prepare };

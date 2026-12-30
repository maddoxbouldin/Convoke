'use strict';

// Lets an agent see what is left on each connected provider before it spends it.
const usageToolName = 'check_provider_usage';
const usageTool = {
  type: 'function', name: usageToolName,
  description: 'Check how much usage is left on every provider connected to Convoke: subscription windows with the percentage remaining and reset times, and account balances where a provider reports them. Use it when asked about limits, and before choosing models for sub-agents or starting a large piece of work.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

// Only what an agent needs; account details stay out of the conversation.
function usageReport(rows, names = {}) {
  return { checkedAt: new Date().toISOString(), providers: rows.map(row => ({
    provider: names[row.id] || row.id,
    id: row.id,
    status: row.status,
    ...(row.windows?.length && { windows: row.windows.map(({ label, remainingPercent, resetAt }) =>
      ({ window: label, remainingPercent, ...(resetAt && { resetsAt: resetAt }) })) }),
    ...(row.balance && { balances: (row.balances ?? [row.balance]).map(({ label, remaining, currency, kind }) =>
      ({ label: label || (kind === 'credits' ? 'Credits' : 'Account balance'), remaining, ...(currency && { currency }) })) }),
    ...(row.status !== 'ready' && row.message && { note: row.message }),
  })) };
}

// Joins an existing tool set. A turn with no tools stays a plain reply.
function withUsageTool(mcp, check, signal) {
  if (!check || !mcp?.tools?.length) return mcp;
  return {
    ...mcp,
    tools: [usageTool, ...mcp.tools],
    async execute(name, input, callSignal) {
      if (name !== usageToolName) {
        if (mcp.tools.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      signal?.throwIfAborted();
      callSignal?.throwIfAborted();
      const report = await check();
      signal?.throwIfAborted();
      return JSON.stringify(report);
    },
  };
}

module.exports = { usageToolName, usageReport, withUsageTool };

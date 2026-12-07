'use strict';

const questionToolName = 'ask_user_question';
const questionTool = {
  type: 'function', name: questionToolName,
  description: 'End this turn and ask one question when all remaining work depends on the answer. Include two or three distinct choices and the zero-based index of your recommendation. Convoke also offers a custom answer. The answer starts a new turn.',
  inputSchema: { type: 'object', properties: {
    question: { type: 'string', minLength: 1, maxLength: 1500 },
    options: { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 160 } },
    recommended: { type: 'integer', minimum: 0, maximum: 2 },
  }, required: ['question', 'options'], additionalProperties: false },
};

function normalizeQuestion(data) {
  const prompt = typeof data?.question === 'string' && data.question.trim();
  if (!prompt || prompt.length > 1500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) return null;
  if (!Array.isArray(data.options) || data.options.length < 2 || data.options.length > 3) return { prompt };
  const options = data.options.map(value => typeof value === 'string' ? value.trim() : '');
  if (options.some(value => !value || value.length > 160 || /[\x00-\x1f\x7f]/.test(value)) ||
      new Set(options.map(value => value.toLowerCase())).size !== options.length) return { prompt };
  const recommended = Number.isInteger(data.recommended) && data.recommended >= 0 && data.recommended < options.length ? data.recommended : 0;
  return { prompt, options, recommended };
}

function withUserQuestionTool(mcp, requestQuestion, signal) {
  if (!requestQuestion) return mcp;
  return {
    ...mcp,
    tools: [questionTool, ...(mcp?.tools ?? [])],
    async execute(name, input, callSignal) {
      if (name !== questionTool.name) {
        if (mcp?.tools?.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const question = normalizeQuestion(input);
      if (!question?.options) throw new Error('Enter a question and two or three distinct answer choices.');
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      await requestQuestion(question, active);
      active.throwIfAborted();
      return JSON.stringify({ status: 'waiting_for_input' });
    },
  };
}

module.exports = { normalizeQuestion, questionToolName, withUserQuestionTool };

'use strict';

const questionToolName = 'ask_user_question';
const questionTool = {
  type: 'function', name: questionToolName,
  description: 'Show the user a question immediately. For visual feedback, save the image in the workspace and include ![Preview](<relative/path.png>) in the question. For a choice, include two or three distinct options and the zero-based index of your recommendation. For an open-ended question, omit options. Set blocking to false if you have independent work to continue. When all remaining work needs the answer, set blocking to true to end the turn.',
  inputSchema: { type: 'object', properties: {
    question: { type: 'string', minLength: 1, maxLength: 1500 },
    options: { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 160 } },
    recommended: { type: 'integer', minimum: 0, maximum: 2 },
    blocking: { type: 'boolean', description: 'True when all remaining work depends on the answer. Defaults to true.' },
  }, required: ['question'], additionalProperties: false },
};

function normalizeQuestion(data, defaultRecommendation = 0) {
  const prompt = typeof data?.question === 'string' && data.question.trim();
  if (!prompt || prompt.length > 1500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) return null;
  if (!Array.isArray(data.options) || data.options.length < 2 || data.options.length > 3) return { prompt };
  const options = data.options.map(value => typeof value === 'string' ? value.trim() : '');
  if (options.some(value => !value || value.length > 160 || /[\x00-\x1f\x7f]/.test(value)) ||
      new Set(options.map(value => value.toLowerCase())).size !== options.length) return { prompt };
  const recommended = Number.isInteger(data.recommended) && data.recommended >= 0 && data.recommended < options.length
    ? data.recommended : defaultRecommendation;
  return { prompt, options, ...(recommended !== null && { recommended }) };
}

const directRequests = [
  /^which\b[^?\n]*(?:should (?:I|we)|do you|would you prefer)\b/i,
  /^which (?:file|project|folder|directory|version|option|branch|draft|preview|account|environment)(?:\s+name)?\?$/i,
  /^what\b[^?\n]*(?:should (?:I|we)|do you (?:want|prefer)|would you prefer)\b/i,
  /^(?:can|could|would) you (?:confirm|clarify|provide|share|specify|choose|select|tell me)\b/i,
  /^(?:(?:can|may|should) I|do you (?:want me to|prefer)|how would you like (?:me|us) to)\b/i,
];

function questionFromReply(text, explicit = false) {
  if (typeof text !== 'string') return null;
  let body = text.trim();
  const choices = [];
  // Work backwards from a trailing Markdown list, allowing loose as well as tight lists.
  const lines = body.split(/\r?\n/);
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (!line) { end--; continue; }
    const option = /^(?:[-*+]\s+|\d+[.)]\s+)(.+)$/.exec(line);
    if (!option) break;
    choices.push(option[1].trim());
    end--;
  }
  if (choices.length) body = lines.slice(0, end).join('\n').trim();
  const paragraph = body.split(/\n\s*\n/).at(-1).trim();
  const last = paragraph.split(/(?<=[.!])\s+/).at(-1).trim();
  // Only infer a request for information from a standalone, directly addressed question.
  // Examples, quoted questions, code, and optional offers belong in the transcript.
  if (!explicit && (/^(?:>|[-*+]\s|\d+\.\s)/.test(paragraph) ||
      !/^[^?\n]{1,1499}\?$/.test(last) || !directRequests.some(pattern => pattern.test(last)) ||
      /(?:^|\n)\s*(?:`{3,}|~{3,})/.test(body) || /:\s*\n\s*\n[^\n]+$/.test(body))) return null;
  const prompt = explicit && !last.endsWith('?') ? body.split(/\r?\n/).findLast(line => line.trim().endsWith('?')) || paragraph : last;
  return normalizeQuestion({ question: prompt, options: choices.reverse() }, null);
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
      if (!question || (input.options !== undefined && !question.options)) throw new Error('Enter a question. If supplying choices, include two or three distinct answers.');
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const blocking = input.blocking !== false;
      await requestQuestion(blocking ? question : { ...question, blocking: false }, active);
      active.throwIfAborted();
      return JSON.stringify(blocking ? { status: 'waiting_for_input' } : { status: 'question_pending',
        message: 'The question is visible. Continue independent work. When blocked, summarize progress and finish this turn. Convoke keeps the question available.' });
    },
  };
}

module.exports = { normalizeQuestion, questionFromReply, questionToolName, withUserQuestionTool };

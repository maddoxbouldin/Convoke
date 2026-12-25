'use strict';

const agent = '(?:sub[- ]?agents?|agents?|workers?|the team|your team)';
const qualifiers = '(?:(?:a|an|the|my|your|our|another|one|two|three|four|five|six|seven|eight|nine|ten|some|several|any|each|both|fresh|new|extra|more|same|earlier|previous|configured|separate|independent|different|additional|few|\\d+)\\s+)*';
// A direct grant may arrive as a live steer after the lead has already started.
const permission = new RegExp('^(?:if (?:needed|necessary|helpful|useful)[, ]+|when needed[, ]+)?' +
  '(?:(?:you (?:can|may|are free to|have permission to)|you[’\']re free to|feel free to)\\s+)?' +
  '(?:use|launch|dispatch|spawn|add|bring in)\\s+' + qualifiers + '(?:sub[- ]?agents?|workers?)\\b', 'i');
const delegate = new RegExp('^(?:(?:spawn|start|launch|create|use|ask|have|consult|dispatch|bring in|involve|call in|reuse|resume|re-?run)\\s+' +
  qualifiers + agent + '\\b|delegate\\s+(?:this|it|the (?:task|work|request)|(?:a |one )?part|some of|to)\\b|' +
  '(?:split|divide|parallelize)\\b[^.!?]*?\\b(?:among|between|across|with)\\s+' + qualifiers + agent + '\\b)', 'i');
const solo = new RegExp('^(?:(?:don[’\']t|do not|never)\\s+(?:delegate\\b|(?:spawn|start|launch|create|add|use|ask|have|consult|dispatch|involve)\\s+' +
  qualifiers + agent + '\\b)|(?:no|without)\\s+' + agent + '\\b|' +
  '(?:handle|do|complete) (?:this|it|the (?:task|work)) (?:yourself|on your own)\\b|(?:keep|leave) (?:this|it|the (?:task|work)) with (?:the lead|you)\\b)', 'i');

// Model assignments are often phrased as a follow-up instead of "spawn a worker".
// Match a directive, a worker noun and a model selection, never a bare mention.
const modelAssignment = /^(?:make sure|ensure|set|put|switch|move|run|assign|have)\s+(?!(?:no|not|none)\b)(?:[\w-]+\s+){0,6}(?:sub[- ]?agents?|workers?|agents?)\b[^.!?\n]{0,80}?\b(?:use|using|on|to|with)\s+(?:the\s+)?(?:[\w.-]*\d+\.\d+|[\w.-]+(?:\s+[\w.-]+){0,3}\s+(?:low|medium|high|xhigh|max|ultra)\b|[\w.-]+\s+(?:model|reasoning)\b)/i;
const scopedFollowUp = /^(?:so\s+)?you can (?:still )?(?:dispatch|launch|start|use)\s+(?:new |more |additional )?(?:sub[- ]?agents?|workers?)\s+(?:for|to|on)\s+\S/i;
const roleRequest = /^(?:spawn|start|launch|create|use|ask|have|dispatch|bring in|assign)\s+(?!(?:no|not|none|zero)\b)(?:[\w-]+\s+){1,5}(?:sub[- ]?agents?|workers?)\b/i;

function delegationDirective(part) {
  if (delegate.test(part)) return true;
  if (/\b(?:not|never|without|no|none|zero|about|why|how|don['’]t|shouldn['’]t|aren['’]t)\b/i.test(part)) return false;
  if (permission.test(part) || modelAssignment.test(part) || scopedFollowUp.test(part)) return true;
  const role = roleRequest.exec(part)?.[0];
  return Boolean(role && !/\b(?:for|to|of|from|with|the same|existing)\b/i.test(role));
}

function instructions(text) {
  return text.replace(/^[ \t]*(`{3,}|~{3,}).*(?:\r?\n[\s\S]*?(?:^[ \t]*\1[ \t]*\r?$|$(?![\s\S]))|$)/gm, '')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/`[^`\r\n]*`/g, '')
    .split(/[.!?]\s+|[\r\n]+/)
    .map(part => part.trim().replace(/^(?:(?:[-*]|\d+[.)])\s+|(?:please|now|also|let's)\s+|(?:can|could|would|will) you\s+(?:still\s+)?|(?:I want|I['’]d like) you to\s+)+/i, ''))
    // Recognize a separate instruction after "use PC Control and ...".
    // Keep quoted examples and descriptions of what is on screen out of grants.
    .flatMap(part => /^(?:(?:use|start|using) (?:the |your )?)?(?:pc control|computer use)\b/i.test(part) && !/["“”]/.test(part)
      ? part.split(/(?:,\s*|\s+)(?:and|but|then)\s+(?:then\s+)?(?:also\s+)?(?=(?:ask|use|launch|start|spawn|dispatch|have|reuse|delegate|do not|don['’]t|no|never)\b)/i)
      : [part]);
}

function requestsSolo(text) {
  return instructions(text).some(part => solo.test(part));
}

function requestsDelegation(text, priorWorkers) {
  return instructions(text).some(part => {
    if (delegationDirective(part)) return true;
    if (!priorWorkers.length) return false;
    const named = /^(?:ask|have|consult|reuse|resume|re-?run) (?:the )?(.+?)[.!?]*$/i.exec(part)?.[1].toLowerCase();
    const same = /^(?:finish|continue|resume|review|verify|check|complete)\b.+\b(?:with|using) the same ([\w-]+)\b/i.exec(part)?.[1].toLowerCase();
    return priorWorkers.some(({ label }) => {
      const name = label?.trim().toLowerCase();
      return name && (named === name || named?.startsWith(name + ' ') || same === name.split(/\s+/).at(-1));
    });
  });
}

const extraWorker = /\b(?:another|additional|extra|new|fresh|more)\s+(?:[\w-]+\s+){0,2}(?:sub[- ]?agents?|agents?|workers?)\b/i;

function requestsExtraWorker(text) {
  return instructions(text).some(part => delegationDirective(part) && extraWorker.test(part));
}

const numberedWorkers = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:new|additional|more|extra|fresh)\s+)?(?:[a-z-]+\s+){0,3}(?:sub[- ]?agents?|agents?|workers?)\b/i;
const singleWorker = /\b(?:a|an|another)\s+(?:[a-z-]+\s+){0,2}(?:sub[- ]?agent|agent|worker)\b/i;

// An implied default (e.g. a pair for an unnumbered model assignment) isn't
// a user limit. Full access still respects explicit counts and reuse requests.
function workerCreationLimit(text) {
  const parts = instructions(text);
  if (parts.some(part => /^(?:reuse|resume|re-?run|(?:only )?use)\b.*\b(?:existing|same|previous|configured) (?:sub[- ]?agents?|workers?|agents?)\b/i.test(part) ||
    /^reuse\b.*\b(?:sub[- ]?agents?|workers?|agents?)\b/i.test(part))) return 'reuse';
  if (parts.some(part => delegationDirective(part) && (numberedWorkers.test(part) || singleWorker.test(part)))) return 'count';
}

function requestedWorkerCount(text) {
  const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  for (const part of instructions(text)) {
    if (!delegationDirective(part)) continue;
    const count = numberedWorkers.exec(part)?.[1];
    if (count) return Number(count) || words.indexOf(count.toLowerCase()) + 1;
    // An unnumbered plural model assignment may need a pair of parallel slots.
    if (modelAssignment.test(part) || extraWorker.test(part)) {
      return /\b(?:sub[- ]?agents|workers|agents)\b/i.test(part) ? 2 : 1;
    }
    if (permission.test(part) && !delegate.test(part)) {
      return /\b(?:sub[- ]?agents|workers)\b/i.test(part) ? 4 : 1;
    }
    if (roleRequest.test(part) && !/\b(?:same|existing|previous|earlier|configured|reuse)\b/i.test(part)) return 1;
  }
  return 0;
}

module.exports = { requestsDelegation, requestsSolo, requestsExtraWorker, requestedWorkerCount, workerCreationLimit };

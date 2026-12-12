'use strict';

const agent = '(?:sub[- ]?agents?|agents?|workers?|the team|your team)';
const qualifiers = '(?:(?:a|an|the|my|your|our|another|one|two|three|four|five|six|seven|eight|nine|ten|some|several|any|each|both|fresh|new|extra|more|same|earlier|previous|configured|separate|independent|different|additional|few|\\d+)\\s+)*';
const delegate = new RegExp('^(?:(?:spawn|start|launch|create|use|ask|have|consult|dispatch|bring in|involve|call in|reuse|resume|re-?run)\\s+' +
  qualifiers + agent + '\\b|delegate\\s+(?:this|it|the (?:task|work|request)|(?:a |one )?part|some of|to)\\b|' +
  '(?:split|divide|parallelize)\\b[^.!?]*?\\b(?:among|between|across|with)\\s+' + qualifiers + agent + '\\b)', 'i');
const solo = new RegExp('^(?:(?:don[’\']t|do not|never)\\s+(?:delegate\\b|(?:spawn|start|launch|create|use|ask|have|consult|dispatch|involve)\\s+' +
  qualifiers + agent + '\\b)|(?:no|without)\\s+' + agent + '\\b|' +
  '(?:handle|do|complete) (?:this|it|the (?:task|work)) (?:yourself|on your own)\\b|(?:keep|leave) (?:this|it|the (?:task|work)) with (?:the lead|you)\\b)', 'i');

function instructions(text) {
  return text.replace(/^[ \t]*(`{3,}|~{3,}).*(?:\r?\n[\s\S]*?(?:^[ \t]*\1[ \t]*\r?$|$(?![\s\S]))|$)/gm, '')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(/`[^`\r\n]*`/g, '')
    .split(/[.!?]\s+|[\r\n]+/)
    .map(part => part.trim().replace(/^(?:(?:[-*]|\d+[.)])\s+|(?:please|now|also|let's)\s+|(?:can|could|would|will) you\s+|(?:I want|I['’]d like) you to\s+)+/i, ''));
}

function requestsSolo(text) {
  return instructions(text).some(part => solo.test(part));
}

function requestsDelegation(text, priorWorkers) {
  return instructions(text).some(part => {
    if (delegate.test(part)) return true;
    if (!priorWorkers.length) return false;
    const named = /^(?:ask|have|consult|reuse|resume|re-?run) (?:the )?(.+?)[.!?]*$/i.exec(part)?.[1].toLowerCase();
    const same = /^(?:finish|continue|resume|review|verify|check|complete)\b.+\b(?:with|using) the same ([\w-]+)\b/i.exec(part)?.[1].toLowerCase();
    return priorWorkers.some(({ label }) => {
      const name = label?.trim().toLowerCase();
      return name && (named === name || named?.startsWith(name + ' ') || same === name.split(/\s+/).at(-1));
    });
  });
}

function requestsExtraWorker(text) {
  return instructions(text).some(part => delegate.test(part) &&
    /\b(?:another|additional|extra|new|fresh|more)\s+(?:sub[- ]?agents?|agents?|workers?)\b/i.test(part));
}

function requestedWorkerCount(text) {
  const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  for (const part of instructions(text)) {
    if (!delegate.test(part)) continue;
    const count = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:new|additional|more|extra|fresh)\s+)?(?:sub[- ]?agents?|agents?|workers?)\b/i.exec(part)?.[1];
    if (count) return Number(count) || words.indexOf(count.toLowerCase()) + 1;
  }
  return 0;
}

module.exports = { requestsDelegation, requestsSolo, requestsExtraWorker, requestedWorkerCount };

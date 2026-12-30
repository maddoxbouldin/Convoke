'use strict';

const { computerUse } = require('../session-deferred');

function desktopRequest(text) {
  return text.trim().replace(/^(?:(?:please|now|let's)\s+|(?:can|could|would|will) you\s+|(?:I want|I'd like) you to\s+)+/i, '');
}

// A movement-only approval requires an unambiguous request in the user's current message.
function requestsPointerOnly(text) {
  const request = desktopRequest(text).replace(/[.!?]+$/, '')
    .replace(/^(?:(?:just|only) )?(?:(?:use|using|try(?: out| using)?|test(?: out)?|with) (?:the |your )?)?(?:pc control|computer use)(?: (?:to|for|in) |[,:]\s*)/i, '')
    .replace(/ (?:with|using) (?:the |your )?(?:pc control|computer use)$/i, '')
    .replace(/(?:[,.]\s*| )(?:no (?:clicks|screenshots)(?: (?:or|and) (?:clicks|screenshots))?|without (?:clicking(?: anything)?|taking screenshots)(?: or (?:clicking(?: anything)?|taking screenshots))?|(?:don't|do not) (?:click(?: anything)?|take screenshots)(?: or (?:click(?: anything)?|take screenshots))?)$/i, '');
  if (/^(?:(?:mouse|cursor|pointer)[ -]only(?: mode)?|(?:show me |run |do )?(?:a )?(?:mouse|cursor|pointer) movement (?:demo|demonstration|test))$/i.test(request)) return true;
  const movement = /^(?:(?:just|only) )?(?:move|wiggle) (?:my |the |your )?(?:mouse(?: cursor| pointer)?|cursor|pointer)\b(.*?)(?: only)?$/i.exec(request);
  if (!movement) return false;
  const target = movement[1].trim();
  return /^(?:|(?:around|back and forth|across the (?:screen|display))(?: (?:\d+|a few|several) times)?|(?:\d+|a few|several) times)$/i.test(target) ||
    /^to (?:coordinates? )?(?:\(\s*-?\d+\s*,\s*-?\d+\s*\)|-?\d+\s*,\s*-?\d+)$/i.test(target);
}

// Screenshots and pixel measurements also occur in ordinary design and coding
// requests, so neither is a desktop routing signal alone.
function requestsComputerUse(text, previousComputerTurn = false) {
  const request = desktopRequest(text);
  const toolRequest = /^(?:use|using|try(?: out| using)?|retry|test(?: out)?|start|resume|run|with|turn on) (?:the |your )?(?:normal )?(?:pc control|computer use)\b/i;
  const toolName = /^(?:pc control|computer use)(?:[.!?:,]|$| (?:please|now|again|to)\b)/i;
  const desktopAction = /^(?:(?:take control of|control|operate) (?:my|the) (?:pc|computer|desktop)|(?:move|wiggle|drag) (?:my|the|your) (?:mouse|cursor|pointer)|(?:look at|inspect|view) my (?:screen|desktop)|(?:take|capture) a screenshot of my (?:screen|desktop)|click (?:on )?(?:the )?(?:windows|start) button)\b/i;
  const windowAction = /^(?:(?:focus|activate|minimi[sz]e|maximi[sz]e|restore|close|switch to) (?:my|the|this|that) (?:(?:active|current|open) )?window\b|bring (?:my|the|this|that) [^.!?\r\n]*\b(?:window|I have open|on my screen) to the (?:front|foreground)\b|(?:open|switch to) (?:my |the )?(?:start menu|task manager|file explorer|windows settings)\b)/i;
  const screenAction = /^(?:click|double[- ]click|right[- ]click|scroll|press|type|drag)\b[^\r\n]*\b(?:on my (?:screen|desktop)|in the (?:active|current|foreground) window|in the window I have open)\b/i;
  const withTool = /^(?:click|move|drag|scroll|open|activate|restore|focus|minimi[sz]e|take|look|show)\b[\s\S]*\b(?:using|with) (?:the )?(?:pc control|computer use)\b/i;
  if (toolRequest.test(request) || toolName.test(request) || desktopAction.test(request) || windowAction.test(request) ||
      screenAction.test(request) || withTool.test(request) || requestsPointerOnly(text)) return true;
  if (!previousComputerTurn) return false;
  return /^(?:do (?:the same thing|it (?:again|once more|one more time))|(?:try|do that|run it) again|(?:click|move|drag|scroll|minimi[sz]e) (?:it|there|that|the (?:mouse|cursor|pointer|window))|where did you (?:click|move)|what (?:coordinates did you use|do you see))\b/i.test(request) ||
    /^(?:again|once more|one more time|continue|retry|go ahead|yes|do it|same thing)(?: please)?[.!?]*$/i.test(request);
}

function isComputerAction(kind) {
  return kind === 'computer_start' || kind === 'desktop_view' || kind === 'desktop_capture';
}

function wasComputerTurn(run) {
  // Existing saved turns predate the explicit routing event.
  if (run?.computerUse === true) return true;
  const known = computerUse(run);
  if (known !== undefined) return known;
  return run?.events?.some(event => event.type === 'computer_activity') ||
    run?.approvals?.some(entry => isComputerAction(entry.kind)) || false;
}

module.exports = { requestsComputerUse, requestsPointerOnly, isComputerAction, wasComputerTurn };

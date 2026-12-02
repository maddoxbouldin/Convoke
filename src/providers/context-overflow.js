'use strict';

function isContextOverflow(error) {
  const detail = [error?.code, error?.type, error?.message].join(' ');
  return /contextWindowExceeded|conversation history is too long|too many (?:input )?tokens|context[_ ](?:length[_ ]exceeded|window[_ ]exceeded)|(?:exceed(?:s|ed)?|larger than|over).{0,60}(?:context (?:length|window)|maximum input tokens)|(?:prompt|input) (?:is |was )?too long|maximum context length|context window.{0,35}(?:full|exceeded)|input token count.{0,40}exceeds/i.test(detail);
}

module.exports = { isContextOverflow };

'use strict';

// Productive turns can run for as long as needed. Break a retry loop if the
// model keeps spending requests without a successful tool result or new input.
function createToolProgress() {
  let failures = 0;
  return {
    reset() { failures = 0; },
    failed(usage) {
      if (++failures < 8) return;
      const error = new Error('Several tool requests in a row failed or made no progress. Check the last tool result before retrying.');
      if (usage) error.usage = usage;
      throw error;
    },
  };
}

module.exports = { createToolProgress };

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReasoningFeed } = require('./reasoning');

function record() {
  const events = [];
  return { feed: createReasoningFeed(event => events.push(event)), events,
    boundaries: () => events.filter(event => event.type === 'reasoning_status').map(event => [event.status, event.sectionId]),
    summaries: () => events.filter(event => event.type === 'reasoning_status' && event.status === 'started').map(({ sectionId }) =>
      events.filter(event => event.type === 'reasoning_delta' && event.sectionId === sectionId).map(event => event.text).join('')) };
}

test('Codex streams summary sections once and ignores other content channels', () => {
  const { feed, events, boundaries, summaries } = record();
  const item = { type: 'reasoning', id: 'r', summary: [], content: ['private fixture'] };
  feed.codex('item/started', { item });
  feed.codex('item/reasoning/textDelta', { itemId: 'r', delta: 'private fixture' });
  feed.codex('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'First' });
  item.summary = ['First section.', 'Second section.'];
  feed.codex('item/completed', { item });
  feed.codex('item/completed', { item });
  const next = { type: 'reasoning', id: 'r2', summary: ['A later item.'] };
  feed.codex('item/started', { item: next });
  feed.codex('item/completed', { item: next });
  feed.codex('item/agentMessage/delta', { itemId: 'answer', delta: 'Final answer.' });
  assert.deepEqual(summaries(), ['First section.\n\nSecond section.', 'A later item.']);
  assert.deepEqual(events[0], { type: 'reasoning_status', status: 'started', sectionId: 'r', text: 'Thinking…' });
  assert.deepEqual(boundaries(), [['started', 'r'], ['completed', 'r'], ['started', 'r2'], ['completed', 'r2']]);
});

test('Claude joins streamed display summaries and completed blocks without replaying them', () => {
  const { feed, boundaries, summaries } = record();
  const stream = event => feed.claude({ type: 'stream_event', event }, true);
  stream({ type: 'message_start', message: { id: 'm' } });
  stream({ type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } });
  stream({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: 'First section.' } });
  stream({ type: 'content_block_stop', index: 2 });
  stream({ type: 'content_block_start', index: 3, content_block: { type: 'thinking', thinking: '' } });
  stream({ type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: 'Second' } });
  stream({ type: 'content_block_delta', index: 3, delta: { type: 'signature_delta', signature: 'secret fixture' } });
  const done = { type: 'assistant', message: { id: 'm', content: [{ type: 'thinking', thinking: 'Second section.' }] } };
  feed.claude(done, true);
  feed.claude(done, true);
  assert.deepEqual(summaries(), ['First section.', 'Second section.']);
  assert.deepEqual(boundaries(), [['started', '["m",2]'], ['completed', '["m",2]'], ['started', '["m",3]'], ['completed', '["m",3]']]);
});

test('Claude emits boundaries without private text for redaction or when display summaries were not requested', () => {
  const { feed, boundaries, summaries } = record();
  feed.claude({ type: 'assistant', message: { id: 'm', content: [
    { type: 'redacted_thinking', data: 'redacted fixture' }, { type: 'text', text: 'Final answer.' }
  ] } }, true);
  feed.claude({ type: 'assistant', message: { id: 'm', content: [{ type: 'thinking', thinking: 'ignored fixture' }] } }, false);
  assert.deepEqual(summaries(), ['', '']);
  assert.deepEqual(boundaries().map(([status]) => status), ['started', 'completed', 'started', 'completed']);
});

test('Claude can emit multiple complete summary blocks with no stream events', () => {
  const { feed, summaries } = record();
  const block = (uuid, text) => ({ type: 'assistant', uuid, message: {
    id: 'm', content: [{ type: 'thinking', thinking: text }]
  } });
  feed.claude(block('one', 'First.'), true);
  feed.claude(block('two', 'Second.'), true);
  feed.claude(block('two', 'Second.'), true);
  assert.deepEqual(summaries(), ['First.', 'Second.']);
});

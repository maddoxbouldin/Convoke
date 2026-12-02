'use strict';

const maxFilePatchBytes = 16 * 1024;
const maxFileComparisons = 1024 * 1024;
const contextLines = 3;

function splitLines(text) {
  return text?.match(/[^\n]*\n|[^\n]+$/g) || [];
}

function fileDiff(before, after, from, to, budget) {
  // null is an absent file. undefined is an unknown or unsupported text snapshot.
  if (before === undefined || after === undefined) return {};
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const shared = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shared - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const oldCount = oldLines.length - prefix - suffix;
  const newCount = newLines.length - prefix - suffix;
  const comparisons = oldCount * newCount;
  if (comparisons > Math.min(maxFileComparisons, budget.comparisons)) return {};
  budget.comparisons -= comparisons;

  // A bounded longest-common-subsequence table produces exact line counts.
  // The unchanged ends and the add/delete cases require no table work.
  const stride = newCount + 1;
  const matches = comparisons ? new Uint16Array((oldCount + 1) * stride) : null;
  for (let old = oldCount - 1; matches && old >= 0; old--) {
    for (let next = newCount - 1; next >= 0; next--) {
      const index = old * stride + next;
      matches[index] = oldLines[prefix + old] === newLines[prefix + next]
        ? matches[index + stride + 1] + 1 : Math.max(matches[index + stride], matches[index + 1]);
    }
  }
  const common = matches?.[0] || 0;
  const added = newCount - common;
  const removed = oldCount - common;
  if (!added && !removed) return { added, removed };
  if (!budget.patchBytes) return { added, removed, truncated: true };

  const padding = Math.min(prefix, contextLines);
  const rows = oldLines.slice(prefix - padding, prefix).map(line => [' ', line]);
  let old = 0;
  let next = 0;
  while (old < oldCount || next < newCount) {
    if (old < oldCount && next < newCount && oldLines[prefix + old] === newLines[prefix + next]) {
      rows.push([' ', oldLines[prefix + old++]]);
      next++;
    } else if (old < oldCount && (next === newCount || matches[(old + 1) * stride + next] >= matches[old * stride + next + 1])) {
      rows.push(['-', oldLines[prefix + old++]]);
    } else {
      rows.push(['+', newLines[prefix + next++]]);
    }
  }
  for (const line of oldLines.slice(prefix + oldCount, prefix + oldCount + Math.min(suffix, contextLines))) rows.push([' ', line]);
  const oldPath = before === null ? '/dev/null' : 'a/' + from;
  const newPath = after === null ? '/dev/null' : 'b/' + to;
  const { patch, truncated } = formatPatch(rows, prefix - padding, oldPath, newPath, Math.min(budget.patchBytes, maxFilePatchBytes));
  budget.patchBytes -= Buffer.byteLength(patch, 'utf8');
  return { added, removed, ...(patch && { patch }), ...(truncated && { truncated }) };
}

function formatPatch(rows, offset, from, to, limit) {
  let size = 0;
  let patch = '';
  function append(text) {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (size + bytes > limit) return false;
    patch += text;
    size += bytes;
    return true;
  }
  if (!append(`--- ${from}\n+++ ${to}\n`)) return { patch, truncated: true };
  let oldOffset = offset;
  let newOffset = offset;
  let index = 0;
  while (index < rows.length) {
    let first = index;
    while (first < rows.length && rows[first][0] === ' ') first++;
    if (first === rows.length) break;
    const start = Math.max(index, first - contextLines);
    let last = first;
    for (let cursor = first + 1; cursor < rows.length && cursor - last <= contextLines * 2 + 1; cursor++) {
      if (rows[cursor][0] !== ' ') last = cursor;
    }
    const end = Math.min(rows.length, last + contextLines + 1);
    oldOffset += start - index;
    newOffset += start - index;
    let oldCount = 0;
    let newCount = 0;
    for (let row = start; row < end; row++) {
      if (rows[row][0] !== '+') oldCount++;
      if (rows[row][0] !== '-') newCount++;
    }
    if (!append(`@@ -${oldOffset + (oldCount ? 1 : 0)},${oldCount} +${newOffset + (newCount ? 1 : 0)},${newCount} @@\n`)) {
      return { patch, truncated: true };
    }
    for (let row = start; row < end; row++) {
      const [tag, line] = rows[row];
      if (!append(tag + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'))) return { patch, truncated: true };
    }
    oldOffset += oldCount;
    newOffset += newCount;
    index = end;
  }
  return { patch, truncated: false };
}

module.exports = { fileDiff };

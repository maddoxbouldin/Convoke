'use strict';

const markdown = (() => {
  const inlinePattern = /\\(?<escaped>[\\`*_~[\]()])|(?<ticks>`+)(?<code>[^\n]+?)\k<ticks>|(?<image>!?)\[(?<label>[^\]\n]*)\](?<linkOpen>\\?\()(?:\\?<(?<angle>[^>\n]+?)\\?>|(?<target>[^)\n]+?))\\?\)|(?<emphasis>\*\*|__|~~|\*|_)(?=\S)(?<emphasized>[^\n]+?)\k<emphasis>| {2}\n/g;

  function linkReference(groups) {
    return (groups.angle ?? groups.target).trim().replace(/\\([.<>()[\]])/g, '$1');
  }

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function inline(source, openExternal, media, depth = 0) {
    const fragment = document.createDocumentFragment();
    if (depth >= 5) {
      fragment.append(source);
      return fragment;
    }

    let last = 0;
    for (const match of source.matchAll(inlinePattern)) {
      const { escaped, code, image, label, linkOpen, emphasis, emphasized } = match.groups;
      fragment.append(source.slice(last, match.index));
      if (escaped) fragment.append(escaped);
      else if (code !== undefined) fragment.append(element('code', code));
      else if (label !== undefined) {
        const reference = linkReference(match.groups);
        const preview = media?.(reference, label);
        const external = !image && label && linkOpen === '(' && /^https?:\/\/[^\s]+$/i.test(reference);
        if (preview) fragment.append(preview);
        else if (external && openExternal) {
          const link = element('a', label);
          link.href = reference;
          link.title = reference;
          link.addEventListener('click', event => {
            event.preventDefault();
            openExternal(reference);
          });
          link.addEventListener('auxclick', event => event.preventDefault());
          fragment.append(link);
        } else if (external) {
          fragment.append(label + ' (' + reference + ')');
        } else fragment.append(match[0]);
      } else if (emphasis) {
        const tag = emphasis === '~~' ? 'del' : emphasis.length === 2 ? 'strong' : 'em';
        const node = element(tag);
        node.append(inline(emphasized, openExternal, media, depth + 1));
        fragment.append(node);
      } else fragment.append(element('br'));
      last = match.index + match[0].length;
    }
    fragment.append(source.slice(last));
    return fragment;
  }

  const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/;
  const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const list = /^ {0,3}([-+*]|\d+[.)])[ \t]+(.+)$/;
  const quote = /^ {0,3}> ?(.*)$/;
  const divider = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

  function hasReference(source, reference) {
    if (typeof source !== 'string') return false;
    function inLine(line, depth = 0) {
      if (depth >= 5) return false;
      for (const { groups } of line.matchAll(inlinePattern)) {
        if (groups.label !== undefined && linkReference(groups) === reference) return true;
        if (groups.emphasized && inLine(groups.emphasized, depth + 1)) return true;
      }
      return false;
    }
    let closingFence;
    for (const raw of source.split(/\r\n?|\n/)) {
      const line = raw.replace(/^(?: {0,3}> ?)+/, '');
      if (closingFence) {
        if (closingFence.test(line)) closingFence = undefined;
        continue;
      }
      const opener = line.match(fence)?.[1];
      if (opener) closingFence = new RegExp('^ {0,3}' + opener[0] + '{' + opener.length + ',}\\s*$');
      else if (inLine(line)) return true;
    }
    return false;
  }

  function rowCells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim());
  }

  function render(source, openExternal, depth = 0, media) {
    const root = element('div');
    root.className = 'markdown';
    const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
    let index = 0;
    const isTable = at => lines[at]?.includes('|') && divider.test(lines[at + 1] ?? '');
    const startsBlock = at => {
      const line = lines[at] ?? '';
      return !line.trim() || fence.test(line) || heading.test(line) || rule.test(line) || list.test(line) || quote.test(line) || isTable(at);
    };
    while (index < lines.length) {
      const line = lines[index++];
      if (!line.trim()) continue;
      const codeFence = line.match(fence);
      if (codeFence) {
        const closingFence = new RegExp('^ {0,3}' + codeFence[1][0] + '{' + codeFence[1].length + ',}\\s*$');
        const codeLines = [];
        while (index < lines.length && !closingFence.test(lines[index])) codeLines.push(lines[index++]);
        if (index < lines.length) index++;
        const pre = element('pre');
        pre.tabIndex = 0;
        pre.append(element('code', codeLines.join('\n')));
        root.append(pre);
        continue;
      }

      const header = line.match(heading);
      if (header) {
        const node = element('h' + header[1].length);
        node.append(inline(header[2], openExternal, media));
        root.append(node);
        continue;
      }
      if (rule.test(line)) {
        root.append(element('hr'));
        continue;
      }

      const item = line.match(list);
      if (item) {
        const ordered = /^\d/.test(item[1]);
        const node = element(ordered ? 'ol' : 'ul');
        if (ordered) node.start = parseInt(item[1], 10);
        let entry = item;
        do {
          const entryNode = element('li');
          entryNode.append(inline(entry[2], openExternal, media));
          node.append(entryNode);
          entry = lines[index]?.match(list);
          if (!entry || /^\d/.test(entry[1]) !== ordered) break;
          index++;
        } while (entry);
        root.append(node);
        continue;
      }

      if (quote.test(line) && depth < 4) {
        const quoteLines = [line.match(quote)[1]];
        while (index < lines.length && quote.test(lines[index])) quoteLines.push(lines[index++].match(quote)[1]);
        const quoteNode = element('blockquote');
        quoteNode.append(...render(quoteLines.join('\n'), openExternal, depth + 1, media).childNodes);
        root.append(quoteNode);
        continue;
      }

      if (isTable(index - 1)) {
        const table = element('table');
        const wrapper = element('div');
        wrapper.className = 'table-wrap';
        wrapper.tabIndex = 0;
        wrapper.append(table);
        const headerRow = table.createTHead().insertRow();
        for (const cell of rowCells(line)) {
          const headerCell = element('th');
          headerCell.scope = 'col';
          headerCell.append(inline(cell, openExternal, media));
          headerRow.append(headerCell);
        }
        index++;
        const body = table.createTBody();
        while (lines[index]?.trim() && lines[index].includes('|') && !startsBlock(index)) {
          const row = body.insertRow();
          for (const cell of rowCells(lines[index++])) row.insertCell().append(inline(cell, openExternal, media));
        }
        root.append(wrapper);
        continue;
      }

      const paragraph = [line];
      while (index < lines.length && !startsBlock(index)) paragraph.push(lines[index++]);
      const node = element('p');
      node.append(inline(paragraph.join('\n'), openExternal, media));
      root.append(node);
    }
    return root;
  }

  return { render, hasReference };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = markdown;

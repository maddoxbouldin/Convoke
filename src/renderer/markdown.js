'use strict';

const markdown = (() => {
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function inline(source, openExternal, depth = 0) {
    const fragment = document.createDocumentFragment();
    if (depth >= 5) {
      fragment.append(source);
      return fragment;
    }

    const matchPattern = /\\([\\`*_~[\]()])|(`+)([^\n]+?)\2|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(\*\*|__|~~|\*|_)(?=\S)([^\n]+?)\6| {2}\n/g;
    let last = 0;
    for (const match of source.matchAll(matchPattern)) {
      fragment.append(source.slice(last, match.index));
      if (match[1]) fragment.append(match[1]);
      else if (match[2]) fragment.append(element('code', match[3]));
      else if (match[4]) {
        if (openExternal) {
          const link = element('a', match[4]);
          link.href = match[5];
          link.title = match[5];
          link.addEventListener('click', event => {
            event.preventDefault();
            openExternal(match[5]);
          });
          link.addEventListener('auxclick', event => event.preventDefault());
          fragment.append(link);
        } else fragment.append(match[4] + ' (' + match[5] + ')');
      } else if (match[6]) {
        const tag = match[6] === '~~' ? 'del' : match[6].length === 2 ? 'strong' : 'em';
        const node = element(tag);
        node.append(inline(match[7], openExternal, depth + 1));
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

  function rowCells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim());
  }

  function render(source, openExternal, depth = 0) {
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
        node.append(inline(header[2], openExternal));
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
          entryNode.append(inline(entry[2], openExternal));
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
        quoteNode.append(...render(quoteLines.join('\n'), openExternal, depth + 1).childNodes);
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
          headerCell.append(inline(cell, openExternal));
          headerRow.append(headerCell);
        }
        index++;
        const body = table.createTBody();
        while (lines[index]?.trim() && lines[index].includes('|') && !startsBlock(index)) {
          const row = body.insertRow();
          for (const cell of rowCells(lines[index++])) row.insertCell().append(inline(cell, openExternal));
        }
        root.append(wrapper);
        continue;
      }

      const paragraph = [line];
      while (index < lines.length && !startsBlock(index)) paragraph.push(lines[index++]);
      const node = element('p');
      node.append(inline(paragraph.join('\n'), openExternal));
      root.append(node);
    }
    return root;
  }

  return { render };
})();

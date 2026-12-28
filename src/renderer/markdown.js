'use strict';

const markdown = (() => {
  const inlinePattern = /\\(?<escaped>[\\`*_~[\]()])|(?<ticks>`+)(?<code>[^\n]+?)\k<ticks>|(?<image>!?)\[(?<label>[^\]\n]*)\](?<linkOpen>\\?\()(?:\\?<(?<angle>[^>\n]+?)(?<angleEnd>\\?)>|(?<target>(?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))+?))(?<linkEnd>\\?)\)|(?<emphasis>\*\*|__|~~|\*|_)(?=\S)(?<emphasized>[^\n]+?)\k<emphasis>| {2}\n/g;
  const portableFileExtensions = new Set(('.exe .msi .msix .appx .dmg .pkg .deb .rpm .apk .zip .7z .rar .tar .gz ' +
    '.blend .fbx .glb .gltf .obj .stl .usd .usda .usdc .usdz .step .stp .ipt .rbxl .rbxm ' +
    '.pdf .docx .xlsx .pptx .odt .ods .csv .md .txt .wav .mp3 .flac .ogg .bmp .tif .tiff .svg').split(' '));

  // Code citations commonly end in :line[:column] or #Lline[Ccolumn].
  // Keep the original reference for authorization and strip only the locator for disk access.
  function fileTarget(reference) {
    return reference.replace(/(?<=\.[a-z0-9_+-]{1,32})(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i, '');
  }

  function linkReference(groups) {
    const reference = (groups.angle ?? groups.target).trim();
    const end = groups.angle === undefined ? groups.linkEnd : groups.angleEnd;
    if (/^\/?[a-z]:(?:\\|$)/i.test(reference) && groups.linkOpen === '(') return reference + end;
    return reference.replace(/\\([.<>()[\]])/g, '$1');
  }

  function localLink(reference, label) {
    const button = element('button', label);
    button.type = 'button';
    button.className = 'markdown-local-link';
    button.dataset.localMarkdownPath = reference;
    button.title = reference;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-file');
    svg.append(use);
    button.prepend(svg);
    return button;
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
        const local = !image && label && /^(?:\/?[a-z]:[\\/]|file:\/\/(?:localhost)?\/[a-z]:\/)/i.test(reference)
          ? localLink(reference, label) : null;
        const preview = media?.(reference, label, local);
        const external = !image && label && linkOpen === '(' && /^https?:\/\/[^\s]+$/i.test(reference);
        if (preview) fragment.append(preview);
        else if (local) fragment.append(local);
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

  function visitReferences(source, visit) {
    if (typeof source !== 'string') return false;
    function inLine(line, depth = 0) {
      if (depth >= 5) return false;
      for (const { groups } of line.matchAll(inlinePattern)) {
        if (groups.label !== undefined && visit(linkReference(groups))) return true;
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

  // Agents often give a screenshot path as prose or inline code. Convert only
  // complete local image paths. The renderer and file resolver share this pass.
  const imageSuffix = /\.(?:png|jpe?g|webp|gif)$/i;
  // Skip existing links, URLs and examples before recognizing a path. Paths
  // with spaces need a drive, a directory, quotes, or inline-code delimiters.
  const existingLink = /!?\[[^\]\n]*\]\\?\((?:\\?<[^>\n]*>|(?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*)\\?\)|(?:https?|data|blob):\S+/;
  const delimitedPath = /(?<ticks>`+)(?<code>.+?)\k<ticks>|["'“‘](?<quoted>[^"'“”‘’\n]+?\.(?:png|jpe?g|webp|gif))["'”’]/;
  const pathStart = /(?:file:\/\/(?:localhost)?\/|\/?[a-z]:[\\/]|\/(?![\/\s])|(?:\.|[\p{L}\p{N}_@%+-]+)[\\/])/u;
  const filename = /[\p{L}\p{N}_@%+.-]+/u;
  const barePath = String.raw`(?<![^\s(<*])(?<path>(?:${pathStart.source}[^<>"\x60|?*\n]{1,1024}?|${filename.source})\.(?:png|jpe?g|webp|gif))(?=$|[\s,;:!?)>\]*。]|[.](?:\s|$))`;
  const imageToken = new RegExp([existingLink.source, delimitedPath.source, barePath].join('|'), 'giu');

  function imagePathMarkup(source) {
    if (typeof source !== 'string' || !/\.(?:png|jpe?g|webp|gif)\b/i.test(source)) return source;
    let closing, count = 0;
    return source.split('\n').map(line => {
      const block = line.replace(/^(?: {0,3}> ?)+/, '');
      if (closing) {
        if (closing.test(block)) closing = undefined;
        return line;
      }
      const opener = block.match(fence)?.[1];
      if (opener) closing = new RegExp('^ {0,3}' + opener[0] + '{' + opener.length + ',}\\s*$');
      if (closing || count >= 24) return line;
      return line.replace(imageToken, (token, ...args) => {
        const { code, quoted, path } = args.at(-1);
        // Do not turn the trailing half of a split Markdown link into a
        // standalone file reference in an unrelated streamed section.
        const offset = args.at(-3);
        if (path && line[offset + token.length] === ')' && line[offset - 1] !== '(') return token;
        const ref = (code ?? quoted ?? path)?.trim();
        if (!ref || count >= 24 || !imageSuffix.test(ref) || ref.length > 4096 ||
            /[<>"`|?*\x00-\x1f]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(ref) ||
            /:/.test(ref.replace(/^file:\/\/(?:localhost)?\//i, '').replace(/^\/?[a-z]:[\\/]/i, '')) ||
            /^file:\/\/(?!\/|localhost\/)/i.test(ref)) return token;
        const name = ref.split(/[\\/]/).at(-1);
        if (!name || /[\[\]]/.test(name)) return token;
        count++;
        return '![' + name + '](<' + ref + '>)';
      });
    }).join('\n');
  }

  function hasReference(source, reference) {
    return visitReferences(source, value => value === reference);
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

  return { render, imagePathMarkup, imageSuffix, hasReference, visitReferences, localLink, portableFileExtensions, fileTarget };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = markdown;

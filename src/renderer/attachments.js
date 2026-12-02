'use strict';

window.convokeAttachments = (() => {
  const drafts = new Map();
  const previews = new Map();
  const imageGroups = new WeakMap();
  const maxFiles = 8;
  const maxBytes = 16 * 1024 * 1024;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function preview(attachment) {
    if (!previews.has(attachment.id)) {
      if (previews.size >= 8) previews.delete(previews.keys().next().value);
      previews.set(attachment.id, window.convoke.attachmentPreview({ id: attachment.id }).catch(() => null));
    }
    return previews.get(attachment.id);
  }

  function picture(attachment, target, load) {
    void load().then(source => {
      if (!source || !target.isConnected) return;
      const image = element('img');
      image.alt = attachment.name;
      image.src = source;
      image.addEventListener('error', () => image.remove(), { once: true });
      target.append(image);
    });
  }

  function openImage(gallery, attachmentId, imageIndex, trigger, sent) {
    const transcript = sent && gallery.closest('.conversation-inner, .agent-conversation-messages');
    const galleries = transcript
      ? [...transcript.querySelectorAll('.message.user .attachment-strip')].filter(strip => imageGroups.has(strip))
      : [gallery];
    const index = galleries.indexOf(gallery);
    if (index < 0) return;
    const messageId = gallery.closest('.message.user')?.dataset.messageId;
    window.convokeImageViewer.open({
      groups: galleries.map(strip => imageGroups.get(strip)), index, imageIndex, trigger,
      restoreFocus() {
        if (!messageId || !transcript?.isConnected) return null;
        const replacement = [...transcript.children].find(row => row.dataset.messageId === messageId);
        return replacement ? [...replacement.querySelectorAll('.attachment-preview')]
          .find(button => button.dataset.attachmentId === attachmentId) : null;
      },
    });
  }

  function gallery(entries, onRemove) {
    const strip = element('div', 'attachment-strip');
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'Attachments');
    strip.hidden = !entries?.length;
    const images = [];
    for (const entry of entries || []) {
      const tile = element('div', 'attachment-tile');
      tile.title = entry.name;
      const isImage = entry.mime?.startsWith('image/') && window.convoke?.attachmentPreview && window.convokeImageViewer;
      const frame = element(isImage ? 'button' : 'div', isImage ? 'attachment-frame attachment-preview' : 'attachment-frame');
      const filename = element('span', 'attachment-name', entry.name);
      frame.append(icon('file'), filename);
      tile.append(frame);
      if (isImage) {
        const load = () => {
          const displayed = frame.querySelector('img')?.getAttribute('src');
          return displayed ? Promise.resolve(displayed) : preview(entry);
        };
        const imageIndex = images.length;
        images.push({ name: entry.name, load });
        frame.type = 'button';
        frame.dataset.attachmentId = entry.id;
        frame.setAttribute('aria-haspopup', 'dialog');
        frame.setAttribute('aria-label', 'View ' + entry.name);
        frame.addEventListener('click', () => openImage(strip, entry.id, imageIndex, frame, !onRemove));
        picture(entry, frame, load);
      }
      if (onRemove) {
        const remove = element('button', 'attachment-remove');
        remove.type = 'button';
        remove.setAttribute('aria-label', 'Remove ' + entry.name);
        remove.title = 'Remove ' + entry.name;
        remove.append(icon('close'));
        remove.addEventListener('click', () => onRemove(entry));
        tile.append(remove);
      }
      strip.append(tile);
    }
    if (images.length) imageGroups.set(strip, { images });
    return strip;
  }

  function attach({ input, button, key, onChange, onError }) {
    const filePicker = element('input');
    filePicker.type = 'file';
    filePicker.multiple = true;
    filePicker.setAttribute('aria-label', 'Choose attachments');
    filePicker.hidden = true;
    input.before(filePicker);
    const host = element('div', 'composer-attachments');
    input.before(host);
    let enabled = true;
    let visible;
    let importing = false;
    let signature;

    function items(draftKey = key()) { return drafts.get(draftKey) ?? []; }
    function update() {
      const entries = items();
      const next = JSON.stringify(entries.map(entry => entry.id));
      if (signature !== next) {
        signature = next;
        const left = visible?.scrollLeft ?? 0;
        const selected = key();
        visible = gallery(entries, entry => {
          drafts.set(selected, items(selected).filter(file => file.id !== entry.id));
          previews.delete(entry.id);
          void window.convoke.discardAttachment({ id: entry.id }).catch(() => {});
          update();
          onChange();
        });
        host.replaceChildren(visible);
        visible.scrollLeft = left;
      }
      button.disabled = !enabled || importing || entries.length >= maxFiles;
      button.setAttribute('aria-busy', String(importing));
      for (const remove of visible.querySelectorAll('.attachment-remove')) remove.disabled = !enabled || importing;
    }

    async function add(files) {
      if (!enabled || importing) return;
      const usedKey = key();
      const api = window.convoke;
      if (!api?.stageAttachment) return;
      importing = true;
      update();
      onChange();
      try {
        for (const file of files) {
          const entries = items(usedKey);
          if (entries.length >= maxFiles || entries.reduce((sum, item) => sum + item.size, 0) + file.size > maxBytes) {
            throw new Error('Attach up to eight files totaling 16 MB per message.');
          }
          if (!file.size || file.size > 5 * 1024 * 1024) throw new Error('Attachments can be up to 5 MB each.');
          const name = file.name || 'Pasted image';
          const entry = await api.stageAttachment({ name, bytes: new Uint8Array(await file.arrayBuffer()) });
          drafts.set(usedKey, [...items(usedKey), entry]);
          update();
        }
      } catch (error) { onError(error); }
      finally {
        importing = false;
        update();
        onChange();
      }
    }

    button.addEventListener('click', () => filePicker.click());
    filePicker.addEventListener('change', () => {
      const files = [...filePicker.files];
      filePicker.value = '';
      void add(files);
    });
    input.addEventListener('paste', event => {
      if (!enabled) return;
      const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
      if (!files.length) return;
      if (!event.clipboardData.getData('text/plain')) event.preventDefault();
      void add(files);
    });
    update();
    return { update, ids: () => items().map(entry => entry.id), get busy() { return importing; },
      enabled(value) { enabled = value; update(); } };
  }

  function sent(key, ids) {
    const remaining = drafts.get(key)?.filter(item => !ids.includes(item.id));
    if (remaining?.length) drafts.set(key, remaining);
    else drafts.delete(key);
  }

  return { attach, gallery, sent };
})();

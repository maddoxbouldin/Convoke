'use strict';

window.convokeAttachments = (() => {
  const drafts = new Map();
  const outgoing = new Map();
  const previews = new Map();
  const imageGroups = new WeakMap();
  const composers = new WeakMap();
  const dropTargets = new WeakMap();
  const uploadChunkBytes = 1024 * 1024;
  let nextReviewId = 0;
  let activeDropTarget;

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
      image.decoding = 'async';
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

  function selectionBadge(count, review) {
    const badge = element(review ? 'button' : 'span', 'attachment-selection-badge');
    badge.append(icon('chat'), element('span', '', count === 1 ? '1 selection' : `${count} selections`));
    if (!review) return badge;
    badge.type = 'button';
    badge.setAttribute('aria-controls', review.id);
    badge.setAttribute('aria-expanded', String(review.open));
    badge.addEventListener('click', review.toggle);

    const clear = element('button', 'attachment-selection-clear');
    clear.type = 'button';
    clear.title = 'Clear all selections';
    clear.setAttribute('aria-label', clear.title);
    clear.append(icon('close'));
    clear.addEventListener('click', review.clear);
    const chip = element('div', 'attachment-selection-chip');
    chip.append(badge, clear);
    return chip;
  }

  function gallery(entries, onRemove, review) {
    const strip = element('div', 'attachment-strip');
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'Attachments');
    strip.hidden = !entries?.length;
    const images = [];
    let selectionCount = 0;
    for (const entry of entries || []) {
      if (entry.kind === 'selection') {
        selectionCount++;
        continue;
      }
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
    if (selectionCount) strip.prepend(selectionBadge(selectionCount, review));
    if (images.length) imageGroups.set(strip, { images });
    return strip;
  }

  function markDropTarget(target) {
    if (activeDropTarget === target) return;
    activeDropTarget?.removeAttribute('data-attachment-drop-active');
    activeDropTarget = target;
    activeDropTarget?.setAttribute('data-attachment-drop-active', '');
  }

  function filesFromDrop(transfer) {
    const items = Array.from(transfer.items ?? []).filter(item => item.kind === 'file');
    if (!items.length) return Array.from(transfer.files ?? []);
    return items.filter(item => !item.webkitGetAsEntry?.()?.isDirectory).map(item => item.getAsFile()).filter(Boolean);
  }

  function handleFileDrag(event) {
    const transfer = event.dataTransfer;
    if (!Array.from(transfer?.types ?? []).includes('Files')) return;
    event.preventDefault();

    const target = event.target.closest?.('[data-attachment-drop-target]');
    const controller = dropTargets.get(target);
    const available = controller?.canDrop();
    if (event.type === 'drop') {
      markDropTarget(null);
      if (available) controller.drop(filesFromDrop(transfer));
    } else {
      transfer.dropEffect = available ? 'copy' : 'none';
      markDropTarget(available ? target : null);
    }
  }

  for (const type of ['dragenter', 'dragover', 'drop']) window.addEventListener(type, handleFileDrag, true);
  window.addEventListener('dragleave', event => {
    if (activeDropTarget && (!(event.relatedTarget instanceof Node) || !activeDropTarget.contains(event.relatedTarget))) markDropTarget(null);
  }, true);
  window.addEventListener('dragend', () => markDropTarget(null));
  window.addEventListener('blur', () => markDropTarget(null));

  function attach({ input, anchor = input, dropTarget = input.form, button, key, onChange, onError }) {
    const filePicker = element('input');
    filePicker.type = 'file';
    filePicker.multiple = true;
    filePicker.setAttribute('aria-label', 'Choose attachments');
    filePicker.hidden = true;
    input.before(filePicker);
    const host = element('div', 'composer-attachments');
    anchor.before(host);
    const review = element('section', 'attachment-selection-review');
    review.id = 'attachment-selection-review-' + ++nextReviewId;
    review.setAttribute('aria-label', 'Text selections');
    review.hidden = true;
    let enabled = true;
    let visible;
    let importing;
    let signature;
    let visibleKey;
    let reviewing = false;

    function items(draftKey = key()) { return drafts.get(draftKey) ?? []; }
    function visibleItems(draftKey = key()) { return items(draftKey); }
    function remove(entries, selected) {
      if (!entries.length) return;
      const ids = new Set(entries.map(entry => entry.id));
      const remaining = items(selected).filter(file => !ids.has(file.id));
      if (remaining.length) drafts.set(selected, remaining);
      else drafts.delete(selected);
      for (const id of ids) {
        previews.delete(id);
        void window.convoke.discardAttachment({ id }).catch(() => {});
      }
      update();
      onChange();
    }

    function renderReview(selections) {
      review.hidden = !reviewing;
      if (!reviewing) {
        review.replaceChildren();
        return;
      }
      const list = element('ol', 'attachment-selection-list');
      selections.forEach((entry, index) => {
        const row = element('li', 'attachment-selection-item');
        const heading = element('div', 'attachment-selection-heading', `Selection ${index + 1}`);
        row.append(heading, element('pre', 'attachment-selection-text', entry.selectionText));
        list.append(row);
      });
      review.replaceChildren(list);
    }

    function update() {
      const selected = key();
      if (visibleKey !== selected) reviewing = false;
      const entries = visibleItems(selected);
      const selections = entries.filter(entry => entry.kind === 'selection');
      if (!selections.length) reviewing = false;
      const next = JSON.stringify(entries.map(entry => entry.id));
      if (signature !== next || visibleKey !== selected) {
        signature = next;
        visibleKey = selected;
        const left = visible?.scrollLeft ?? 0;
        visible = gallery(entries, entry => remove([entry], selected), {
          id: review.id, open: reviewing,
          toggle(event) {
            reviewing = !reviewing;
            event.currentTarget.setAttribute('aria-expanded', String(reviewing));
            renderReview(selections);
          },
          clear() {
            if (!enabled || importing || key() !== selected) return;
            remove(selections, selected);
            input.focus({ preventScroll: true });
          },
        });
        renderReview(selections);
        host.replaceChildren(visible, review);
        visible.scrollLeft = left;
      }
      button.disabled = !enabled || Boolean(importing);
      if (button.disabled && activeDropTarget === dropTarget) markDropTarget(null);
      button.setAttribute('aria-busy', String(Boolean(importing)));
      for (const control of host.querySelectorAll('.attachment-remove, .attachment-selection-clear')) control.disabled = !enabled || Boolean(importing);
    }

    async function addToDraft(entries, load) {
      if (!enabled || importing) return false;
      const job = importing = { key: key() };
      update();
      onChange();
      try {
        for (const value of entries) {
          const entry = await load(value);
          if (job.discarded) {
            await window.convoke.discardAttachment({ id: entry.id }).catch(() => {});
            return false;
          }
          drafts.set(job.key, [...items(job.key), entry]);
        }
        return true;
      } catch (error) {
        if (!job.discarded) onError(error);
        return false;
      }
      finally {
        importing = undefined;
        update();
        onChange();
      }
    }

    function add(files) {
      const api = window.convoke;
      if (!api?.beginAttachment) return;
      return addToDraft(files, async file => {
        const { id } = await api.beginAttachment({ name: file.name || 'Pasted image' });
        try {
          for (let offset = 0; offset < file.size; offset += uploadChunkBytes) {
            const bytes = new Uint8Array(await file.slice(offset, offset + uploadChunkBytes).arrayBuffer());
            await api.appendAttachment({ id, bytes });
          }
          return await api.finishAttachment({ id });
        } catch (error) {
          await api.discardAttachment({ id }).catch(() => {});
          throw error;
        }
      });
    }

    function canAddSelection() {
      return enabled && !importing && typeof window.convoke?.stageSelection === 'function';
    }

    async function addSelection(text) {
      if (!canAddSelection() || typeof text !== 'string' || !text.trim()) return false;
      return addToDraft([text], async selectionText => ({ ...await window.convoke.stageSelection({ text: selectionText }), selectionText }));
    }

    function beginSend(ids) {
      if (!ids.length) return () => {};
      const selected = key();
      const sending = new Set(ids);
      const pending = { files: items(selected).filter(file => sending.has(file.id)) };
      const sends = outgoing.get(selected) ?? new Set();
      sends.add(pending);
      outgoing.set(selected, sends);
      const remaining = items(selected).filter(file => !sending.has(file.id));
      if (remaining.length) drafts.set(selected, remaining);
      else drafts.delete(selected);
      update();
      return (delivered, restoreKey = selected) => {
        if (!sends.delete(pending)) return;
        if (!sends.size) outgoing.delete(selected);
        if (!delivered) {
          drafts.set(restoreKey, [...items(restoreKey), ...pending.files]);
          if (pending.discarded) remove(pending.files, restoreKey);
        }
        update();
      };
    }

    function moveDraft(from, to) {
      if (items(from).length) drafts.set(to, [...items(to), ...items(from)]);
      drafts.delete(from);
      if (importing?.key === from) importing.key = to;
      update();
    }

    function discard(selected) {
      if (importing?.key === selected) importing.discarded = true;
      for (const pending of outgoing.get(selected) ?? []) pending.discarded = true;
      remove(items(selected), selected);
    }

    if (input.form) composers.set(input.form, { canAddSelection, addSelection });
    if (dropTarget) {
      const hint = element('div', 'attachment-drop-hint');
      hint.setAttribute('aria-hidden', 'true');
      const caption = element('span', 'attachment-drop-caption');
      caption.append(icon('file'), element('span', '', 'Drop files to attach'));
      hint.append(caption);
      dropTarget.append(hint);
      dropTarget.setAttribute('data-attachment-drop-target', '');
      dropTargets.set(dropTarget, {
        canDrop: () => !button.disabled && typeof window.convoke?.beginAttachment === 'function',
        drop(files) {
          if (files.length) void add(files);
          else onError(new Error('Drop files from your computer to attach them.'));
        },
      });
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
    return { update, beginSend, moveDraft, discard, visible: () => [...visibleItems()], ids: () => visibleItems().map(entry => entry.id), get busy() { return Boolean(importing); },
      enabled(value) { enabled = value; update(); } };
  }

  function canAddSelection(form) { return composers.get(form)?.canAddSelection() ?? false; }
  function addSelection(form, text) { return composers.get(form)?.addSelection(text) ?? Promise.resolve(false); }

  return { attach, gallery, canAddSelection, addSelection };
})();

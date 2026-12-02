'use strict';

window.convokeLiveRoom = (() => {
  const api = window.convoke;
  if (!api?.liveRoomState) return null;

  const button = document.getElementById('live-room-button');
  const buttonLabel = button.querySelector('span');
  const dialog = document.getElementById('live-room-dialog');
  const find = selector => dialog.querySelector(selector);
  const heading = find('h2');
  const notice = find('.live-room-notice');
  const feedback = find('.live-room-feedback');
  const connectForm = find('.live-room-connect');
  const scopeTitle = find('.live-room-scope-title');
  const intro = find('.live-room-intro');
  const inviteField = find('.live-room-join-invite');
  const inviteInput = find('#live-room-invite-input');
  const nameInput = find('#live-room-name-input');
  const transportField = find('.live-room-transport-field');
  const transportPicker = find('#live-room-transport-picker');
  const transportHelp = find('#live-room-transport-help');
  const addressField = find('.live-room-address-field');
  const addressPicker = find('#live-room-address-picker');
  const connectButton = find('.live-room-connect-button');
  const roomView = find('.live-room-view');
  const roomStatus = find('.live-room-status');
  const leaveButton = find('.live-room-leave');
  const inviteArea = find('.live-room-invite');
  const inviteOutput = find('#live-room-invite-output');
  const copyButton = find('.live-room-copy');
  const membersHeading = find('#live-room-members-heading');
  const membersList = find('.live-room-members');
  const chatField = find('.live-room-chat-field');
  const chatPicker = find('#live-room-chat-picker');
  const transcript = find('.live-room-transcript');
  const composer = find('.live-room-composer');
  const prompt = find('#live-room-prompt');
  const workerPicker = find('#live-room-worker-picker');
  const workerField = find('.live-room-worker-field');
  const workerProgress = find('.live-room-worker-progress');
  const sendButton = find('.live-room-send');
  const offerArea = find('.live-room-offer');
  const modelPicker = find('#live-room-model-picker');
  const modelField = find('.live-room-model-field');
  const offerState = find('.live-room-offer-state');
  const scanButton = find('.live-room-scan');
  const offerButton = find('.live-room-offer-button');
  const revokeButton = find('.live-room-revoke');

  let state = { role: 'offline' };
  let mode = 'join';
  let shareScope = null;
  let roomEvents = 0;
  let pending = '';
  let workerRequest = null;
  let pendingInvite = '';
  let roomError = '';
  let addresses = [];
  let chatId = '';
  let lastTranscript = [];
  let renderedChatId = '';
  let models = [];
  let loadedModels = false;
  let workerOptions = new Map();
  let modelOptions = new Map();
  let savedName = '';
  const snapshots = {};

  try { savedName = localStorage.getItem('convoke.liveRoomName') || ''; } catch { /* Storage can be disabled. */ }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function setStatus(text, error = false) {
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.classList.toggle('dialog-error', error);
  }

  function errorText(error) {
    return (error?.message || String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }

  function setNotice(text = '') {
    notice.textContent = text;
    notice.hidden = !text;
  }

  function drawOnce(key, data, draw) {
    const signature = JSON.stringify(data);
    if (snapshots[key] === signature) return;
    snapshots[key] = signature;
    draw();
  }

  function populateSelect(select, rows, emptyLabel) {
    const selected = select.value;
    select.replaceChildren();
    if (emptyLabel) rows = [{ value: '', label: emptyLabel }, ...rows];
    for (const { value, label } of rows) {
      const option = element('option', '', label);
      option.value = value;
      select.append(option);
    }
    if (rows.some(row => row.value === selected)) select.value = selected;
  }

  function chats() {
    return state.transcript?.chats ?? [];
  }

  function peers() {
    return state.peers ?? [];
  }

  function ownModels() {
    return offeredModels(peers().find(peer => peer.id === state.selfId));
  }

  function canOffer(providerId) {
    return providerId !== 'claude' && providerId !== 'codex';
  }

  function offeredModels(peer) {
    return (peer?.models ?? []).filter(model => canOffer(model.providerId));
  }

  function modelKey(model) {
    return JSON.stringify([model.providerId, model.model]);
  }

  function renderMembers() {
    const members = peers();
    membersHeading.textContent = 'Members (' + members.length + ')';
    drawOnce('members', [state.selfId, members], () => {
      membersList.replaceChildren(...members.map(peer => {
        const markers = [peer.id === 'host' && 'host', peer.id === state.selfId && 'you'].filter(Boolean);
        const row = element('li', 'live-room-member');
        row.append(element('strong', '', peer.name), element('span', '', markers.join(' · ')));
        const offered = offeredModels(peer);
        if (offered.length) row.append(element('small', '', offered.map(model => model.model).join(', ')));
        return row;
      }));
    });
  }

  function renderWorkerOptions() {
    const offers = [];
    if (state.role === 'host' && chatId) {
      for (const peer of peers().filter(member => member.id !== state.selfId)) {
        for (const model of offeredModels(peer)) {
          const value = JSON.stringify([peer.id, model.providerId, model.model]);
          offers.push({ ...model, peerId: peer.id, value, label: peer.name + ' · ' + model.model });
        }
      }
    }
    workerOptions = new Map(offers.map(offer => [offer.value, offer]));
    workerField.hidden = !offers.length;
    drawOnce('workers', offers, () => populateSelect(workerPicker, offers, 'Post to room'));
    const asking = Boolean(workerPicker.value);
    sendButton.textContent = asking ? 'Ask model' : 'Send';
    prompt.placeholder = asking ? 'Prompt for the selected model…' : 'Message the room…';
    prompt.setAttribute('aria-label', asking ? 'Model prompt' : 'Room message');
    workerProgress.hidden = !workerRequest;
  }

  function renderOfferControls() {
    offerArea.hidden = state.role !== 'guest';
    if (offerArea.hidden) return;

    const offered = ownModels();
    const offeredNames = offered.map(model => modelOptions.get(modelKey(model))?.label ?? model.model);
    offerState.textContent = offered.length ? 'Offered to host · ' + offeredNames.join(', ')
      : loadedModels && !models.length ? 'No eligible API or local models were found.'
      : 'Offer a connected API or local model. You approve each request from the host.';
    modelField.hidden = !models.length;
    drawOnce('offerModels', models, () => populateSelect(modelPicker, models, 'Select a model'));
    offerButton.hidden = !models.length;
    revokeButton.hidden = !offered.length;
  }

  function renderTranscript(chat) {
    const messages = chat?.messages ?? [];
    const prefix = chat?.id === renderedChatId && lastTranscript.length <= messages.length &&
      lastTranscript.every(({ role, content, author }, index) => {
        const current = messages[index];
        return role === current.role && content === current.content && author === current.author;
      });
    const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
    const items = messages.slice(prefix ? lastTranscript.length : 0).map(message => {
      const item = element('article', 'live-room-message');
      const author = message.author || (message.role === 'assistant' ? 'Assistant' : 'User');
      item.append(element('h3', '', author), element('p', '', message.content));
      return item;
    });
    if (!prefix || !messages.length) transcript.replaceChildren();
    if (!messages.length) {
      const empty = chat ? 'No messages in this chat yet.'
        : state.scope?.type === 'project' ? 'Post a message to start a shared project chat.' : 'This chat is unavailable.';
      transcript.append(element('p', 'live-room-empty', empty));
    } else if (items.length) {
      transcript.querySelector('.live-room-empty')?.remove();
      transcript.append(...items);
    }
    if (chat?.id !== renderedChatId || nearBottom) transcript.scrollTop = transcript.scrollHeight;
    renderedChatId = chat?.id;
    lastTranscript = messages;
  }

  function renderRoom() {
    const role = state.role;
    if (state.transport === 'internet') {
      roomStatus.textContent = role === 'guest' ? 'Joined Internet room' : 'Hosting Internet room';
    } else {
      roomStatus.textContent = role === 'guest' ? 'Joined local room'
        : state.invite?.startsWith('convoke://live-room/v1/127.') ? 'Hosting on this device' : 'Hosting on local network';
    }
    leaveButton.textContent = role === 'host' ? 'End room' : 'Leave room';
    inviteArea.hidden = role !== 'host' || !state.invite;
    if (inviteOutput.value !== (state.invite || '')) inviteOutput.value = state.invite || '';
    renderMembers();

    const availableChats = chats();
    if (!availableChats.some(chat => chat.id === chatId)) chatId = availableChats[0]?.id || '';
    const chat = availableChats.find(item => item.id === chatId);
    chatField.hidden = state.scope?.type !== 'project' || !availableChats.length;
    drawOnce('chats', availableChats.map(({ id, title }) => [id, title]), () => {
      populateSelect(chatPicker, availableChats.map(({ id, title }) => ({ value: id, label: title })));
    });
    chatPicker.value = chatId;
    composer.hidden = !chat && state.scope?.type !== 'project';
    renderWorkerOptions();
    renderOfferControls();
    drawOnce('transcript', [state.scope?.type, chat?.id, chat?.messages], () => renderTranscript(chat));
  }

  function render() {
    const active = state.role !== 'offline';
    button.dataset.active = String(active);
    buttonLabel.textContent = active ? 'Live room (' + peers().length + ')' : 'Live room';
    button.title = active ? 'Open live room' : 'Join a live room';
    if (!dialog.open) return;

    dialog.dataset.mode = mode;
    heading.textContent = mode === 'room' ? state.scope?.title || 'Live room'
      : mode === 'share' ? 'Share live room' : 'Join live room';
    connectForm.hidden = mode === 'room';
    roomView.hidden = mode !== 'room';
    inviteField.hidden = mode !== 'join';
    inviteInput.required = mode === 'join';
    const sharing = mode === 'share';
    const lan = transportPicker.value === 'lan';
    scopeTitle.hidden = !sharing;
    transportField.hidden = !sharing;
    addressField.hidden = !sharing || !lan || addresses.length < 2;
    if (sharing) {
      scopeTitle.textContent = shareScope.title;
      const item = shareScope.type === 'project' ? 'the project’s chats' : 'this chat';
      intro.textContent = 'Anyone with the invite can see recent messages from ' + item +
        ' and post in the shared conversation. API and local models can reply with tools disabled. ' +
        'Claude Code and Codex subscription prompts must come from the account owner.';
      transportHelp.textContent = lan ? 'Guests need your local network or trusted VPN.'
        : 'Convoke opens a temporary relay. Guests can join from another network with the invite.';
    } else if (mode === 'join') {
      intro.textContent = 'Paste the invite from the host. Local-network invites require the host’s network or trusted VPN.';
    }
    connectButton.textContent = mode === 'share' ? 'Start room' : 'Join room';
    if (mode === 'room') renderRoom();
    renderControls();
  }

  function renderControls() {
    const disabled = Boolean(pending);
    dialog.setAttribute('aria-busy', String(disabled));
    for (const control of [nameInput, inviteInput, transportPicker, addressPicker, connectButton, chatPicker, workerPicker, modelPicker,
      scanButton, revokeButton, prompt, leaveButton]) control.disabled = disabled;
    const offered = ownModels();
    offerButton.disabled = disabled || !modelPicker.value || offered.some(model => modelKey(model) === modelPicker.value);
    sendButton.disabled = disabled || !prompt.value.trim() || Boolean(workerRequest && workerPicker.value);
  }

  function show(modeToOpen, message = '') {
    mode = modeToOpen;
    setNotice(message);
    setStatus(pending || (mode === 'room' ? roomError : ''), !pending && Boolean(roomError));
    if (mode !== 'room') nameInput.value = savedName;
    const opening = !dialog.open;
    if (opening) dialog.showModal();
    render();
    if (mode === 'join') inviteInput.focus();
    else if (mode === 'share') nameInput.focus();
    else if (opening) find('.live-room-close').focus();
  }

  function receiveState(snapshot, disconnected = true) {
    if (!snapshot || !['host', 'guest', 'offline'].includes(snapshot.role)) return;
    const previous = state;
    state = snapshot;
    if (snapshot.selfId !== previous.selfId || snapshot.role !== previous.role) {
      chatId = '';
      prompt.value = '';
      workerRequest = null;
      roomError = '';
      models = [];
      loadedModels = false;
      modelOptions.clear();
      transcript.replaceChildren();
      lastTranscript = [];
      renderedChatId = '';
      delete snapshots.transcript;
    }
    if (snapshot.role !== 'offline') {
      if (mode !== 'room') setNotice();
      mode = 'room';
      inviteInput.value = '';
    } else if (mode === 'room') {
      mode = 'join';
      inviteOutput.value = '';
      nameInput.value = savedName;
      inviteInput.value = pendingInvite;
      pendingInvite = '';
      if (!pending) setStatus('');
      setNotice(disconnected && previous.role !== 'offline' ? 'The live room connection closed.' : '');
    }
    render();
  }

  async function act(label, action, onSuccess) {
    if (pending) return;
    const eventsAtStart = roomEvents;
    pending = label;
    roomError = '';
    setStatus(label);
    renderControls();
    try {
      const result = await action();
      if (roomEvents === eventsAtStart) receiveState(result, label !== 'Leaving room…' && label !== 'Ending room…');
      if (!roomError) setStatus('');
      onSuccess?.(result);
    } catch (error) {
      setStatus(errorText(error), true);
    } finally {
      pending = '';
      if (pendingInvite && state.role === 'offline') {
        inviteInput.value = pendingInvite;
        pendingInvite = '';
      }
      render();
    }
  }

  function share(scope) {
    if (state.role !== 'offline') {
      const same = state.role === 'host' && state.scope?.id === scope.id && state.scope?.type === scope.type;
      show('room', same ? '' : 'End or leave the current room before starting another.');
      return;
    }
    shareScope = scope;
    transportPicker.value = 'internet';
    show('share');
  }

  function openInvite(invite) {
    if (typeof invite !== 'string' || !invite) return;
    if (state.role !== 'offline' || pending) {
      pendingInvite = invite;
      if (state.role !== 'offline') show('room', 'Leave this room to use the new invite.');
      return;
    }
    inviteInput.value = invite;
    show('join');
  }

  button.hidden = false;
  button.addEventListener('click', () => show(state.role === 'offline' ? 'join' : 'room'));
  find('.live-room-close').addEventListener('click', () => dialog.close());
  transportPicker.addEventListener('change', () => {
    setStatus('');
    render();
    if (transportPicker.value !== 'lan') return;
    void api.liveRoomAddresses?.().then(interfaces => {
      addresses = interfaces ?? [];
      drawOnce('addresses', addresses, () => populateSelect(addressPicker, addresses.map(({ address, label }) => ({
        value: address, label: label + ' (' + address + ')',
      }))));
      render();
    }).catch(() => {});
  });
  connectForm.addEventListener('submit', event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    const invite = inviteInput.value.trim();
    if (!name || (mode === 'join' && !invite)) {
      setStatus(!name ? 'Enter a display name.' : 'Paste a live room invite.', true);
      return;
    }
    const sharing = mode === 'share';
    const transport = transportPicker.value;
    const address = transport === 'lan' ? addressPicker.value : '';
    const label = sharing ? (transport === 'internet' ? 'Starting Internet room…' : 'Starting room…') : 'Joining room…';
    void act(label, () => sharing
      ? api.liveRoomHost({ scope: shareScope, name, transport, ...(address && { address }) })
      : api.liveRoomJoin({ invite, name }), () => {
      savedName = name;
      try { localStorage.setItem('convoke.liveRoomName', name); } catch { /* Storage can be disabled. */ }
      if (dialog.open && mode === 'room') (sharing ? copyButton : transcript).focus();
    });
  });

  copyButton.addEventListener('click', async () => {
    if (!state.invite) return;
    try {
      await api.copyText({ text: state.invite });
      setStatus('Invite copied.');
    } catch {
      inviteOutput.select();
      setStatus('Copy the selected invite from the field.', true);
    }
  });
  leaveButton.addEventListener('click', () => {
    void act(state.role === 'host' ? 'Ending room…' : 'Leaving room…', () => api.liveRoomLeave(), () => {
      setNotice('');
      if (dialog.open) inviteInput.focus();
    });
  });

  chatPicker.addEventListener('change', () => {
    chatId = chatPicker.value;
    render();
  });
  prompt.addEventListener('input', renderControls);
  workerPicker.addEventListener('change', () => {
    renderWorkerOptions();
    renderControls();
  });

  async function askWorker(worker, text) {
    if (workerRequest) return;
    const request = {};
    workerRequest = request;
    prompt.value = '';
    setStatus('');
    render();
    try {
      const { peerId, providerId, model } = worker;
      await api.liveRoomRequestWorker({ peerId, providerId, model, chatId, prompt: text });
    } catch (error) {
      if (workerRequest !== request) return;
      if (!prompt.value && workerPicker.value === worker.value) prompt.value = text;
      setStatus(errorText(error), true);
    } finally {
      if (workerRequest === request) {
        workerRequest = null;
        render();
      }
    }
  }

  composer.addEventListener('submit', event => {
    event.preventDefault();
    const text = prompt.value.trim();
    if (!text || pending || composer.hidden) return;
    const worker = workerOptions.get(workerPicker.value);
    if (worker) {
      void askWorker(worker, text);
      return;
    }
    void act('Sending…', () => api.liveRoomSend({ chatId: chatId || null, text }), () => {
      prompt.value = '';
      if (dialog.open) requestAnimationFrame(() => prompt.focus());
    });
  });

  async function findOfferModels() {
    const [{ providers }, runtimes] = await Promise.all([api.getState(), api.localDiscover()]);
    const connected = (providers ?? []).filter(provider => provider.installed && provider.authenticated === true && canOffer(provider.id))
      .flatMap(provider => (provider.models ?? []).filter(model => !model.creditOnly && model.installed !== false).map(model => ({
        providerId: provider.id, model: model.id, label: (provider.label || provider.id) + ' · ' + (model.label || model.id),
      })));
    const local = (runtimes ?? []).filter(runtime => runtime.available && canOffer(runtime.id)).flatMap(runtime => runtime.models.map(model => ({
      providerId: runtime.id, model: model.id, label: runtime.name + ' · ' + (model.name || model.id),
    })));
    return [...connected, ...local];
  }

  scanButton.addEventListener('click', () => void act('Finding available models…', findOfferModels, options => {
    modelOptions = new Map(options.map(model => {
      const value = modelKey(model);
      return [value, { ...model, value }];
    }));
    models = [...modelOptions.values()];
    loadedModels = true;
  }));
  modelPicker.addEventListener('change', renderControls);
  offerButton.addEventListener('click', () => {
    const choice = modelOptions.get(modelPicker.value);
    if (!choice) return;
    const { providerId, model } = choice;
    void act('Offering model…', () => api.liveRoomContribute({ models: [{ providerId, model }] }));
  });
  revokeButton.addEventListener('click', () => {
    void act('Revoking model offer…', () => api.liveRoomContribute({ models: [] }));
  });

  api.onLiveRoomState(snapshot => {
    roomEvents += 1;
    receiveState(snapshot, !['Leaving room…', 'Ending room…'].includes(pending));
  });
  api.onLiveRoomInvite?.(openInvite);
  api.onLiveRoomError?.(message => {
    if (state.role === 'offline' || typeof message !== 'string') return;
    roomError = message;
    setStatus(roomError, true);
  });
  void api.liveRoomState().then(snapshot => { if (!roomEvents) receiveState(snapshot); }).catch(() => {});
  void api.liveRoomTakeInvite?.().then(openInvite).catch(() => {});

  return { share };
})();

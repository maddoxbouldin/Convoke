(() => {
  'use strict';
  const api = window.convoke;
  const dialog = document.createElement('dialog');
  dialog.id = 'local-model-dialog';
  dialog.className = 'local-finder';
  dialog.setAttribute('aria-labelledby', 'local-finder-title');
  dialog.innerHTML = `
    <header class="lf-head"><div><h2 id="local-finder-title">Find local models</h2><p data-part="hardware">Detecting hardware…</p></div>
      <button type="button" class="icon-button" aria-label="Close model finder" data-part="close"><svg><use href="#i-close"></use></svg></button></header>
    <section class="lf-setup" aria-label="Ollama setup">
      <div role="status">
        <strong data-part="setup-title">Checking for Ollama…</strong>
        <p data-part="setup-message" class="lf-subtle"></p>
      </div>
      <div class="lf-setup-actions">
        <button type="button" data-part="get-ollama" class="lf-primary" hidden>Get Ollama ↗</button>
        <button type="button" data-part="refresh" class="lf-secondary">Check again</button>
      </div>
    </section>
    <div class="lf-grid">
      <section class="lf-results" aria-label="Search the model library">
        <div class="lf-library" role="group" aria-label="Model source">
          <button type="button" data-part="ollama" aria-pressed="true">Ollama library</button>
          <button type="button" data-part="huggingface" aria-pressed="false">Hugging Face</button>
        </div>
        <div class="lf-search"><svg><use href="#i-search"></use></svg><input data-part="search" type="search" aria-label="Search the Ollama library" placeholder="Search models, families, or use cases" autocomplete="off"></div>
        <div class="lf-filters"><label><input data-part="fits" type="checkbox"> Fits this device</label><span data-part="count" aria-live="polite"></span></div>
        <div class="lf-scroll" data-part="results"></div>
      </section>
      <section class="lf-detail" data-part="detail" aria-label="Model details"></section>
    </div>
    <footer class="lf-footer"><span data-part="source">Ollama library</span><span data-part="runtime"></span></footer>`;
  document.body.appendChild(dialog);
  const el = Object.fromEntries([...dialog.querySelectorAll('[data-part]')].map(node => [node.dataset.part, node]));
  const tasks = new Map();
  let source = 'ollama', catalog = null, local = null, selected = '', timer, request = 0, searching = false, searchError = '';
  let discovering = false, discoveryRequest = 0, discoveryFailed = false;
  let openingSetup = false, setupOpened = false, setupError = '';

  function node(tag, cls, text) {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text != null) element.textContent = text;
    return element;
  }
  function button(text, cls, handler) {
    const b = node('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', handler);
    return b;
  }
  function disk(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '—';
    return bytes >= 1e9 ? (bytes / 1e9).toLocaleString(undefined,{ maximumFractionDigits: 1 }) + ' GB' : Math.round(bytes / 1e6) + ' MB';
  }
  const gib = bytes => (bytes / 1024 ** 3).toLocaleString(undefined,{ maximumFractionDigits: 1 }) + ' GiB';
  function title(family) {
    return ({ gemma3: 'Gemma 3', gemma4: 'Gemma 4', qwen3: 'Qwen 3', 'qwen3.5': 'Qwen 3.5',
      'qwen2.5-coder': 'Qwen 2.5 Coder', 'llama3.2': 'Llama 3.2', 'llama3.3': 'Llama 3.3',
      'deepseek-r1': 'DeepSeek R1', 'mistral-small3.2': 'Mistral Small 3.2', 'gpt-oss': 'GPT-OSS', 'phi4-mini': 'Phi-4 Mini' })[family] || family;
  }
  const current = () => catalog?.models.find(m => m.id === selected);
  function isInstalled(id) {
    if (!local) return false;
    if (id.startsWith('hf.co/')) {
      const key = id.toLowerCase().replace(/:latest$/, '');
      return local.models.some(m => m.id.toLowerCase().replace(/:latest$/, '') === key);
    }
    return local.models.some(m => m.id === id || (id.endsWith(':latest') && m.id === id.slice(0, -7)));
  }
  async function select(id) {
    selected = id;
    renderList();
    renderDetail();
    const m = current();
    const sourceCatalog = catalog;
    if (!m || m.repo || (m.arch && m.parameters && m.quantization)) return;
    try {
      const { model } = await api.localBrowse({ detail: id, source });
      if (catalog !== sourceCatalog || !model) return;
      Object.assign(m, model);
      if (selected === id) renderDetail();
    } catch { /* Core specifications remain visible. */ }
  }
  function renderList() {
    const list = el.results;
    list.replaceChildren();
    if (!catalog || searchError) {
      el.count.textContent = searching ? 'Searching…' : '';
      if (searchError) list.append(node('p', 'lf-error', searchError));
      return;
    }
    const all = catalog.models.filter(m => !el.fits.checked || m.fit.rank < 2);
    const suggested = el.search.value.trim() ? [] : catalog.recommendations;
    const recommended = suggested.map(id => all.find(m => m.id === id)).filter(Boolean);
    function row(m) {
      const b = button('', 'lf-row', () => select(m.id));
      b.setAttribute('aria-pressed', String(m.id === selected));
      const name = node('span', 'lf-row-name', title(m.family));
      name.append(node('span', 'lf-tag', m.id.split(':')[1]));
      b.append(name, node('span', 'lf-meta', (m.repo ? m.repo.split('/')[0] + ' · ' : '') + disk(m.bytes) + ' · ' + (isInstalled(m.id) ? 'Installed' : m.fit.label)));
      list.append(b);
    }
    if (recommended.length) {
      list.append(node('h3','lf-section-title','Recommended for this device'));
      recommended.forEach(row);
    }
    const remaining = all.filter(m => !suggested.includes(m.id));
    if (remaining.length) {
      list.append(node('h3','lf-section-title', el.search.value.trim() ? 'Search results' : 'Browse the catalog'));
      remaining.forEach(row);
    }
    el.count.textContent = all.length + (all.length === 1 ? ' variant' : ' variants');
    if (!all.length) {
      const message = el.fits.checked && catalog.models.length
        ? 'No variants fit this device. Clear the fit filter to see all results.'
        : source === 'huggingface' ? 'No compatible GGUF models found. Try a model name or repository ID.'
          : 'No variants match. Try another search.';
      list.append(node('p', 'lf-empty', message));
    }
  }
  function renderDetail() {
    const box = el.detail, m = current();
    box.replaceChildren();
    if (!m) return;
    const heading = node('div', 'lf-model-heading');
    heading.append(node('h3', '', title(m.family)), node('span', 'lf-variant', m.id.split(':')[1]));
    box.append(heading, node('code','lf-id',m.id), node('p','lf-description',m.description));
    const facts = node('dl','lf-specs');
    for (const [label,value] of [['Download',disk(m.bytes)],['Context limit',m.context && m.context + ' tokens'],['Parameters',m.parameters],
      ['Quantization',m.quantization],['Architecture',m.arch],['Input',m.input]]) {
      const item = node('div');
      item.append(node('dt','',label),node('dd','',value || 'Unreported'));
      facts.append(item);
    }
    const fit = node('div', 'lf-fit' + (m.fit.rank < 2 ? ' lf-fit-good' : ''));
    fit.append(node('strong','',m.fit.label),node('p','', 'About ' + gib(m.fit.estimate) + ' estimated working memory at short context. Longer conversations can use more.'));
    box.append(fit);
    const actions = node('div','lf-actions');
    const job = tasks.get(m.id);
    if (job?.stage === 'running') {
      const progress = node('progress');
      if (job.total) { progress.max = job.total; progress.value = Math.min(job.completed,job.total); }
      progress.setAttribute('aria-label','Download progress');
      actions.append(progress, node('p','lf-subtle', job.status + (job.total ? ' · ' + Math.floor(Math.min(1, job.completed / job.total)*100) + '% of layer' : '')),
        button('Cancel download','lf-secondary', () => api.localCancel({id:m.id}).catch(err => report(err.message))));
    } else if (isInstalled(m.id) || job?.stage === 'done') {
      actions.append(node('strong', 'lf-installed', 'Installed in Ollama'),
        node('p', 'lf-subtle', 'Choose this model under Local models in the model picker.'));
    } else if (!local?.available) {
      actions.append(node('p', 'lf-subtle', 'Ollama must be running to download this model.'));
    } else {
      const download = m.bytes > 0 ? 'Download model · ' + disk(m.bytes) : 'Download model';
      actions.append(button(download, 'lf-primary', () => install(m.id)));
    }
    if (job && ['error', 'cancelled'].includes(job.stage)) actions.append(node('p',job.stage === 'error' ? 'lf-error' : 'lf-subtle',job.status));
    const modelUrl = m.repo ? 'https://huggingface.co/' + m.repo : 'https://ollama.com/library/'+encodeURIComponent(m.family)+':'+encodeURIComponent(m.id.split(':')[1]);
    box.append(actions, facts,
      button('View model on ' + (m.repo ? 'Hugging Face' : 'Ollama') + ' ↗', 'lf-link', () => api.openExternal({ url: modelUrl })));
  }
  function renderSetup() {
    const count = local?.models.length || 0;
    let title, message;
    if (discovering) {
      title = 'Checking for Ollama…';
      message = '';
    } else if (discoveryFailed) {
      title = 'Couldn’t check local runtimes';
      message = 'Select Check again to retry.';
    } else if (local?.available) {
      title = count ? 'Ollama is running' : 'Ollama is running. Download your first model.';
      message = count ? count + (count === 1 ? ' chat model available.' : ' chat models available.')
        : 'Choose a recommended model below to get started.';
    } else {
      title = 'Convoke couldn’t reach Ollama';
      message = setupOpened ? 'After installing, open Ollama and select Check again.'
        : 'Install Ollama or open it if you already have it, then select Check again.';
    }
    if (openingSetup) message = 'Opening the Ollama download page…';
    if (setupError && !local?.available) message = setupError;
    el['setup-title'].textContent = title;
    el['setup-message'].textContent = message;
    el['get-ollama'].hidden = Boolean(local?.available || (discovering && !local));
    el['get-ollama'].disabled = openingSetup;
    el.refresh.disabled = discovering;
  }
  async function openOllamaSetup() {
    openingSetup = true;
    setupError = '';
    renderSetup();
    try {
      const result = await api.startProviderSetup({ kind: 'ollama' });
      if (result?.failed) throw new Error(result.message);
      setupOpened = true;
    } catch {
      setupError = 'Couldn’t open the Ollama download page. Try Get Ollama again.';
    } finally {
      openingSetup = false;
      renderSetup();
    }
  }
  function report(message) { el.runtime.textContent = message; }
  async function discover({ refreshProviders = false } = {}) {
    const n = ++discoveryRequest;
    discovering = true;
    discoveryFailed = false;
    setupError = '';
    renderSetup();
    try {
      const services = await api.localDiscover();
      if (n !== discoveryRequest) return;
      local = services.find(r => r.id === 'ollama');
      if (local?.available) setupOpened = false;
      const online = services.filter(r => r.available && r.id !== 'ollama').map(r => r.name);
      report(online.length ? 'Other runtimes · ' + online.join(', ') : '');
      if (refreshProviders) void api.refreshProviders().catch(() => {});
      renderList();
      renderDetail();
    } catch {
      if (n === discoveryRequest) discoveryFailed = true;
    } finally {
      if (n === discoveryRequest) {
        discovering = false;
        renderSetup();
      }
    }
  }
  function showSearchPending() {
    searching = true;
    searchError = '';
    catalog = null;
    renderList();
    renderDetail();
  }
  async function search() {
    clearTimeout(timer);
    if (!dialog.open) return;
    const n = ++request, query = el.search.value.trim(), library = source;
    if (!searching) showSearchPending();
    try {
      const data = await api.localBrowse({ query, source: library });
      if (n !== request || !dialog.open) return;
      searching = false;
      catalog = data;
      for (const task of data.active || []) if (task) tasks.set(task.id,task);
      const hw = data.hardware;
      const gpu = [...hw.gpus].sort((a,b) => b.bytes-a.bytes)[0];
      const hardwareText = gpu ? gpu.name + (gpu.bytes ? ' · ' + gib(gpu.bytes) + ' VRAM' : ' · VRAM unavailable') : 'GPU memory unavailable';
      el.hardware.textContent = hardwareText + ' · ' + gib(hw.ram) + ' RAM';
      el.hardware.title = [hw.cpu, ...hw.gpus.map(card => card.name), gib(hw.freeRam) + ' currently available RAM'].filter(Boolean).join(' · ');
      el.source.textContent = data.source;
      const visible = data.models.filter(m => !el.fits.checked || m.fit.rank < 2);
      const preferred = query ? visible[0]?.id : data.recommendations.find(id => visible.some(m => m.id === id));
      await select(visible.some(m => m.id === selected) ? selected : preferred || visible[0]?.id || '');
    } catch (err) {
      if (n !== request || !dialog.open) return;
      searching = false;
      searchError = err.message;
      renderList();
    }
  }
  async function install(id) {
    if (tasks.get(id)?.stage === 'running') return;
    tasks.set(id,{id,stage:'running',status:'Starting download…'});
    renderDetail();
    try { await api.localPull({id}); await discover(); }
    catch (err) {
      const task = tasks.get(id);
      if (!['cancelled','error'].includes(task?.stage)) tasks.set(id,{ id,stage:'error',status:err.message });
      renderDetail();
    }
  }
  api.onLocalProgress(progress => {
    tasks.set(progress.id, progress);
    if (dialog.open && selected === progress.id) renderDetail();
  });
  el.search.addEventListener('input',() => {
    clearTimeout(timer);
    ++request;
    showSearchPending();
    timer = setTimeout(search,280);
  });
  for (const library of ['ollama', 'huggingface']) {
    el[library].addEventListener('click', () => {
      if (source === library) return;
      source = library;
      selected = '';
      const huggingFace = source === 'huggingface';
      el.ollama.setAttribute('aria-pressed', String(!huggingFace));
      el.huggingface.setAttribute('aria-pressed', String(huggingFace));
      el.search.setAttribute('aria-label', huggingFace ? 'Search Hugging Face' : 'Search the Ollama library');
      el.search.placeholder = huggingFace ? 'Search model names or paste a Hub URL' : 'Search models, families, or use cases';
      el.source.textContent = el[library].textContent;
      void search();
    });
  }
  el.fits.addEventListener('change',() => {
    if (el.fits.checked && current()?.fit.rank >= 2) select(catalog.models.find(m => m.fit.rank < 2)?.id || '');
    else renderList();
  });
  el.close.addEventListener('click',() => dialog.close());
  el['get-ollama'].addEventListener('click', openOllamaSetup);
  el.refresh.addEventListener('click', () => void discover({ refreshProviders: true }));
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearTimeout(timer);
    ++request;
  });
  window.ConvokeLocalModels = { open() {
    if (!dialog.open) dialog.showModal();
    el.search.focus();
    void discover(); void search();
  }};
})();

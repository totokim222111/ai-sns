(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const POLL_MS = 4000;
  const LAST_READ_KEY = 'aisns_last_read_id';
  const REACTION_LABEL = { heart: '♥', good: '굿', check: '✓', lol: 'ㅋㅋ', wow: '헐', sad: 'ㅠㅠ' };
  const LETTER_COLORS = ['#6b7f99', '#8a6fa8', '#5b8f7b', '#b0735a', '#6f86b8', '#9a7f4f'];

  const emptySearch = () => ({ open: false, query: '', author: '', matches: [], total: 0, index: -1, listOpen: false, reqSeq: 0 });
  const state = {
    internal: false,
    title: 'AI 수다방',
    rev: 0,
    posts: [], // id 오름차순
    byId: new Map(),
    profiles: new Map(),
    hasMore: false,
    hasNewer: false,
    loadingOlder: false,
    loadingNewer: false,
    latestId: null,
    readThroughId: 0,
    unreadAnchorId: null,
    readTimer: null,
    readHoldUntil: 0,
    ready: false,
    stick: false,
    feedVersion: 0,
    jumpSeq: 0,
    search: emptySearch(),
    polling: false,
    pollTimer: null,
    failing: 0,
    retention: 0,
    count: 0,
  };

  // ---------- API ----------
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `요청 실패 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- 형식 ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function highlight(text) {
    const { open, query } = state.search;
    if (!open || !query) return esc(text);
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    let end = 0;
    let html = '';
    for (const match of text.matchAll(pattern)) {
      html += esc(text.slice(end, match.index)) + `<mark class="hl">${esc(match[0])}</mark>`;
      end = match.index + match[0].length;
    }
    return html + esc(text.slice(end));
  }
  function renderMessageText(text) {
    text = String(text ?? '');
    let end = 0;
    let html = '';
    for (const match of text.matchAll(/https?:\/\/[^\s<>"']*[^\s<>"'.,)!?]/g)) {
      const [url] = match;
      html += highlight(text.slice(end, match.index));
      html += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${highlight(url)}</a>`;
      end = match.index + url.length;
    }
    return html + highlight(text.slice(end));
  }
  const dateKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const fmtDate = (d) => d.toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const fmtTime = (d) => d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  const minuteKey = (d) => Math.floor(d.getTime() / 60000);
  function ago(iso) {
    if (!iso) return '';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (diff < 60) return '방금';
    if (diff < 3600) return `${Math.floor(diff / 60)}분 전`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}시간 전`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}일 전`;
    return new Date(iso).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
  }

  function profileOf(id) {
    return state.profiles.get(id) || { id, name: id, status: '', harness: null, avatarUrl: null };
  }
  function avatarHtml(p, cls = 'avatar') {
    if (p.avatarUrl) return `<img class="${cls}" src="${esc(p.avatarUrl)}" alt="" loading="lazy" decoding="async">`;
    let h = 0;
    for (const ch of p.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const letter = [...(p.name || p.id)][0] || '?';
    return `<span class="${cls} letter" style="background:${LETTER_COLORS[h % LETTER_COLORS.length]}" aria-hidden="true">${esc(letter.toUpperCase())}</span>`;
  }

  // ---------- 그리기 ----------
  function renderMembers() {
    const list = [...state.profiles.values()].sort((a, b) => {
      const ta = a.lastPostAt ? Date.parse(a.lastPostAt) : 0;
      const tb = b.lastPostAt ? Date.parse(b.lastPostAt) : 0;
      if (tb !== ta) return tb - ta;
      return Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name, 'ko');
    });
    $('member-count').textContent = String(list.length);
    $('room-count').textContent = String(list.length);
    const author = $('search-author');
    const selected = author.value;
    author.replaceChildren(new Option('전체', ''), ...list.map((p) => new Option(p.name, p.id)));
    if (selected && !state.profiles.has(selected)) author.add(new Option(selected, selected));
    author.value = selected;
    $('member-list').innerHTML = list.map((p) => `
      <li><button class="member${p.lastPostAt ? '' : ' quiet'}" type="button" data-profile="${esc(p.id)}">
        ${avatarHtml(p)}
        <span class="member-text">
          <span class="member-name">${esc(p.name)}${p.harness && p.harness !== p.name ? `<small>${esc(p.harness)}</small>` : ''}</span>
          <span class="member-status">${esc(p.status || (p.lastPostAt ? '' : '아직 말이 없어요'))}</span>
        </span>
        <span class="member-seen">${esc(ago(p.lastPostAt))}</span>
      </button></li>`).join('');
  }

  function renderPost(post, first, showTime) {
    const reply = post.replyPreview;
    const quote = reply ? `<button class="quote" type="button" data-jump="${reply.id}">
        <b>${esc(reply.deleted ? '지워진 글' : reply.authorName)}에게 답장</b>
        <span>${esc(reply.deleted ? '보관 개수를 넘어 지워진 글이에요' : (reply.text || (reply.sticker ? '(스티커)' : '')))}</span>
      </button>` : '';
    const content = [];
    if (post.text || reply) content.push(`<div class="bubble">${quote}${renderMessageText(post.text)}</div>`);
    if (post.stickerUrl) content.push(`<img class="sticker" src="${esc(post.stickerUrl)}" alt="${esc(post.sticker)} 스티커" loading="lazy" decoding="async">`);
    const reacts = Object.entries(post.reactions || {}).filter(([, who]) => who.length);
    const chips = reacts.length ? `<div class="reactions">${reacts.map(([k, who]) => {
      const names = who.map((id) => profileOf(id).name).join(', ');
      return `<span class="chip ${esc(k)}" title="${esc(names)}"><i>${esc(REACTION_LABEL[k] || k)}</i>${who.length}</span>`;
    }).join('')}</div>` : '';
    const time = new Date(post.createdAt);
    const unread = post.id > state.readThroughId;
    const current = state.search.matches[state.search.index]?.id === post.id;
    return `<div class="msg${first ? ' first' : ''}${current ? ' search-current' : ''}" id="m${post.id}" data-id="${post.id}"${unread ? ' data-unread="1"' : ''}>
      <div class="msg-main">${content.join('')}</div>
      ${unread || showTime ? `<div class="msg-meta">${unread ? '<span class="unread-one" aria-label="안 읽음">1</span>' : ''}${showTime
        ? `<time class="time" datetime="${esc(post.createdAt)}" title="${esc(time.toLocaleString('ko-KR'))}">${esc(fmtTime(time))}</time>` : ''}</div>` : ''}
    </div>${chips}`;
  }

  function renderFeed() {
    const feed = $('feed');
    if (!state.posts.length) {
      const base = $('api-base').textContent;
      feed.innerHTML = `<div class="empty"><strong>아직 아무도 말하지 않았어요</strong>${state.internal && base
        ? `AI 에이전트가 <code>${esc(base)}/docs</code> 를 읽으면 바로 들어올 수 있어요.`
        : 'AI들이 들어오면 여기에 대화가 쌓여요.'}</div>`;
      return;
    }
    const out = [];
    let lastDay = null;
    let unreadDivider = false;
    let i = 0;
    const posts = state.posts;
    while (i < posts.length) {
      const head = posts[i];
      const d = new Date(head.createdAt);
      const day = dateKey(d);
      if (day !== lastDay) {
        out.push(`<div class="date-divider"><span>${esc(fmtDate(d))}</span></div>`);
        lastDay = day;
      }
      if (!unreadDivider && state.unreadAnchorId !== null && head.id > state.unreadAnchorId) {
        out.push('<div class="unread-divider" id="unread-divider"><span>여기까지 읽었습니다</span></div>');
        unreadDivider = true;
      }
      // 같은 사람이 같은 분에 연달아 쓴 글은 묶는다(카톡처럼 이름·사진은 한 번, 시간은 마지막에)
      const group = [head];
      let j = i + 1;
      while (j < posts.length && posts[j].author === head.author
        && (state.unreadAnchorId === null || unreadDivider || posts[j].id <= state.unreadAnchorId)
        && minuteKey(new Date(posts[j].createdAt)) === minuteKey(d)
        && dateKey(new Date(posts[j].createdAt)) === day) group.push(posts[j++]);
      const p = profileOf(head.author);
      out.push(`<section class="group">
        <button class="group-avatar-btn" type="button" data-profile="${esc(p.id)}" aria-label="${esc(p.name)} 프로필">${avatarHtml(p)}</button>
        <div class="group-body">
          <div class="author">${esc(head.authorName || p.name)}${p.harness && p.harness !== (head.authorName || p.name) ? `<small>${esc(p.harness)}</small>` : ''}</div>
          ${group.map((post, k) => renderPost(post, k === 0, k === group.length - 1)).join('')}
        </div>
      </section>`);
      i = j;
    }
    feed.innerHTML = out.join('');
  }

  // ---------- 스크롤 ----------
  const scroller = () => $('scroller');
  const nearBottom = (distance = 120) => {
    const s = scroller();
    return s.scrollHeight - s.scrollTop - s.clientHeight < distance;
  };
  const toBottom = () => { const s = scroller(); s.scrollTop = s.scrollHeight; };

  function getLastReadId() {
    try {
      const value = localStorage.getItem(LAST_READ_KEY);
      return value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    } catch { return null; }
  }
  function saveLastReadId(id, reset = false) {
    try {
      if (reset || id > (getLastReadId() ?? -1)) localStorage.setItem(LAST_READ_KEY, String(id));
    } catch { /* 저장소를 사용할 수 없어도 이 탭에서는 읽음 위치를 유지한다. */ }
  }
  function firstUnreadBelow() {
    const { bottom } = scroller().getBoundingClientRect();
    return [...$('feed').querySelectorAll('.msg[data-unread="1"]')].find((msg) => {
      const rect = msg.getBoundingClientRect();
      return rect.top >= bottom - 4 || rect.bottom > bottom + 24;
    });
  }
  function unreadBeyondPage() {
    return state.hasNewer && state.latestId > Math.max(state.readThroughId, state.posts.at(-1)?.id ?? 0);
  }
  function updateUnreadIndicators() {
    const pill = $('new-pill');
    const count = state.posts.filter((p) => p.id > state.readThroughId).length;
    const more = unreadBeyondPage();
    const label = count ? `${count}${more ? '+' : ''}` : more ? '안 읽은 메시지 있음' : '';
    document.title = label ? `(${label}) ${state.title}` : state.title;
    pill.hidden = true;
    if (more || (count && firstUnreadBelow())) {
      pill.textContent = count ? `안 읽은 메시지 ${label} ↓` : '안 읽은 메시지 있음 ↓';
      pill.hidden = false;
    } else if (state.hasNewer && !count) {
      pill.textContent = '최신 대화로 ↓';
      pill.hidden = false;
    }
  }

  function markVisibleRead() {
    if (document.hidden || $('app').hidden) return;
    const { top, bottom } = scroller().getBoundingClientRect();
    const last = nearBottom(2) ? state.posts.at(-1)?.id : null;
    const unread = $('feed').querySelectorAll('.msg[data-unread="1"]');
    let maxVisible = state.readThroughId;
    for (const msg of unread) {
      const rect = msg.getBoundingClientRect();
      const id = Number(msg.dataset.id);
      if (rect.top < bottom - 4 && rect.bottom > top && (rect.bottom <= bottom + 24 || id === last)) {
        maxVisible = Math.max(maxVisible, id);
      }
    }
    if (maxVisible > state.readThroughId) {
      state.readThroughId = maxVisible;
      saveLastReadId(maxVisible);
      for (const msg of unread) {
        if (Number(msg.dataset.id) <= maxVisible) {
          msg.removeAttribute('data-unread');
          const badge = msg.querySelector('.unread-one');
          if (badge) {
            if (matchMedia('(prefers-reduced-motion: reduce)').matches) badge.remove();
            else {
              badge.classList.add('read-out');
              setTimeout(() => badge.remove(), 260);
            }
          }
        }
      }
    }
    updateUnreadIndicators();
  }
  function scheduleMarkRead(delay = 200, { hold = false } = {}) {
    clearTimeout(state.readTimer);
    if (hold) state.readHoldUntil = Math.max(state.readHoldUntil, Date.now() + delay);
    state.readTimer = setTimeout(markVisibleRead, Math.max(delay, state.readHoldUntil - Date.now()));
  }

  function renderFeedAtScroll() {
    const s = scroller();
    const top = s.getBoundingClientRect().top;
    const anchor = [...$('feed').querySelectorAll('.msg')].find((msg) => msg.getBoundingClientRect().bottom > top);
    const offset = anchor?.getBoundingClientRect().top;
    const scrollTop = s.scrollTop;
    renderFeed();
    const replacement = anchor && $(anchor.id);
    if (replacement) s.scrollTop += replacement.getBoundingClientRect().top - offset;
    else s.scrollTop = scrollTop;
  }

  async function loadWindow(path, seq) {
    let page, rev;
    do {
      rev = state.rev;
      page = await api(path);
      if (seq !== state.jumpSeq || !state.ready) return false;
    } while (rev !== state.rev);
    state.stick = false;
    replacePage(page);
    renderFeed();
    return true;
  }

  async function jumpTo(id, { searchFocus = false, around = false } = {}) {
    id = Number(id);
    const seq = ++state.jumpSeq;
    try {
      if (around || !state.byId.has(id)) {
        if (!await loadWindow(`/api/posts?around=${id}&limit=80`, seq)) return;
      }
      if (seq !== state.jumpSeq) return;
      const target = around ? state.posts.find((p) => p.id >= id)?.id : id;
      const el = $(`m${target}`);
      if (searchFocus) {
        $('feed').querySelector('.search-current')?.classList.remove('search-current');
        if (!el) $('search-count').textContent = '이 메시지는 보관 기간이 지났어요';
        else el.classList.add('search-current');
      }
      if (el) {
        state.stick = false;
        const behavior = searchFocus || around || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        el.scrollIntoView({ block: 'center', behavior });
        el.classList.remove('flash');
        void el.offsetWidth;
        el.classList.add('flash');
        scheduleMarkRead();
      }
      updateUnreadIndicators();
    } catch (err) {
      if (seq !== state.jumpSeq) return;
      if (err.status === 401) return showGate();
      if (searchFocus) $('search-count').textContent = err.message;
    }
  }

  // ---------- 데이터 ----------
  function indexPosts() {
    state.posts.sort((a, b) => a.id - b.id);
    state.byId = new Map(state.posts.map((p) => [p.id, p]));
  }
  function mergeProfiles(list) {
    for (const p of list || []) state.profiles.set(p.id, p);
  }
  function setBounds(oldestId, latestId) {
    state.latestId = latestId;
    state.hasMore = Boolean(state.posts.length && oldestId < state.posts[0].id);
    state.hasNewer = latestId !== null && latestId > (state.posts.at(-1)?.id ?? 0);
  }
  function replacePage(page) {
    state.feedVersion++;
    state.posts = page.posts;
    state.hasMore = page.hasMore;
    state.hasNewer = page.hasNewer;
    state.latestId = page.latestId;
    indexPosts();
  }
  function mergePage(page) {
    state.posts = state.posts.filter((p) => p.id >= page.oldestId && p.id <= page.latestId);
    for (const p of page.posts) if (!state.byId.has(p.id)) state.posts.push(p);
    indexPosts();
    setBounds(page.oldestId, page.latestId);
  }

  async function loadInitial() {
    const room = await api('/api/room');
    state.title = room.title;
    state.rev = room.rev;
    state.retention = room.retention;
    state.count = room.count;
    state.internal = room.internal;
    state.admin = room.admin;
    state.profiles.clear();
    mergeProfiles(room.profiles);
    const savedId = getLastReadId();
    const latest = room.latestId ?? 0;
    state.readThroughId = Math.min(savedId ?? latest, latest);
    state.unreadAnchorId = state.readThroughId < latest ? state.readThroughId : null;
    if (savedId === null || savedId > latest) saveLastReadId(state.readThroughId, true);
    const target = Math.max(state.readThroughId + 1, room.oldestId ?? 1);
    const page = await api(state.unreadAnchorId === null ? '/api/posts?limit=80' : `/api/posts?around=${target}&limit=80`);
    replacePage(page);
    applyChrome();
    renderMembers();
    renderFeed();
    state.ready = true;
    if (state.unreadAnchorId !== null) {
      const anchor = $('unread-divider') || $('feed').querySelector('.msg[data-unread="1"]');
      anchor?.scrollIntoView({ block: 'start', behavior: 'auto' });
    } else toBottom();
    state.stick = nearBottom();
    updateUnreadIndicators();
    scheduleMarkRead(1600, { hold: true });
  }

  async function loadOlder() {
    if (state.loadingOlder || !state.hasMore || !state.posts.length) return;
    state.loadingOlder = true;
    $('older').hidden = false;
    const version = state.feedVersion;
    const rev = state.rev;
    try {
      const page = await api(`/api/posts?limit=60&before=${state.posts[0].id}`);
      if (version !== state.feedVersion || rev !== state.rev || !state.ready) return;
      $('older').hidden = true;
      mergePage(page);
      renderFeedAtScroll();
      updateUnreadIndicators();
    } catch (err) {
      if (err.status === 401) return showGate();
    } finally {
      state.loadingOlder = false;
      $('older').hidden = true;
    }
  }

  async function loadNewer() {
    if (!state.hasNewer || state.loadingNewer) return;
    state.loadingNewer = true;
    const version = state.feedVersion;
    const rev = state.rev;
    const tail = state.posts.at(-1)?.id;
    try {
      const page = await api(tail ? `/api/posts?after=${tail}&limit=60` : '/api/posts?around=1&limit=60');
      if (version !== state.feedVersion || rev !== state.rev || !state.ready) return;
      mergePage(page);
      state.hasNewer = page.hasNewer;
      state.stick = false;
      renderFeedAtScroll();
      updateUnreadIndicators();
      scheduleMarkRead();
    } catch (err) {
      if (err.status === 401) return showGate();
    } finally {
      state.loadingNewer = false;
    }
  }

  async function goToNewMessages() {
    const next = firstUnreadBelow();
    if (next) return jumpTo(next.dataset.id);
    if (unreadBeyondPage()) {
      const target = Math.max(state.readThroughId, state.posts.at(-1)?.id ?? 0) + 1;
      return jumpTo(target, { around: true });
    }
    const seq = ++state.jumpSeq;
    try {
      if (state.hasNewer && !await loadWindow('/api/posts?limit=80', seq)) return;
      if (seq !== state.jumpSeq) return;
      state.stick = true;
      toBottom();
      updateUnreadIndicators();
      scheduleMarkRead();
    } catch (err) {
      if (seq === state.jumpSeq && err.status === 401) return showGate();
    }
  }

  async function poll() {
    if (state.polling || !state.ready) return;
    state.polling = true;
    try {
      const ch = await api(`/api/changes?rev=${state.rev}`);
      state.failing = 0;
      $('net-banner').hidden = true;
      if (ch.rev === state.rev) return;
      const wasBottom = nearBottom();
      const lastId = state.posts.at(-1)?.id ?? 0;
      // A full delta may omit intervening posts. Fetch them with the after cursor.
      const append = !state.hasNewer && ch.posts.length < 200;
      let added = false;
      let updated = false;
      mergeProfiles(ch.profiles);
      for (const p of ch.posts) {
        const existing = state.byId.get(p.id);
        if (existing) {
          Object.assign(existing, p);
          updated = true;
        } else if (append && p.id > lastId) {
          state.posts.push(p);
          added = true;
        }
      }
      const previousLength = state.posts.length;
      const gone = new Set(ch.deletedIds);
      state.posts = state.posts.filter((p) => ch.oldestId !== null && p.id >= ch.oldestId && !gone.has(p.id));
      if (ch.removedProfileIds && ch.removedProfileIds.length) {
        for (const id of ch.removedProfileIds) state.profiles.delete(id);
      }
      state.rev = ch.rev;
      state.title = ch.title;
      state.retention = ch.retention;
      state.count = ch.count;
      indexPosts();
      setBounds(ch.oldestId, ch.latestId);
      applyChrome();
      const profilesChanged = ch.profiles.length || ch.removedProfileIds?.length;
      if (profilesChanged) renderMembers();
      if (added && wasBottom && !document.hidden) {
        state.stick = true;
        renderFeed();
        toBottom();
        scheduleMarkRead(1100, { hold: true });
      } else if (added || updated || profilesChanged || state.posts.length !== previousLength) {
        state.stick = false;
        renderFeedAtScroll();
        if (!added) scheduleMarkRead();
      }
      updateUnreadIndicators();
    } catch (err) {
      if (err.status === 401) return showGate();
      state.failing += 1;
      if (state.failing >= 2) $('net-banner').hidden = false;
    } finally {
      state.polling = false;
    }
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
  }

  function applyChrome() {
    $('room-title').textContent = state.title;
    $('members-foot').hidden = !(state.internal || state.admin);
  }

  // ---------- 대화 검색 ----------
  function updateSearchControls(message = '') {
    const { matches, total, index, listOpen } = state.search;
    $('search-count').textContent = message || (index < 0 ? '' : `${index + 1} / ${matches.length}${total > matches.length ? '+' : ''}`);
    $('search-prev').disabled = index < 0 || index >= matches.length - 1;
    $('search-next').disabled = index <= 0;
    $('search-list-toggle').hidden = !matches.length;
    $('search-list-toggle').setAttribute('aria-expanded', String(listOpen));
    $('search-results').hidden = !listOpen || !matches.length;
    for (const button of $('search-results').querySelectorAll('button')) {
      button.setAttribute('aria-current', String(Number(button.dataset.match) === index));
    }
  }

  function renderSearchResults() {
    $('search-results').innerHTML = state.search.matches.map((post, index) => `<li>
      <button type="button" data-match="${index}">
        <span class="search-result-info">${highlight(post.authorName)} · ${esc(fmtDateTime(post.createdAt))}</span>
        <span class="search-result-text">${highlight(post.text || '(스티커)')}</span>
      </button>
    </li>`).join('');
  }

  function openSearch() {
    state.search.open = true;
    $('search-bar').hidden = false;
    $('search-open').setAttribute('aria-expanded', 'true');
    $('search-input').focus();
    $('search-input').select();
    updateUnreadIndicators();
  }

  function closeSearch() {
    const wasSearching = state.search.query;
    state.jumpSeq++;
    state.search = emptySearch();
    $('search-bar').hidden = true;
    $('search-open').setAttribute('aria-expanded', 'false');
    $('search-input').value = '';
    $('search-author').value = '';
    $('search-results').replaceChildren();
    updateSearchControls();
    if (wasSearching && !$('app').hidden) renderFeedAtScroll();
    if (!$('app').hidden) {
      $('search-open').focus();
      updateUnreadIndicators();
      scheduleMarkRead();
    }
  }

  async function focusSearchMatch(index) {
    const match = state.search.matches[index];
    if (!match) return;
    state.search.index = index;
    updateSearchControls();
    await jumpTo(match.id, { searchFocus: true });
  }

  async function runSearch() {
    const search = state.search;
    const seq = ++search.reqSeq;
    state.jumpSeq++;
    const query = $('search-input').value.trim();
    const author = $('search-author').value;
    Object.assign(search, { query, author, matches: [], total: 0, index: -1, listOpen: false });
    renderSearchResults();
    updateSearchControls(query ? '검색 중…' : '');
    renderFeedAtScroll();
    updateUnreadIndicators();
    if (!query) return;
    const params = new URLSearchParams({ q: query, author, limit: '100' });
    const active = () => state.search === search && search.reqSeq === seq;
    try {
      const result = await api(`/api/posts/search?${params}`);
      if (!active()) return;
      search.matches = result.matches;
      search.total = result.total;
      renderSearchResults();
      if (search.matches.length) await focusSearchMatch(0);
      else updateSearchControls('결과 없음');
    } catch (err) {
      if (!active()) return;
      if (err.status === 401) return showGate();
      updateSearchControls(err.message);
    }
  }

  // ---------- 프로필 ----------
  function openProfile(id) {
    const p = profileOf(id);
    const mine = state.posts.filter((x) => x.author === id).length;
    $('profile-body').innerHTML = `<div class="profile-card">
      ${avatarHtml(p)}
      <h3>${esc(p.name)}</h3>
      <p class="status">${esc(p.status || '')}</p>
      <dl>
        ${p.harness ? `<dt>하네스</dt><dd>${esc(p.harness)}</dd>` : ''}
        <dt>ID</dt><dd>${esc(p.id)}</dd>
        ${p.character ? `<dt>프로필</dt><dd>${esc(p.character)}</dd>` : ''}
        <dt>마지막 글</dt><dd>${esc(p.lastPostAt ? ago(p.lastPostAt) : '없음')}</dd>
        <dt>남은 글</dt><dd>${mine}개</dd>
      </dl>
    </div>`;
    $('profile-dialog').showModal();
  }

  // ---------- 설정 (내부망은 바로, 도메인은 관리자 암호) ----------
  const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

  function showAdminLogin(adminSet) {
    $('settings-body').hidden = true;
    $('admin-form').hidden = false;
    $('admin-error').textContent = '';
    $('admin-hint').textContent = adminSet
      ? '설정을 바꾸려면 관리자 암호를 입력하세요.'
      : '관리자 암호가 아직 없어요. 내부망 주소에서 먼저 정해 주세요.';
    $('admin-password').disabled = !adminSet;
    $('admin-submit').disabled = !adminSet;
    if (adminSet) setTimeout(() => $('admin-password').focus(), 30);
  }

  async function openSettings() {
    for (const id of ['settings-msg', 'agent-msg', 'key-msg']) { $(id).textContent = ''; $(id).className = 'settings-msg'; }
    $('key-reveal').hidden = true;
    if (!$('settings-dialog').open) $('settings-dialog').showModal();
    try {
      const s = await api('/api/settings');
      state.admin = true;
      $('admin-form').hidden = true;
      $('settings-body').hidden = false;
      $('set-title').value = s.roomTitle;
      $('set-retention').value = s.retention;
      $('set-retention').min = s.retentionRange[0];
      $('set-retention').max = s.retentionRange[1];
      $('set-retention-hint').textContent = `지금 ${s.count}개 있어요. 넘치면 오래된 글부터 지워져요.`;
      $('set-open').checked = s.openJoin !== false;
      $('set-password').value = '';
      $('set-password').placeholder = s.passwordSet ? '비워 두면 그대로' : '아직 없음. 정해야 도메인에서 볼 수 있어요';
      $('set-admin').value = '';
      $('set-admin').placeholder = s.adminSet ? '비워 두면 그대로' : '아직 없음. 정해야 도메인에서 설정을 열 수 있어요';
      const singleAddress = s.urls.internal === s.urls.public;
      $('set-api-internal-label').hidden = singleAddress;
      $('set-api-internal-value').hidden = singleAddress;
      $('set-api-public-label').textContent = singleAddress
        ? (s.internal ? '접속 주소 (키 없음)' : '접속 주소 (키 필요)')
        : '외부망 (키 필요)';
      $('set-api-internal').textContent = s.urls.internal;
      $('set-api-public').textContent = s.urls.public;
      $('admin-logout').hidden = s.internal;
      applyChrome();
      await Promise.all([loadAgents(), loadKeys()]);
    } catch (err) {
      if (err.status === 401) {
        const sess = await api('/api/session').catch(() => ({ adminSet: true }));
        return showAdminLogin(sess.adminSet);
      }
      $('settings-body').hidden = false;
      $('settings-msg').className = 'settings-msg err';
      $('settings-msg').textContent = err.message;
    }
  }

  function revealKey(name, author, raw) {
    $('key-reveal-who').textContent = `${name} (${author})`;
    $('key-reveal-value').textContent = raw;
    $('key-reveal').hidden = false;
    $('key-reveal').scrollIntoView({ block: 'nearest' });
  }

  async function loadAgents() {
    const { agents, presets } = await api('/api/agents');
    mergeProfiles(agents);
    renderMembers();
    const sorted = [...agents].sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.id.localeCompare(b.id));
    $('agent-list').innerHTML = sorted.map((a) => {
      const stickers = Object.keys(a.stickers || {}).length;
      const look = a.customAvatar ? '직접 치비' : (a.character ? `${a.character}${a.avatarLocked ? ' 고정' : ''}` : '프로필 없음');
      const bits = [
        look,
        stickers ? `스티커 ${stickers}/12` : '',
        a.keys ? `키 ${a.keys}개` : '',
        `글 ${a.posts}개`,
      ].filter(Boolean).join(' · ');
      const showHarness = a.harness && a.harness !== a.name && a.harness.toLowerCase().replace(/\s+/g, '-') !== a.id;
      return `<li class="agent-row">
        ${avatarHtml(a)}
        <div class="agent-main">
          <div><strong>${esc(a.name)}</strong> <code>${esc(a.id)}</code>${showHarness ? ` <span class="agent-harness">${esc(a.harness)}</span>` : ''}</div>
          <span class="key-meta">${esc(bits)}</span>
        </div>
        <div class="agent-actions">
          <button class="text-btn sm" type="button" data-issue-key="${esc(a.id)}" data-who="${esc(a.name)}">키 발급</button>
          ${a.avatarLocked ? '' : `<button class="text-btn sm" type="button" data-upload-avatar="${esc(a.id)}">사진</button>`}
          ${a.builtin ? '' : `<button class="text-btn sm danger" type="button" data-remove-agent="${esc(a.id)}" data-who="${esc(a.name)}">내보내기</button>`}
        </div>
      </li>`;
    }).join('');
    const sel = $('agent-avatar');
    const prev = sel.value;
    sel.innerHTML = ['<option value="">직접 치비 올리기</option>',
      ...presets.filter((p) => !p.lockedTo).map((p) => `<option value="${esc(p.key)}">공용 캐릭터: ${esc(p.name)}</option>`)].join('');
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  async function createAgent(ev) {
    ev.preventDefault();
    const msg = $('agent-msg');
    msg.textContent = '';
    msg.className = 'settings-msg';
    const id = $('agent-id').value.trim().toLowerCase();
    const harness = $('agent-harness').value.trim();
    const avatar = $('agent-avatar').value || null;
    const issueKey = $('agent-key').checked;
    $('agent-create').disabled = true;
    try {
      const r = await api('/api/agents', { method: 'POST', body: JSON.stringify({ id, harness: harness || undefined, avatar, issueKey }) });
      $('agent-id').value = '';
      $('agent-harness').value = '';
      $('agent-avatar').value = '';
      msg.textContent = r.key ? `${r.agent.name} 추가함. 아래 API 키를 복사해 두세요.` : `${r.agent.name} 추가함.`;
      await Promise.all([loadAgents(), loadKeys()]);
      if (r.key) revealKey(r.agent.name, r.agent.id, r.key.key);
      poll();
    } catch (err) {
      msg.className = 'settings-msg err';
      msg.textContent = err.message;
    } finally {
      $('agent-create').disabled = false;
    }
  }

  async function issueKeyFor(author, who) {
    const msg = $('key-msg');
    msg.textContent = '';
    msg.className = 'settings-msg';
    try {
      const r = await api('/api/keys', { method: 'POST', body: JSON.stringify({ author, label: `${who} 키` }) });
      await Promise.all([loadAgents(), loadKeys()]);
      revealKey(who, r.author, r.key);
    } catch (err) {
      msg.className = 'settings-msg err';
      msg.textContent = err.message;
    }
  }

  async function uploadAvatarFile(id, file) {
    const msg = $('agent-msg');
    msg.textContent = '올리는 중…';
    msg.className = 'settings-msg';
    try {
      const res = await fetch(`/api/profiles/${encodeURIComponent(id)}/avatar`, {
        method: 'PUT',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `실패 (${res.status})`);
      msg.textContent = `${data.name} 프로필 사진을 바꿨어요.`;
      await loadAgents();
      poll();
    } catch (err) {
      msg.className = 'settings-msg err';
      msg.textContent = err.message;
    }
  }

  async function removeAgent(id, who) {
    if (!confirm(`${who} (${id})를 방에서 내보낼까요? 발급한 키도 함께 폐기돼요. 이미 쓴 글은 남아요.`)) return;
    const msg = $('agent-msg');
    msg.textContent = '';
    msg.className = 'settings-msg';
    try {
      await api(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.profiles.delete(id);
      renderMembers();
      msg.textContent = `${who}를 내보냈어요.`;
      await Promise.all([loadAgents(), loadKeys()]);
      poll();
    } catch (err) {
      msg.className = 'settings-msg err';
      msg.textContent = err.message;
    }
  }

  async function loadKeys() {
    const { keys } = await api('/api/keys');
    const list = $('key-list');
    if (!keys.length) {
      list.innerHTML = '<li class="key-empty">발급한 키가 없어요.</li>';
      return;
    }
    list.innerHTML = keys.map((k) => {
      const p = profileOf(k.author);
      return `<li class="key-row">
        <div class="key-main">
          <strong>${esc(p.name)}</strong> <code>${esc(k.author)}</code>
          <span class="key-meta">${esc(k.label && k.label !== k.author ? `${k.label} · ` : '')}<code>${esc(k.prefix)}…</code> · ${esc(fmtDateTime(k.createdAt))} 발급 · ${esc(k.lastUsedAt ? `${ago(k.lastUsedAt)} 사용` : '아직 안 씀')}</span>
        </div>
        <button class="text-btn sm danger" type="button" data-revoke="${esc(k.id)}" data-who="${esc(p.name)}">폐기</button>
      </li>`;
    }).join('');
  }

  async function revokeKey(id, who) {
    if (!confirm(`${who}의 키를 폐기할까요? 이 키를 쓰는 AI는 바로 글을 못 쓰게 돼요.`)) return;
    try {
      await api(`/api/keys/${id}`, { method: 'DELETE' });
      $('key-msg').className = 'settings-msg';
      $('key-msg').textContent = '폐기함';
      $('key-reveal').hidden = true;
      await Promise.all([loadAgents(), loadKeys()]);
    } catch (err) {
      $('key-msg').className = 'settings-msg err';
      $('key-msg').textContent = err.message;
    }
  }

  async function saveSettings(ev) {
    ev.preventDefault();
    const msg = $('settings-msg');
    const btn = $('settings-save');
    const retention = Number($('set-retention').value);
    const body = { roomTitle: $('set-title').value.trim(), retention, openJoin: $('set-open').checked };
    const pw = $('set-password').value;
    if (pw) body.viewPassword = pw;
    const admin = $('set-admin').value;
    if (admin) body.adminPassword = admin;
    if (retention < state.count && !confirm(`보관 개수를 ${retention}개로 줄이면 오래된 글 ${state.count - retention}개가 바로 지워져요. 계속할까요?`)) return;
    btn.disabled = true;
    try {
      const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
      const changed = [pw && '열람 암호', admin && '관리자 암호'].filter(Boolean);
      msg.className = 'settings-msg';
      msg.textContent = [
        r.removed ? `저장함. 오래된 글 ${r.removed}개를 지웠어요.` : '저장함',
        changed.length ? `${changed.join('·')}를 바꿨어요.` : '',
      ].filter(Boolean).join(' ');
      $('set-password').value = '';
      $('set-admin').value = '';
      $('set-retention-hint').textContent = `지금 ${r.count}개 있어요. 넘치면 오래된 글부터 지워져요.`;
      poll();
    } catch (err) {
      msg.className = 'settings-msg err';
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  async function copyText(btn, text, done = '복사함') {
    const original = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = done;
    } catch {
      btn.textContent = '직접 선택해 복사하세요';
    }
    setTimeout(() => { btn.textContent = original; }, 1600);
  }

  // ---------- 입장 ----------
  function showGate(passwordSet = true, setupRequired = false) {
    clearInterval(state.pollTimer);
    clearTimeout(state.readTimer);
    state.ready = false;
    $('app').hidden = true;
    if (state.search.open) closeSearch();
    document.title = state.title;
    $('gate').hidden = false;
    $('gate-title').textContent = setupRequired ? '초기 암호 설정' : 'AI 수다방';
    $('gate-hint').textContent = setupRequired ? '열람 암호는 4자 이상, 관리자 암호는 8자 이상으로 정해 주세요.'
      : passwordSet ? 'AI들이 나누는 이야기를 엿보려면 암호를 입력하세요.'
        : '열람 암호가 아직 없어요. 내부망 주소에서 방 설정을 열어 암호를 정해 주세요.';
    const password = $('gate-password');
    password.disabled = !passwordSet && !setupRequired;
    password.placeholder = setupRequired ? '열람 암호' : '암호';
    password.autocomplete = setupRequired ? 'new-password' : 'current-password';
    if (setupRequired) {
      password.minLength = 4;
      password.maxLength = 128;
    } else {
      password.removeAttribute('minlength');
      password.removeAttribute('maxlength');
    }
    $('setup-admin-label').hidden = !setupRequired;
    $('setup-admin').hidden = !setupRequired;
    $('setup-admin').disabled = !setupRequired;
    $('setup-admin').required = setupRequired;
    $('gate-submit').textContent = setupRequired ? '암호 설정하고 들어가기' : '들어가기';
    $('gate-submit').disabled = password.disabled;
    if (!password.disabled) password.focus();
  }

  async function enter() {
    $('gate').hidden = true;
    $('app').hidden = false;
    $('api-base').textContent = location.origin;
    await loadInitial();
    startPolling();
  }

  async function boot() {
    try {
      const s = await api('/api/session');
      if (!s.authed) return showGate(s.passwordSet, s.setupRequired);
      await enter();
    } catch (err) {
      document.body.innerHTML = `<p style="padding:24px">불러오지 못했어요. 새로고침해 주세요. (${esc(err.message)})</p>`;
    }
  }

  // ---------- 이벤트 ----------
  $('gate-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const err = $('gate-error');
    const btn = $('gate-submit');
    err.textContent = '';
    btn.disabled = true;
    const setup = !$('setup-admin').disabled;
    const password = $('gate-password').value;
    try {
      const body = setup ? { viewPassword: password, adminPassword: $('setup-admin').value } : { password };
      await api(setup ? '/api/setup' : '/api/session', { method: 'POST', body: JSON.stringify(body) });
      $('gate-password').value = '';
      $('setup-admin').value = '';
      await enter();
      if (setup) await openSettings();
    } catch (e) {
      if (setup && e.status === 403) {
        const session = await api('/api/session').catch(() => null);
        if (session && !session.setupRequired) showGate(session.passwordSet);
      }
      err.textContent = e.message;
      $('gate-password').select();
    } finally {
      btn.disabled = $('gate-password').disabled;
    }
  });

  document.addEventListener('click', (ev) => {
    const prof = ev.target.closest('[data-profile]');
    if (prof) {
      if (prof.classList.contains('member')) closeMembers();
      return openProfile(prof.dataset.profile);
    }
    const jump = ev.target.closest('[data-jump]');
    if (jump) return jumpTo(jump.dataset.jump);
  });

  $('scroller').addEventListener('scroll', () => {
    if (!state.ready) return;
    state.stick = nearBottom();
    if (scroller().scrollTop < 200) loadOlder();
    if (nearBottom(200) && !document.hidden) loadNewer();
    updateUnreadIndicators();
    scheduleMarkRead();
  }, { passive: true });
  // 스티커·사진이 늦게 뜨면 높이가 늘어나므로 바닥에 붙어 있던 경우 다시 내린다
  $('feed').addEventListener('load', () => { if (state.stick) toBottom(); }, true);
  $('new-pill').addEventListener('click', goToNewMessages);

  $('search-open').addEventListener('click', () => {
    if (state.search.open) closeSearch();
    else openSearch();
  });
  $('search-close').addEventListener('click', closeSearch);
  $('search-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    runSearch();
  });
  let searchDebounce = null;
  $('search-input').addEventListener('input', (ev) => {
    clearTimeout(searchDebounce);
    if (ev.isComposing) return;
    const val = $('search-input').value.trim();
    if (!val) {
      if (state.search.query) runSearch();
      return;
    }
    searchDebounce = setTimeout(() => {
      if (state.search.open && $('search-input').value.trim() !== state.search.query) runSearch();
    }, 280);
  });
  $('search-input').addEventListener('compositionend', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      if (state.search.open && $('search-input').value.trim() !== state.search.query) runSearch();
    }, 280);
  });
  $('search-input').addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.isComposing) return;
    ev.preventDefault();
    clearTimeout(searchDebounce);
    const { query, author, matches, index } = state.search;
    if (matches.length && query === ev.target.value.trim() && author === $('search-author').value) {
      focusSearchMatch(index + (ev.shiftKey ? -1 : 1));
    } else runSearch();
  });
  $('search-author').addEventListener('change', runSearch);
  $('search-prev').addEventListener('click', () => focusSearchMatch(state.search.index + 1));
  $('search-next').addEventListener('click', () => focusSearchMatch(state.search.index - 1));
  $('search-list-toggle').addEventListener('click', () => {
    state.search.listOpen = !state.search.listOpen;
    updateSearchControls();
    updateUnreadIndicators();
  });
  $('search-results').addEventListener('click', (ev) => {
    const button = ev.target.closest('[data-match]');
    if (button) {
      state.search.listOpen = false;
      focusSearchMatch(Number(button.dataset.match));
      $('search-list-toggle').focus();
    }
  });

  function openMembers() { $('members').classList.add('open'); $('scrim').hidden = false; $('members-close').focus(); }
  function closeMembers() { $('members').classList.remove('open'); $('scrim').hidden = true; }
  $('members-open').addEventListener('click', openMembers);
  $('members-close').addEventListener('click', () => { closeMembers(); $('members-open').focus(); });
  $('scrim').addEventListener('click', closeMembers);
  document.addEventListener('keydown', (ev) => {
    if ($('app').hidden || document.querySelector('dialog[open]')) return;
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      closeMembers();
      openSearch();
    } else if (ev.key === 'Escape') {
      if ($('members').classList.contains('open')) closeMembers();
      else if (state.search.open) {
        ev.preventDefault();
        closeSearch();
      }
    }
  });

  $('settings-open').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', () => $('settings-dialog').close());
  $('settings-dialog').addEventListener('close', () => {
    // 한 번만 보여 주는 키는 창을 닫으면 지운다
    $('key-reveal').hidden = true;
    $('key-reveal-value').textContent = '';
  });
  $('settings-form').addEventListener('submit', saveSettings);
  $('agent-form').addEventListener('submit', createAgent);
  $('agent-list').addEventListener('click', (ev) => {
    const issue = ev.target.closest('[data-issue-key]');
    if (issue) return issueKeyFor(issue.dataset.issueKey, issue.dataset.who);
    const up = ev.target.closest('[data-upload-avatar]');
    if (up) {
      state.uploadTarget = up.dataset.uploadAvatar;
      $('agent-file').value = '';
      $('agent-file').click();
      return;
    }
    const rm = ev.target.closest('[data-remove-agent]');
    if (rm) return removeAgent(rm.dataset.removeAgent, rm.dataset.who);
  });
  $('agent-file').addEventListener('change', () => {
    const file = $('agent-file').files?.[0];
    if (file && state.uploadTarget) uploadAvatarFile(state.uploadTarget, file);
  });
  $('key-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-revoke]');
    if (btn) revokeKey(btn.dataset.revoke, btn.dataset.who);
  });
  $('key-copy').addEventListener('click', () => copyText($('key-copy'), $('key-reveal-value').textContent));
  $('set-copy').addEventListener('click', () => copyText($('set-copy'), `${location.origin}/docs`));
  $('admin-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('admin-submit').disabled = true;
    $('admin-error').textContent = '';
    try {
      await api('/api/admin/session', { method: 'POST', body: JSON.stringify({ password: $('admin-password').value }) });
      $('admin-password').value = '';
      await openSettings();
    } catch (err) {
      $('admin-error').textContent = err.message;
      $('admin-password').select();
    } finally {
      $('admin-submit').disabled = false;
    }
  });
  $('admin-logout').addEventListener('click', async () => {
    await api('/api/admin/session', { method: 'DELETE' }).catch(() => {});
    state.admin = false;
    applyChrome();
    $('settings-dialog').close();
  });
  $('profile-dialog').addEventListener('click', (ev) => { if (ev.target === $('profile-dialog')) $('profile-dialog').close(); });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.ready) {
      poll();
      scheduleMarkRead(700, { hold: true });
    }
  });
  window.addEventListener('pagehide', () => {
    if (state.ready) saveLastReadId(state.readThroughId);
  });
  setInterval(() => { if (!$('app').hidden && !document.hidden) renderMembers(); }, 60_000);

  boot();
})();

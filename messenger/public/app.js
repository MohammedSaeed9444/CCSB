// مِرسال — واجهة العميل
(() => {
  const $ = (s) => document.querySelector(s);
  const LOCALE = 'ar-u-nu-latn';
  const TOKEN_KEY = 'mirsal_token';

  const state = {
    me: null,
    users: new Map(),
    chats: new Map(),
    messages: new Map(), // chatId -> []
    current: null,
    tab: 'chats',
    typing: new Map(), // chatId -> Set(username)
    replyTo: null,
  };

  const socket = io();

  // ---------- أدوات ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const linkify = (s) => esc(s).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
  const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();
  const hashColor = (s) => {
    const c = ['#e17055', '#00b894', '#0984e3', '#6c5ce7', '#e84393', '#00cec9', '#d63031', '#a29bfe'];
    let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return c[h % c.length];
  };
  const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
  function fmtDay(ts) {
    const now = Date.now();
    if (sameDay(ts, now)) return 'اليوم';
    if (sameDay(ts, now - 864e5)) return 'أمس';
    if (now - ts < 6 * 864e5) return new Date(ts).toLocaleDateString(LOCALE, { weekday: 'long' });
    return new Date(ts).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' });
  }
  function fmtListTime(ts) {
    if (sameDay(ts, Date.now())) return fmtTime(ts);
    const d = fmtDay(ts);
    return d.length > 12 ? new Date(ts).toLocaleDateString(LOCALE, { day: 'numeric', month: 'numeric', year: '2-digit' }) : d;
  }
  function lastSeenText(u) {
    if (u.online) return 'متصل الآن';
    if (!u.lastSeen) return '';
    return 'آخر ظهور ' + (sameDay(u.lastSeen, Date.now()) ? 'اليوم' : fmtDay(u.lastSeen)) + ' الساعة ' + fmtTime(u.lastSeen);
  }
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  const ICON = {
    check: '<svg viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>',
    dbl: '<svg viewBox="0 0 24 24"><path d="M18 7l-1.4-1.4-6.3 6.3 1.4 1.4zm4.2-1.4L11.7 16.2 7.5 12l-1.4 1.4 5.6 5.6 12-12zM.4 13.4 6 19l1.4-1.4L1.8 12z"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7z"/></svg>',
    reply: '<svg viewBox="0 0 24 24"><path d="M14 9V5l7 7-7 7v-4.1c-5 0-8.5 1.6-11 5.1 1-5 4-10 11-11z" transform="scale(-1 1) translate(-24 0)"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/></svg>',
    photo: '<svg viewBox="0 0 24 24"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5z"/></svg>',
  };

  function avatarHtml({ name, color, online, group }, cls = '') {
    return `<div class="avatar ${cls} ${group ? 'group' : ''}" style="background:${color}">${group ? '👥' : esc(initial(name))}${online ? '<span class="dot"></span>' : ''}</div>`;
  }

  // معلومات العرض لأي محادثة
  function chatInfo(chat) {
    if (chat.type === 'group') {
      return { name: chat.name, color: hashColor(chat.id), group: true, online: false };
    }
    const other = state.users.get(chat.members.find((m) => m !== state.me.username)) || { name: '؟', color: '#999' };
    return { name: other.name, color: other.color, online: other.online, user: other };
  }

  function statusIcon(m) {
    if (m.pending) return ICON.clock;
    const chat = state.chats.get(m.chatId);
    const others = chat ? chat.members.filter((x) => x !== m.from) : [];
    if (others.length && others.every((x) => m.readBy.includes(x))) return `<span class="read">${ICON.dbl}</span>`;
    if (others.length && others.every((x) => m.deliveredTo.includes(x))) return ICON.dbl;
    return ICON.check;
  }

  function previewText(m) {
    if (!m) return '';
    if (m.deleted) return '🚫 تم حذف هذه الرسالة';
    if (m.image && !m.text) return ICON.photo + ' صورة';
    return (m.image ? ICON.photo : '') + esc(m.text);
  }

  // ---------- المصادقة ----------
  function showAuth() {
    $('#app').classList.add('hidden');
    $('#auth').classList.remove('hidden');
    $('#authUser').focus();
  }

  $('#authForm').addEventListener('submit', (e) => {
    e.preventDefault();
    $('#authError').textContent = '';
    socket.emit('auth', {
      username: $('#authUser').value, password: $('#authPass').value, name: $('#authName').value,
    }, (res) => {
      if (res.error) return ($('#authError').textContent = res.error);
      localStorage.setItem(TOKEN_KEY, res.token);
      $('#authPass').value = '';
    });
  });

  function tryResume() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return showAuth();
    socket.emit('resume', { token }, (res) => {
      if (res.error) { localStorage.removeItem(TOKEN_KEY); showAuth(); }
    });
  }
  socket.on('connect', tryResume);
  socket.on('disconnect', () => toast('انقطع الاتصال… جارٍ إعادة المحاولة'));

  $('#logoutBtn').addEventListener('click', () => {
    if (!confirm('هل تريد تسجيل الخروج؟')) return;
    socket.emit('logout', { token: localStorage.getItem(TOKEN_KEY) });
    localStorage.removeItem(TOKEN_KEY);
    location.reload();
  });

  // ---------- البيانات الأولية ----------
  socket.on('init', ({ me, users, chats }) => {
    state.me = me;
    state.users = new Map(users.map((u) => [u.username, u]));
    state.chats = new Map(chats.map((c) => [c.id, c]));
    $('#auth').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderMe();
    renderList();
    if (state.current && state.chats.has(state.current)) openChat(state.current);
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  });

  function renderMe() {
    const u = state.users.get(state.me.username) || state.me;
    $('#meBtn').innerHTML = avatarHtml({ name: u.name, color: u.color }, 'sm');
  }

  // ---------- القائمة الجانبية ----------
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    state.tab = t.dataset.tab;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    renderList();
  }));
  $('#search').addEventListener('input', renderList);

  function renderList() {
    const q = $('#search').value.trim().toLowerCase();
    const list = $('#list');
    let html = '';

    const total = [...state.chats.values()].reduce((n, c) => n + (c.unread || 0), 0);
    $('#totalUnread').textContent = total;
    $('#totalUnread').classList.toggle('hidden', !total);
    document.title = total ? `(${total}) مِرسال` : 'مِرسال';

    if (state.tab === 'chats') {
      const chats = [...state.chats.values()]
        .filter((c) => c.last || c.type === 'group')
        .filter((c) => !q || chatInfo(c).name.toLowerCase().includes(q))
        .sort((a, b) => (b.last?.ts || b.createdAt) - (a.last?.ts || a.createdAt));
      for (const c of chats) {
        const info = chatInfo(c);
        const typers = state.typing.get(c.id);
        let last;
        if (typers && typers.size) {
          last = `<span class="typing">${c.type === 'group' ? esc(state.users.get([...typers][0])?.name) + ' ' : ''}يكتب…</span>`;
        } else if (c.last) {
          const mine = c.last.from === state.me.username && !c.last.system;
          const who = c.type === 'group' && !c.last.system ? (mine ? 'أنت: ' : esc(state.users.get(c.last.from)?.name || '') + ': ') : '';
          last = (mine && !c.last.deleted ? statusIcon(c.last) : '') + who + previewText(c.last);
        } else last = '';
        html += `<li class="item ${c.id === state.current ? 'active' : ''}" data-chat="${c.id}">
          ${avatarHtml(info)}
          <div class="item-body">
            <div class="item-row"><span class="item-name">${esc(info.name)}</span>
              <span class="item-time ${c.unread ? 'unread' : ''}">${c.last ? fmtListTime(c.last.ts) : ''}</span></div>
            <div class="item-row"><span class="item-last">${last}</span>${c.unread ? `<span class="pill">${c.unread}</span>` : ''}</div>
          </div></li>`;
      }
      if (!chats.length) html = `<li class="list-empty">${q ? 'لا توجد نتائج' : 'لا توجد محادثات بعد.<br>افتح «جهات الاتصال» وابدأ محادثة.'}</li>`;
    } else {
      const users = [...state.users.values()]
        .filter((u) => u.username !== state.me.username)
        .filter((u) => !q || u.name.toLowerCase().includes(q) || u.username.includes(q))
        .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name, 'ar'));
      html += `<li class="list-label">مستخدمو مِرسال (${users.length})</li>`;
      for (const u of users) {
        html += `<li class="item" data-user="${esc(u.username)}">
          ${avatarHtml(u)}
          <div class="item-body">
            <div class="item-row"><span class="item-name">${esc(u.name)}</span><span class="item-time" dir="ltr">@${esc(u.username)}</span></div>
            <div class="item-row"><span class="item-last">${esc(u.online ? 'متصل الآن' : u.about)}</span></div>
          </div></li>`;
      }
      if (!users.length) html += `<li class="list-empty">لا يوجد مستخدمون آخرون بعد.<br>افتح التطبيق في نافذة أخرى وأنشئ حسابًا ثانيًا للتجربة.</li>`;
    }
    list.innerHTML = html;
  }

  $('#list').addEventListener('click', (e) => {
    const li = e.target.closest('.item');
    if (!li) return;
    if (li.dataset.chat) return openChat(li.dataset.chat);
    socket.emit('open_dm', { username: li.dataset.user }, (res) => {
      if (res.error) return toast(res.error);
      if (!state.chats.has(res.chat.id)) state.chats.set(res.chat.id, res.chat);
      $('#search').value = '';
      document.querySelector('.tab[data-tab="chats"]').click();
      openChat(res.chat.id);
    });
  });

  // ---------- فتح محادثة ----------
  function openChat(chatId) {
    state.current = chatId;
    setReply(null);
    $('#emojiPanel').classList.add('hidden');
    $('#empty').classList.add('hidden');
    $('#conv').classList.remove('hidden');
    $('#app').classList.add('in-chat');
    renderHeader();
    renderList();
    $('#messages').innerHTML = '';
    socket.emit('history', { chatId }, (res) => {
      if (res.error || state.current !== chatId) return;
      state.messages.set(chatId, res.messages);
      renderMessages(true);
      markRead();
    });
    if (matchMedia('(min-width: 761px)').matches) $('#input').focus();
  }

  $('#backBtn').addEventListener('click', () => {
    state.current = null;
    $('#app').classList.remove('in-chat');
    $('#conv').classList.add('hidden');
    $('#empty').classList.remove('hidden');
    renderList();
  });

  function renderHeader() {
    const chat = state.chats.get(state.current);
    if (!chat) return;
    const info = chatInfo(chat);
    $('#chatAvatar').outerHTML = avatarHtml(info).replace('class="avatar', 'id="chatAvatar" class="avatar');
    $('#chatName').textContent = info.name;
    const typers = state.typing.get(chat.id);
    const st = $('#chatStatus');
    if (typers && typers.size) {
      st.textContent = chat.type === 'group' ? [...typers].map((u) => state.users.get(u)?.name).join('، ') + ' يكتب…' : 'يكتب…';
      st.classList.add('typing');
    } else {
      st.classList.remove('typing');
      st.textContent = chat.type === 'group'
        ? chat.members.map((u) => (u === state.me.username ? 'أنت' : state.users.get(u)?.name)).join('، ')
        : lastSeenText(info.user);
    }
  }

  // ---------- عرض الرسائل ----------
  function msgHtml(m, prev) {
    let out = '';
    if (!prev || !sameDay(prev.ts, m.ts)) out += `<div class="day">${fmtDay(m.ts)}</div>`;
    if (m.system) return out + `<div class="sys">${esc(m.text)}</div>`;

    const chat = state.chats.get(m.chatId || state.current);
    const mine = m.from === state.me.username;
    const first = !prev || prev.from !== m.from || prev.system || !sameDay(prev.ts, m.ts) || m.ts - prev.ts > 5 * 60e3;
    const sender = state.users.get(m.from);
    let body = '';
    if (chat?.type === 'group' && !mine && first) body += `<div class="who" style="color:${sender?.color}">${esc(sender?.name || m.from)}</div>`;
    if (m.deleted) {
      body += `<span class="text">🚫 ${mine ? 'لقد حذفت هذه الرسالة' : 'تم حذف هذه الرسالة'}</span>`;
    } else {
      if (m.reply) {
        const rName = m.reply.from === state.me.username ? 'أنت' : state.users.get(m.reply.from)?.name || '';
        body += `<div class="quote" data-jump="${m.reply.id}"><b>${esc(rName)}</b>${esc(m.reply.text) || '🚫 رسالة محذوفة'}</div>`;
      }
      if (m.image) body += `<img class="photo" src="${esc(m.image)}" alt="صورة" loading="lazy" />`;
      if (m.text) body += `<span class="text">${linkify(m.text)}</span>`;
    }
    const meta = `<span class="meta">${fmtTime(m.ts)}${mine && !m.deleted ? statusIcon(m) : ''}</span>`;
    const actions = m.deleted || m.pending ? '' : `<div class="actions">
        <button data-act="reply" title="رد">${ICON.reply}</button>
        ${mine ? `<button data-act="delete" title="حذف">${ICON.trash}</button>` : ''}</div>`;
    return out + `<div class="msg ${mine ? 'mine' : 'theirs'} ${first ? 'first' : ''} ${m.deleted ? 'deleted' : ''}" data-id="${m.id}">${body}${meta}${actions}</div>`;
  }

  function nearBottom() {
    const box = $('#messages');
    return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  }

  function renderMessages(forceBottom) {
    const box = $('#messages');
    const stick = forceBottom || nearBottom();
    const msgs = state.messages.get(state.current) || [];
    box.innerHTML = msgs.map((m, i) => msgHtml(m, msgs[i - 1])).join('');
    if (stick) scrollBottom();
  }
  function scrollBottom() {
    const box = $('#messages');
    box.scrollTop = box.scrollHeight;
    box.querySelectorAll('img.photo').forEach((img) => !img.complete && img.addEventListener('load', () => { box.scrollTop = box.scrollHeight; }, { once: true }));
  }

  $('#messages').addEventListener('scroll', () => $('#toBottom').classList.toggle('hidden', nearBottom()));
  $('#toBottom').addEventListener('click', scrollBottom);

  $('#messages').addEventListener('click', (e) => {
    const img = e.target.closest('img.photo');
    if (img) { $('#viewer img').src = img.src; $('#viewer').classList.remove('hidden'); return; }
    const q = e.target.closest('[data-jump]');
    if (q) {
      const el = $(`.msg[data-id="${q.dataset.jump}"]`);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.msg').dataset.id;
    const m = (state.messages.get(state.current) || []).find((x) => x.id === id);
    if (!m) return;
    if (btn.dataset.act === 'reply') setReply(m);
    if (btn.dataset.act === 'delete' && confirm('حذف هذه الرسالة لدى الجميع؟')) socket.emit('delete_message', { chatId: state.current, msgId: id });
  });
  $('#viewer').addEventListener('click', () => $('#viewer').classList.add('hidden'));

  function setReply(m) {
    state.replyTo = m;
    $('#replyBar').classList.toggle('hidden', !m);
    if (!m) return;
    $('#replyWho').textContent = m.from === state.me.username ? 'أنت' : state.users.get(m.from)?.name || '';
    $('#replyText').textContent = m.text || '📷 صورة';
    $('#input').focus();
  }
  $('#cancelReply').addEventListener('click', () => setReply(null));

  function markRead() {
    if (!state.current || document.hidden) return;
    const chat = state.chats.get(state.current);
    if (chat && chat.unread) { chat.unread = 0; renderList(); }
    socket.emit('read', { chatId: state.current });
  }
  document.addEventListener('visibilitychange', markRead);

  // ---------- الإرسال ----------
  const input = $('#input');
  function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; input.style.overflowY = input.scrollHeight > 140 ? 'auto' : 'hidden'; }
  input.addEventListener('input', () => { autoGrow(); sendTyping(true); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
  });

  let typingTimer = null, typingSent = false;
  function sendTyping(on) {
    if (!state.current) return;
    if (on && !typingSent) { socket.emit('typing', { chatId: state.current, typing: true }); typingSent = true; }
    clearTimeout(typingTimer);
    if (on) typingTimer = setTimeout(() => sendTyping(false), 2500);
    else if (typingSent) { socket.emit('typing', { chatId: state.current, typing: false }); typingSent = false; }
  }

  function send(payload) {
    const chatId = state.current;
    const tempId = 'tmp-' + Math.random().toString(36).slice(2);
    const temp = {
      id: tempId, chatId, from: state.me.username, text: payload.text || '', image: payload.preview || null,
      reply: state.replyTo ? { id: state.replyTo.id, from: state.replyTo.from, text: state.replyTo.text || '📷 صورة' } : null,
      ts: Date.now(), readBy: [], deliveredTo: [], pending: true,
    };
    const list = state.messages.get(chatId) || [];
    list.push(temp);
    state.messages.set(chatId, list);
    renderMessages(true);
    socket.emit('send', { chatId, text: payload.text, image: payload.image, replyTo: state.replyTo?.id }, (res) => {
      const arr = state.messages.get(chatId) || [];
      const i = arr.findIndex((x) => x.id === tempId);
      if (res.error) { if (i >= 0) arr.splice(i, 1); toast(res.error); }
      else if (i >= 0) {
        // إن وصلت الرسالة الحقيقية قبل الرد، احذف المؤقتة
        if (arr.some((x) => x.id === res.id)) arr.splice(i, 1); else arr[i].id = res.id;
      }
      if (state.current === chatId) renderMessages();
    });
    setReply(null);
  }

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !state.current) return;
    send({ text });
    input.value = ''; autoGrow(); sendTyping(false);
    $('#emojiPanel').classList.add('hidden');
  });

  $('#attachBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !state.current) return;
    if (!file.type.startsWith('image/')) return toast('يمكن إرسال الصور فقط');
    try {
      const dataUrl = await compressImage(file);
      const caption = input.value.trim();
      input.value = ''; autoGrow();
      send({ image: dataUrl, preview: dataUrl, text: caption });
    } catch { toast('تعذّرت قراءة الصورة'); }
  });

  // تصغير الصور الكبيرة قبل الإرسال
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const max = 1600;
        let { width: w, height: h } = img;
        if (file.type === 'image/gif' && file.size < 3.5e6) { URL.revokeObjectURL(img.src); return readAsDataUrl(file).then(resolve, reject); }
        const scale = Math.min(1, max / Math.max(w, h));
        w = Math.round(w * scale); h = Math.round(h * scale);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }
  const readAsDataUrl = (f) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });

  // ---------- الرموز التعبيرية ----------
  const EMOJI = '😀 😁 😂 🤣 😊 😍 🥰 😘 😎 🤩 🤔 🙄 😴 😢 😭 😡 🥳 😇 🙃 😉 😋 🤗 🤭 😅 😬 🥺 😱 🤯 👍 👎 👏 🙏 💪 🤝 👋 ✌️ 👌 ❤️ 🧡 💛 💚 💙 💜 🖤 💔 🔥 ✨ 🎉 🎂 🌹 🌙 ☀️ ⭐ ☕ 🍕 ⚽ 📷 🎵 ✅ ❌'.split(' ');
  $('#emojiPanel').innerHTML = EMOJI.map((e) => `<button type="button">${e}</button>`).join('');
  $('#emojiBtn').addEventListener('click', () => $('#emojiPanel').classList.toggle('hidden'));
  $('#emojiPanel').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const s = input.selectionStart ?? input.value.length, en = input.selectionEnd ?? s;
    input.value = input.value.slice(0, s) + b.textContent + input.value.slice(en);
    input.selectionStart = input.selectionEnd = s + b.textContent.length;
    input.focus(); autoGrow();
  });

  // ---------- أحداث الخادم ----------
  socket.on('message', (m) => {
    const chat = state.chats.get(m.chatId);
    if (!chat) return;
    chat.last = m;
    const mine = m.from === state.me.username;
    const typers = state.typing.get(m.chatId); if (typers) typers.delete(m.from);

    const arr = state.messages.get(m.chatId);
    if (arr && !arr.some((x) => x.id === m.id)) {
      // استبدل النسخة المؤقتة المطابقة إن وُجدت
      const tmp = mine ? arr.findIndex((x) => x.pending && x.text === m.text && !!x.image === !!m.image) : -1;
      if (tmp >= 0) arr[tmp] = m; else arr.push(m);
    }

    if (m.chatId === state.current) {
      renderMessages(mine);
      renderHeader();
      if (!mine) markRead();
    } else if (!mine) {
      chat.unread = (chat.unread || 0) + 1;
    }
    if (!mine && (m.chatId !== state.current || document.hidden)) notify(chat, m);
    renderList();
  });

  socket.on('status', ({ chatId, ids, deliveredTo, readBy }) => {
    const sets = [state.messages.get(chatId) || [], [state.chats.get(chatId)?.last].filter(Boolean)];
    for (const arr of sets) for (const m of arr) {
      if (!ids.includes(m.id)) continue;
      if (deliveredTo && !m.deliveredTo.includes(deliveredTo)) m.deliveredTo.push(deliveredTo);
      if (readBy) {
        if (!m.readBy.includes(readBy)) m.readBy.push(readBy);
        if (!m.deliveredTo.includes(readBy)) m.deliveredTo.push(readBy);
      }
    }
    if (chatId === state.current) renderMessages();
    renderList();
  });

  socket.on('deleted', ({ chatId, msgId }) => {
    const apply = (m) => { if (m && m.id === msgId) { m.deleted = true; m.text = ''; m.image = null; m.reply = null; } };
    (state.messages.get(chatId) || []).forEach(apply);
    apply(state.chats.get(chatId)?.last);
    if (chatId === state.current) renderMessages();
    renderList();
  });

  socket.on('typing', ({ chatId, username, typing }) => {
    if (!state.typing.has(chatId)) state.typing.set(chatId, new Set());
    const set = state.typing.get(chatId);
    typing ? set.add(username) : set.delete(username);
    // أمان: أزل مؤشر الكتابة تلقائيًا
    clearTimeout(set['t' + username]);
    if (typing) set['t' + username] = setTimeout(() => { set.delete(username); renderList(); if (chatId === state.current) renderHeader(); }, 6000);
    renderList();
    if (chatId === state.current) renderHeader();
  });

  socket.on('presence', (u) => {
    state.users.set(u.username, u);
    if (u.username === state.me?.username) { state.me = u; renderMe(); }
    renderList();
    if (state.current) renderHeader();
  });
  socket.on('user_joined', (u) => { state.users.set(u.username, u); renderList(); });
  socket.on('chat_created', (c) => {
    if (!state.chats.has(c.id)) state.chats.set(c.id, c);
    renderList();
  });

  // ---------- الإشعارات ----------
  let audioCtx;
  function beep() {
    try {
      audioCtx = audioCtx || new AudioContext();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(880, audioCtx.currentTime);
      o.frequency.exponentialRampToValueAtTime(1320, audioCtx.currentTime + .08);
      g.gain.setValueAtTime(.12, audioCtx.currentTime); g.gain.exponentialRampToValueAtTime(.001, audioCtx.currentTime + .25);
      o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + .26);
    } catch {}
  }
  function notify(chat, m) {
    beep();
    if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
    const info = chatInfo(chat);
    const sender = state.users.get(m.from)?.name || '';
    const n = new Notification(info.name, { body: (chat.type === 'group' ? sender + ': ' : '') + (m.text || '📷 صورة'), tag: chat.id });
    n.onclick = () => { window.focus(); openChat(chat.id); n.close(); };
  }

  // ---------- مجموعة جديدة ----------
  $('#newGroupBtn').addEventListener('click', () => {
    const others = [...state.users.values()].filter((u) => u.username !== state.me.username);
    if (!others.length) return toast('لا يوجد مستخدمون آخرون لإضافتهم بعد');
    $('#groupName').value = ''; $('#groupError').textContent = '';
    $('#groupMembers').innerHTML = others.map((u) => `<li><label><input type="checkbox" value="${esc(u.username)}" />
      ${avatarHtml(u, 'sm')}<span>${esc(u.name)}</span></label></li>`).join('');
    $('#groupDlg').showModal();
  });
  $('#groupForm').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const members = [...document.querySelectorAll('#groupMembers input:checked')].map((i) => i.value);
    socket.emit('create_group', { name: $('#groupName').value, members }, (res) => {
      if (res.error) return ($('#groupError').textContent = res.error);
      $('#groupDlg').close();
      state.chats.set(res.chat.id, res.chat);
      document.querySelector('.tab[data-tab="chats"]').click();
      openChat(res.chat.id);
    });
  });

  // ---------- الملف الشخصي ----------
  $('#meBtn').addEventListener('click', () => {
    const u = state.users.get(state.me.username) || state.me;
    $('#profileAvatar').outerHTML = avatarHtml(u, 'xl').replace('class="avatar', 'id="profileAvatar" class="avatar');
    $('#profileUser').textContent = '@' + u.username;
    $('#profileName').value = u.name;
    $('#profileAbout').value = u.about || '';
    $('#profileDlg').showModal();
  });
  $('#profileForm').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'ok') return;
    socket.emit('update_profile', { name: $('#profileName').value, about: $('#profileAbout').value }, () => toast('تم حفظ الملف الشخصي'));
  });

  // ---------- السمة ----------
  const applyTheme = (dark) => document.documentElement.classList.toggle('dark', dark);
  const saved = localStorage.getItem('mirsal_theme');
  applyTheme(saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
  $('#themeBtn').addEventListener('click', () => {
    const dark = !document.documentElement.classList.contains('dark');
    applyTheme(dark);
    localStorage.setItem('mirsal_theme', dark ? 'dark' : 'light');
  });

  // تحديث أوقات "آخر ظهور" كل دقيقة
  setInterval(() => { if (state.me) { renderList(); if (state.current) renderHeader(); } }, 60e3);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('#viewer').classList.add('hidden'); $('#emojiPanel').classList.add('hidden'); setReply(null); }
  });
})();

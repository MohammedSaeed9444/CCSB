// مِرسال — واجهة العميل (Supabase: Auth + Postgres + Realtime + Storage)
(() => {
  const $ = (s) => document.querySelector(s);
  const LOCALE = 'ar-u-nu-latn';
  const BUCKET = 'chat-images';
  const { supabaseUrl, supabaseKey } = window.MIRSAL_CONFIG;
  const sb = window.supabase.createClient(supabaseUrl, supabaseKey);

  const state = {
    me: null,               // profile
    users: new Map(),       // id -> profile (+ online)
    chats: new Map(),       // id -> { id, type, name, created_at, members: Map(user_id -> {last_read_at,last_delivered_at}), last, unread }
    messages: new Map(),    // chatId -> [msg]
    current: null,
    tab: 'chats',
    typing: new Map(),      // chatId -> Map(userId -> timeout)
    replyTo: null,
    online: new Set(),
    started: false,
  };
  let dbChannel = null, lobby = null, heartbeat = null;
  const signedUrls = new Map(); // path -> url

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
    if (!u) return '';
    if (state.online.has(u.id)) return 'متصل الآن';
    if (!u.last_seen) return '';
    const t = new Date(u.last_seen).getTime();
    return 'آخر ظهور ' + (sameDay(t, Date.now()) ? 'اليوم' : fmtDay(t)) + ' الساعة ' + fmtTime(t);
  }
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3000);
  }
  // استعلامات supabase-js لا تُنفَّذ إلا عند await/then، فهذه تُطلقها دون انتظار
  const fire = (q) => q.then(({ error }) => { if (error) console.warn(error.message); });
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // تحويل صف قاعدة البيانات إلى شكل الرسالة في الواجهة
  const toMsg = (r) => ({
    id: r.id, chatId: r.chat_id, from: r.sender_id, text: r.body || '', imagePath: r.image_path,
    replyTo: r.reply_to, system: r.is_system, deleted: r.deleted, ts: new Date(r.created_at).getTime(),
  });

  const ICON = {
    check: '<svg viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>',
    dbl: '<svg viewBox="0 0 24 24"><path d="M18 7l-1.4-1.4-6.3 6.3 1.4 1.4zm4.2-1.4L11.7 16.2 7.5 12l-1.4 1.4 5.6 5.6 12-12zM.4 13.4 6 19l1.4-1.4L1.8 12z"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7z"/></svg>',
    reply: '<svg viewBox="0 0 24 24"><path d="M14 9V5l7 7-7 7v-4.1c-5 0-8.5 1.6-11 5.1 1-5 4-10 11-11z" transform="scale(-1 1) translate(-24 0)"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z"/></svg>',
    photo: '<svg viewBox="0 0 24 24"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5z"/></svg>',
  };

  function avatarHtml({ name, color, online, group }, cls = '') {
    return `<div class="avatar ${cls} ${group ? 'group' : ''}" style="background:${esc(color)}">${group ? '👥' : esc(initial(name))}${online ? '<span class="dot"></span>' : ''}</div>`;
  }

  function chatInfo(chat) {
    if (chat.type === 'group') return { name: chat.name, color: hashColor(chat.id), group: true, online: false };
    const otherId = [...chat.members.keys()].find((m) => m !== state.me.id);
    const other = state.users.get(otherId) || { name: '؟', color: '#999' };
    return { name: other.name, color: other.color, online: state.online.has(otherId), user: other };
  }

  function statusIcon(m) {
    if (m.pending) return ICON.clock;
    const chat = state.chats.get(m.chatId);
    if (!chat) return ICON.check;
    const others = [...chat.members.entries()].filter(([uid]) => uid !== m.from).map(([, v]) => v);
    if (!others.length) return ICON.check;
    if (others.every((v) => new Date(v.last_read_at).getTime() >= m.ts)) return `<span class="read">${ICON.dbl}</span>`;
    if (others.every((v) => new Date(v.last_delivered_at).getTime() >= m.ts)) return ICON.dbl;
    return ICON.check;
  }

  function previewText(m) {
    if (!m) return '';
    if (m.deleted) return '🚫 تم حذف هذه الرسالة';
    if (m.imagePath && !m.text) return ICON.photo + ' صورة';
    return (m.imagePath ? ICON.photo : '') + esc(m.text);
  }

  // ---------- المصادقة ----------
  let authMode = 'login';
  document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => {
    authMode = b.dataset.mode;
    document.querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.signup-only').forEach((el) => el.classList.toggle('hidden', authMode !== 'signup'));
    $('#authUser').required = authMode === 'signup';
    $('#authSubmit').textContent = authMode === 'signup' ? 'إنشاء الحساب' : 'دخول';
    $('#authPass').autocomplete = authMode === 'signup' ? 'new-password' : 'current-password';
    $('#authError').textContent = ''; $('#authInfo').classList.add('hidden');
  }));

  const AUTH_ERRORS = {
    'Invalid login credentials': 'البريد الإلكتروني أو كلمة المرور غير صحيحة',
    'Email not confirmed': 'لم يتم تأكيد بريدك الإلكتروني بعد. افتح رسالة التأكيد في بريدك.',
    'User already registered': 'هذا البريد مسجّل مسبقًا، استخدم «تسجيل الدخول»',
    'Database error saving new user': 'تعذّر إنشاء الحساب: اسم المستخدم محجوز أو غير صالح',
  };
  const authErr = (e) => AUTH_ERRORS[e.message] || e.message;

  function showAuth() {
    $('#app').classList.add('hidden');
    $('#auth').classList.remove('hidden');
  }

  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#authSubmit');
    $('#authError').textContent = ''; $('#authInfo').classList.add('hidden');
    const email = $('#authEmail').value.trim();
    const password = $('#authPass').value;
    btn.disabled = true;
    try {
      if (authMode === 'login') {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else {
        const username = $('#authUser').value.trim().toLowerCase();
        const name = $('#authName').value.trim() || username;
        if (!/^[a-z0-9_.]{3,24}$/.test(username)) throw new Error('اسم المستخدم يجب أن يكون 3-24 حرفًا إنجليزيًا أو أرقامًا');
        const { data: taken, error: tErr } = await sb.rpc('username_taken', { p_username: username });
        if (tErr) throw tErr;
        if (taken) throw new Error('اسم المستخدم محجوز، اختر اسمًا آخر');
        const { data, error } = await sb.auth.signUp({
          email, password, options: { data: { username, name }, emailRedirectTo: location.origin + location.pathname },
        });
        if (error) throw error;
        if (!data.session) {
          $('#authInfo').textContent = 'تم إنشاء الحساب! أرسلنا رابط تأكيد إلى بريدك الإلكتروني، افتحه ثم سجّل الدخول.';
          $('#authInfo').classList.remove('hidden');
        }
      }
      $('#authPass').value = '';
    } catch (err) {
      $('#authError').textContent = authErr(err);
    } finally { btn.disabled = false; }
  });

  sb.auth.onAuthStateChange((event, session) => {
    if (session?.user) {
      setTimeout(() => start(session.user), 0);
    } else if (event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') {
      stop();
      showAuth();
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    if (!confirm('هل تريد تسجيل الخروج؟')) return;
    await touchLastSeen();
    await sb.auth.signOut({ scope: 'local' }); // هذا الجهاز فقط
    location.reload();
  });

  // ---------- التشغيل ----------
  async function start(user) {
    // onAuthStateChange قد يطلق أكثر من حدث عند الدخول؛ نشغّل مرة واحدة فقط
    if (state.started) return;
    state.started = true;
    const [{ data: profiles, error: pErr }] = await Promise.all([sb.from('profiles').select('*')]);
    if (pErr) { toast('تعذّر تحميل البيانات: ' + pErr.message); state.started = false; return; }
    state.users = new Map(profiles.map((p) => [p.id, p]));
    state.me = state.users.get(user.id);
    if (!state.me) { toast('لم يُعثر على ملفك الشخصي'); state.started = false; return; }
    setSupportUser({ id: user.id, name: state.me.name, username: state.me.username, email: user.email });

    await loadChats();
    $('#auth').classList.add('hidden');
    $('#app').classList.remove('hidden');
    renderMe();
    renderList();
    subscribe();
    fire(sb.rpc('mark_delivered'));
    touchLastSeen();
    heartbeat = setInterval(touchLastSeen, 60e3);
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  }

  function stop() {
    setSupportUser(null);
    state.started = false;
    state.me = null; // لا تحديث لـ last_seen بعد الخروج
    clearInterval(heartbeat);
    sb.removeAllChannels();
    dbChannel = lobby = null;
  }

  // يُخبر نافذة الدعم (RD) بالمستخدم الحالي ليظهر اسمه للموظفين بدل «Visitor».
  function setSupportUser(u) {
    window.mirsalSupportUser = u;
    if (window.Widget && typeof window.Widget.setUser === 'function') window.Widget.setUser(u);
  }

  function touchLastSeen() {
    if (!state.me) return Promise.resolve();
    return fire(sb.from('profiles').update({ last_seen: new Date().toISOString() }).eq('id', state.me.id));
  }
  window.addEventListener('pagehide', touchLastSeen);

  async function loadChats() {
    const { data, error } = await sb.rpc('my_chats');
    if (error) return toast('تعذّر تحميل المحادثات: ' + error.message);
    const next = new Map();
    for (const c of data) {
      next.set(c.id, {
        id: c.id, type: c.type, name: c.name, created_at: new Date(c.created_at).getTime(),
        members: new Map((c.members || []).map((m) => [m.user_id, m])),
        last: c.last_message ? toMsg(c.last_message) : null,
        unread: c.unread || 0,
      });
    }
    state.chats = next;
  }
  const refreshChats = debounce(async () => {
    await loadChats(); renderList();
    if (state.current && state.chats.has(state.current)) renderHeader();
  }, 250);

  function renderMe() {
    $('#meBtn').innerHTML = avatarHtml({ name: state.me.name, color: state.me.color }, 'sm');
  }

  // ---------- Realtime ----------
  function subscribe() {
    dbChannel = sb.channel('db-changes')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (p) => onMessage(toMsg(p.new)))
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, (p) => onMessageUpdate(toMsg(p.new)))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_members', filter: `user_id=eq.${state.me.id}` }, refreshChats)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_members' }, (p) => onReceipt(p.new))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, (p) => onProfile(p.new))
      .subscribe();

    lobby = sb.channel('lobby', { config: { private: true, presence: { key: state.me.id }, broadcast: { self: false } } })
      .on('presence', { event: 'sync' }, () => {
        state.online = new Set(Object.keys(lobby.presenceState()));
        renderList(); if (state.current) renderHeader();
      })
      .on('broadcast', { event: 'typing' }, ({ payload }) => onTyping(payload))
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') await lobby.track({ at: Date.now() });
      });
  }

  const deliveredSoon = debounce(() => fire(sb.rpc('mark_delivered')), 400);

  function onMessage(m) {
    const chat = state.chats.get(m.chatId);
    if (!chat) return refreshChats();
    const mine = m.from === state.me.id;
    chat.last = m;
    stopTyping(m.chatId, m.from);

    const arr = state.messages.get(m.chatId);
    if (arr && !arr.some((x) => x.id === m.id)) {
      const tmp = mine ? arr.findIndex((x) => x.pending && x.text === m.text && !!x.imagePath === !!m.imagePath) : -1;
      if (tmp >= 0) arr[tmp] = m; else arr.push(m);
    }

    if (!mine && !m.system) deliveredSoon();
    if (m.chatId === state.current) {
      renderMessages(mine);
      if (!mine) markRead();
    } else if (!mine && !m.system) {
      chat.unread = (chat.unread || 0) + 1;
    }
    if (!mine && !m.system && (m.chatId !== state.current || document.hidden)) notify(chat, m);
    renderList();
  }

  function onMessageUpdate(m) {
    const arr = state.messages.get(m.chatId) || [];
    const i = arr.findIndex((x) => x.id === m.id);
    if (i >= 0) arr[i] = m;
    const chat = state.chats.get(m.chatId);
    if (chat?.last?.id === m.id) chat.last = m;
    if (m.chatId === state.current) renderMessages();
    renderList();
  }

  function onReceipt(row) {
    const chat = state.chats.get(row.chat_id);
    if (!chat) return;
    chat.members.set(row.user_id, row);
    if (row.chat_id === state.current) renderMessages();
    renderList();
  }

  function onProfile(p) {
    if (!p?.id) return;
    state.users.set(p.id, p);
    if (p.id === state.me.id) { state.me = p; renderMe(); }
    renderList();
    if (state.current) renderHeader();
  }

  // ---------- مؤشر الكتابة ----------
  function onTyping({ chatId, userId, typing }) {
    if (!state.chats.has(chatId)) return;
    if (!state.typing.has(chatId)) state.typing.set(chatId, new Map());
    const map = state.typing.get(chatId);
    clearTimeout(map.get(userId));
    if (typing) map.set(userId, setTimeout(() => stopTyping(chatId, userId), 6000));
    else map.delete(userId);
    renderList(); if (chatId === state.current) renderHeader();
  }
  function stopTyping(chatId, userId) {
    const map = state.typing.get(chatId);
    if (!map || !map.has(userId)) return;
    clearTimeout(map.get(userId)); map.delete(userId);
    renderList(); if (chatId === state.current) renderHeader();
  }
  const typersOf = (chatId) => [...(state.typing.get(chatId)?.keys() || [])];

  // ---------- القائمة الجانبية ----------
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    state.tab = t.dataset.tab;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
    renderList();
  }));
  $('#search').addEventListener('input', renderList);

  function renderList() {
    if (!state.me) return;
    const q = $('#search').value.trim().toLowerCase();
    let html = '';

    const total = [...state.chats.values()].reduce((n, c) => n + (c.unread || 0), 0);
    $('#totalUnread').textContent = total;
    $('#totalUnread').classList.toggle('hidden', !total);
    document.title = total ? `(${total}) مِرسال` : 'مِرسال';

    if (state.tab === 'chats') {
      const chats = [...state.chats.values()]
        .filter((c) => c.last || c.type === 'group')
        .filter((c) => !q || chatInfo(c).name.toLowerCase().includes(q))
        .sort((a, b) => (b.last?.ts || b.created_at) - (a.last?.ts || a.created_at));
      for (const c of chats) {
        const info = chatInfo(c);
        const typers = typersOf(c.id);
        let last = '';
        if (typers.length) {
          last = `<span class="typing">${c.type === 'group' ? esc(state.users.get(typers[0])?.name) + ' ' : ''}يكتب…</span>`;
        } else if (c.last) {
          const mine = c.last.from === state.me.id && !c.last.system;
          const who = c.type === 'group' && !c.last.system ? (mine ? 'أنت: ' : esc(state.users.get(c.last.from)?.name || '') + ': ') : '';
          last = (mine && !c.last.deleted ? statusIcon(c.last) : '') + who + previewText(c.last);
        }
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
        .filter((u) => u.id !== state.me.id)
        .filter((u) => !q || u.name.toLowerCase().includes(q) || u.username.includes(q))
        .sort((a, b) => (state.online.has(b.id) - state.online.has(a.id)) || a.name.localeCompare(b.name, 'ar'));
      html += `<li class="list-label">مستخدمو مِرسال (${users.length})</li>`;
      for (const u of users) {
        const on = state.online.has(u.id);
        html += `<li class="item" data-user="${u.id}">
          ${avatarHtml({ ...u, online: on })}
          <div class="item-body">
            <div class="item-row"><span class="item-name">${esc(u.name)}</span><span class="item-time" dir="ltr">@${esc(u.username)}</span></div>
            <div class="item-row"><span class="item-last">${esc(on ? 'متصل الآن' : u.about)}</span></div>
          </div></li>`;
      }
      if (!users.length) html += `<li class="list-empty">لا يوجد مستخدمون آخرون بعد.<br>ادعُ أصدقاءك لإنشاء حسابات.</li>`;
    }
    $('#list').innerHTML = html;
  }

  $('#list').addEventListener('click', async (e) => {
    const li = e.target.closest('.item');
    if (!li) return;
    if (li.dataset.chat) return openChat(li.dataset.chat);
    const { data: chatId, error } = await sb.rpc('get_or_create_dm', { p_other: li.dataset.user });
    if (error) return toast(error.message);
    if (!state.chats.has(chatId)) await loadChats();
    $('#search').value = '';
    document.querySelector('.tab[data-tab="chats"]').click();
    openChat(chatId);
  });

  // ---------- فتح محادثة ----------
  async function openChat(chatId) {
    state.current = chatId;
    setReply(null);
    $('#emojiPanel').classList.add('hidden');
    $('#empty').classList.add('hidden');
    $('#conv').classList.remove('hidden');
    $('#app').classList.add('in-chat');
    renderHeader();
    renderList();
    $('#messages').innerHTML = '';
    if (matchMedia('(min-width: 761px)').matches) $('#input').focus();

    const { data, error } = await sb.from('messages').select('*')
      .eq('chat_id', chatId).order('created_at', { ascending: false }).limit(300);
    if (error) return toast(error.message);
    if (state.current !== chatId) return;
    // ادمج مع أي رسائل وصلت أثناء التحميل
    const loaded = data.reverse().map(toMsg);
    const extra = (state.messages.get(chatId) || []).filter((m) => !loaded.some((x) => x.id === m.id) && m.ts >= (loaded.at(-1)?.ts || 0));
    state.messages.set(chatId, [...loaded, ...extra]);
    renderMessages(true);
    markRead();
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
    const typers = typersOf(chat.id);
    const st = $('#chatStatus');
    if (typers.length) {
      st.textContent = chat.type === 'group' ? typers.map((u) => state.users.get(u)?.name).join('، ') + ' يكتب…' : 'يكتب…';
      st.classList.add('typing');
    } else {
      st.classList.remove('typing');
      st.textContent = chat.type === 'group'
        ? [...chat.members.keys()].map((u) => (u === state.me.id ? 'أنت' : state.users.get(u)?.name)).join('، ')
        : lastSeenText(info.user);
    }
  }

  // ---------- عرض الرسائل ----------
  function findMsg(chatId, id) { return (state.messages.get(chatId) || []).find((x) => x.id === id); }

  function msgHtml(m, prev) {
    let out = '';
    if (!prev || !sameDay(prev.ts, m.ts)) out += `<div class="day">${fmtDay(m.ts)}</div>`;
    if (m.system) return out + `<div class="sys">${esc(m.text)}</div>`;

    const chat = state.chats.get(m.chatId);
    const mine = m.from === state.me.id;
    const first = !prev || prev.from !== m.from || prev.system || !sameDay(prev.ts, m.ts) || m.ts - prev.ts > 5 * 60e3;
    const sender = state.users.get(m.from);
    let body = '';
    if (chat?.type === 'group' && !mine && first) body += `<div class="who" style="color:${esc(sender?.color)}">${esc(sender?.name || '؟')}</div>`;
    if (m.deleted) {
      body += `<span class="text">🚫 ${mine ? 'لقد حذفت هذه الرسالة' : 'تم حذف هذه الرسالة'}</span>`;
    } else {
      if (m.replyTo) {
        const r = findMsg(m.chatId, m.replyTo);
        const rName = !r ? '' : r.from === state.me.id ? 'أنت' : state.users.get(r.from)?.name || '';
        const rText = !r ? 'رسالة سابقة' : r.deleted ? '🚫 رسالة محذوفة' : (r.text || '📷 صورة');
        body += `<div class="quote" data-jump="${m.replyTo}"><b>${esc(rName)}</b>${esc(rText)}</div>`;
      }
      if (m.localImage) body += `<img class="photo" src="${m.localImage}" alt="صورة" />`;
      else if (m.imagePath) body += `<img class="photo" data-path="${esc(m.imagePath)}" alt="صورة" />`;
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
    if (!state.current) return;
    const box = $('#messages');
    const stick = forceBottom || nearBottom();
    const msgs = state.messages.get(state.current) || [];
    box.innerHTML = msgs.map((m, i) => msgHtml(m, msgs[i - 1])).join('');
    loadImages(stick);
    if (stick) box.scrollTop = box.scrollHeight;
  }

  // الصور في حاوية خاصة: نطلب روابط موقّعة مؤقتة
  async function loadImages(stick) {
    const imgs = [...document.querySelectorAll('#messages img[data-path]')];
    const missing = [...new Set(imgs.map((i) => i.dataset.path).filter((p) => !signedUrls.has(p)))];
    if (missing.length) {
      const { data } = await sb.storage.from(BUCKET).createSignedUrls(missing, 3600);
      (data || []).forEach((d) => d.signedUrl && signedUrls.set(d.path, d.signedUrl));
    }
    const box = $('#messages');
    document.querySelectorAll('#messages img[data-path]').forEach((img) => {
      const url = signedUrls.get(img.dataset.path);
      if (url && img.src !== url) {
        img.src = url;
        if (stick) img.addEventListener('load', () => { box.scrollTop = box.scrollHeight; }, { once: true });
      }
    });
  }
  setInterval(() => signedUrls.clear(), 50 * 60e3);

  $('#messages').addEventListener('scroll', () => $('#toBottom').classList.toggle('hidden', nearBottom()));
  $('#toBottom').addEventListener('click', () => { const b = $('#messages'); b.scrollTop = b.scrollHeight; });

  $('#messages').addEventListener('click', (e) => {
    const img = e.target.closest('img.photo');
    if (img?.src) { $('#viewer img').src = img.src; $('#viewer').classList.remove('hidden'); return; }
    const q = e.target.closest('[data-jump]');
    if (q) {
      const el = $(`.msg[data-id="${q.dataset.jump}"]`);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const m = findMsg(state.current, btn.closest('.msg').dataset.id);
    if (!m) return;
    if (btn.dataset.act === 'reply') setReply(m);
    if (btn.dataset.act === 'delete' && confirm('حذف هذه الرسالة لدى الجميع؟')) {
      sb.rpc('delete_message', { p_id: m.id }).then(({ error }) => error && toast(error.message));
    }
  });
  $('#viewer').addEventListener('click', () => $('#viewer').classList.add('hidden'));

  function setReply(m) {
    state.replyTo = m;
    $('#replyBar').classList.toggle('hidden', !m);
    if (!m) return;
    $('#replyWho').textContent = m.from === state.me.id ? 'أنت' : state.users.get(m.from)?.name || '';
    $('#replyText').textContent = m.text || '📷 صورة';
    $('#input').focus();
  }
  $('#cancelReply').addEventListener('click', () => setReply(null));

  function markRead() {
    if (!state.current || document.hidden) return;
    const chat = state.chats.get(state.current);
    if (chat && chat.unread) { chat.unread = 0; renderList(); }
    fire(sb.rpc('mark_read', { p_chat: state.current }));
  }
  document.addEventListener('visibilitychange', markRead);

  // ---------- الإرسال ----------
  const input = $('#input');
  function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; input.style.overflowY = input.scrollHeight > 140 ? 'auto' : 'hidden'; }
  input.addEventListener('input', () => { autoGrow(); sendTyping(true); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
  });

  let typingTimer = null, typingChat = null;
  function sendTyping(on) {
    if (!lobby) return;
    if (on && !typingChat && state.current) {
      typingChat = state.current;
      lobby.send({ type: 'broadcast', event: 'typing', payload: { chatId: typingChat, userId: state.me.id, typing: true } });
    }
    clearTimeout(typingTimer);
    if (on) typingTimer = setTimeout(() => sendTyping(false), 2500);
    else if (typingChat) {
      lobby.send({ type: 'broadcast', event: 'typing', payload: { chatId: typingChat, userId: state.me.id, typing: false } });
      typingChat = null;
    }
  }

  async function send({ text = '', blob = null, localImage = null }) {
    const chatId = state.current;
    const replyTo = state.replyTo?.id || null;
    const tempId = 'tmp-' + Math.random().toString(36).slice(2);
    const temp = { id: tempId, chatId, from: state.me.id, text, imagePath: blob ? 'pending' : null, localImage, replyTo, ts: Date.now(), pending: true };
    const list = state.messages.get(chatId) || [];
    list.push(temp);
    state.messages.set(chatId, list);
    renderMessages(true);
    setReply(null);

    const fail = (msg) => {
      const arr = state.messages.get(chatId) || [];
      const i = arr.findIndex((x) => x.id === tempId);
      if (i >= 0) arr.splice(i, 1);
      if (state.current === chatId) renderMessages();
      toast(msg);
    };

    let imagePath = null;
    if (blob) {
      imagePath = `${chatId}/${crypto.randomUUID()}.jpg`;
      const { error } = await sb.storage.from(BUCKET).upload(imagePath, blob, { contentType: blob.type || 'image/jpeg' });
      if (error) return fail('تعذّر رفع الصورة: ' + error.message);
      signedUrls.delete(imagePath);
      temp.imagePath = imagePath;
    }

    const { data, error } = await sb.from('messages')
      .insert({ chat_id: chatId, sender_id: state.me.id, body: text, image_path: imagePath, reply_to: replyTo })
      .select().single();
    if (error) return fail('تعذّر الإرسال: ' + error.message);

    const real = toMsg(data);
    const arr = state.messages.get(chatId) || [];
    const i = arr.findIndex((x) => x.id === tempId);
    if (arr.some((x) => x.id === real.id)) { if (i >= 0) arr.splice(i, 1); }
    else if (i >= 0) arr[i] = { ...real, localImage };
    const chat = state.chats.get(chatId);
    if (chat && (!chat.last || chat.last.ts <= real.ts)) chat.last = real;
    if (state.current === chatId) renderMessages();
    renderList();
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
      const { blob, url } = await compressImage(file);
      const caption = input.value.trim();
      input.value = ''; autoGrow();
      send({ text: caption, blob, localImage: url });
    } catch { toast('تعذّرت قراءة الصورة'); }
  });

  // تصغير الصورة إلى 1600px كحد أقصى وتحويلها إلى JPEG
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const max = 1600;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        c.toBlob((blob) => (blob ? resolve({ blob, url: URL.createObjectURL(blob) }) : reject()), 'image/jpeg', 0.85);
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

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
    const others = [...state.users.values()].filter((u) => u.id !== state.me.id);
    if (!others.length) return toast('لا يوجد مستخدمون آخرون لإضافتهم بعد');
    $('#groupName').value = ''; $('#groupError').textContent = '';
    $('#groupMembers').innerHTML = others.map((u) => `<li><label><input type="checkbox" value="${u.id}" />
      ${avatarHtml(u, 'sm')}<span>${esc(u.name)}</span></label></li>`).join('');
    $('#groupDlg').showModal();
  });
  $('#groupForm').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const members = [...document.querySelectorAll('#groupMembers input:checked')].map((i) => i.value);
    if (!members.length) return ($('#groupError').textContent = 'اختر عضوًا واحدًا على الأقل');
    const { data: chatId, error } = await sb.rpc('create_group', { p_name: $('#groupName').value, p_members: members });
    if (error) return ($('#groupError').textContent = error.message);
    $('#groupDlg').close();
    await loadChats();
    document.querySelector('.tab[data-tab="chats"]').click();
    openChat(chatId);
  });

  // ---------- الملف الشخصي ----------
  $('#meBtn').addEventListener('click', () => {
    const u = state.me;
    $('#profileAvatar').outerHTML = avatarHtml(u, 'xl').replace('class="avatar', 'id="profileAvatar" class="avatar');
    $('#profileUser').textContent = '@' + u.username;
    $('#profileName').value = u.name;
    $('#profileAbout').value = u.about || '';
    $('#profileDlg').showModal();
  });
  $('#profileForm').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    const name = $('#profileName').value.trim(), about = $('#profileAbout').value.trim();
    const { error } = await sb.from('profiles').update({ name, about }).eq('id', state.me.id);
    if (error) return toast(error.message);
    onProfile({ ...state.me, name, about });
    toast('تم حفظ الملف الشخصي');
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

  setInterval(() => { if (state.me) { renderList(); if (state.current) renderHeader(); } }, 60e3);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { $('#viewer').classList.add('hidden'); $('#emojiPanel').classList.add('hidden'); setReply(null); }
  });
})();

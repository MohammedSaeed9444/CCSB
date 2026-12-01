// مِرسال — خادم المراسلة الفورية
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

// ---------- التخزين ----------
let db = { users: {}, tokens: {}, chats: {}, messages: {} };
if (fs.existsSync(DATA_FILE)) {
  try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; }
  catch (e) { console.error('تعذر قراءة data.json، سيتم البدء من جديد'); }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE, JSON.stringify(db), (err) => err && console.error(err));
  }, 300);
}

// ---------- أدوات ----------
const COLORS = ['#e17055', '#00b894', '#0984e3', '#6c5ce7', '#fdcb6e', '#e84393', '#00cec9', '#d63031', '#a29bfe', '#fab1a0'];
const id = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const dmId = (a, b) => 'dm:' + [a, b].sort().join('|');
const clean = (s, max) => String(s ?? '').trim().slice(0, max);

function publicUser(u) {
  return { username: u.username, name: u.name, color: u.color, about: u.about || '', lastSeen: u.lastSeen, online: online.has(u.username) };
}

function ensureDm(a, b) {
  const cid = dmId(a, b);
  if (!db.chats[cid]) {
    db.chats[cid] = { id: cid, type: 'dm', members: [a, b].sort(), createdAt: Date.now() };
    db.messages[cid] = [];
  }
  return db.chats[cid];
}

function chatSummary(chat, me) {
  const msgs = db.messages[chat.id] || [];
  const last = msgs[msgs.length - 1] || null;
  const unread = msgs.filter((m) => m.from !== me && !m.readBy.includes(me) && !m.system).length;
  return { ...chat, last, unread };
}

function chatsFor(username) {
  return Object.values(db.chats)
    .filter((c) => c.members.includes(username))
    .map((c) => chatSummary(c, username));
}

// ---------- الخادم ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d' }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: MAX_IMAGE_BYTES * 1.5 });

const online = new Map(); // username -> عدد الاتصالات

function emitToChat(chat, event, payload) {
  chat.members.forEach((m) => io.to('user:' + m).emit(event, payload));
}

function broadcastPresence(username) {
  const u = db.users[username];
  if (u) io.emit('presence', publicUser(u));
}

// عند اتصال مستخدم: علّم رسائله المعلقة كمُستلمة
function markDelivered(username) {
  for (const chat of Object.values(db.chats)) {
    if (!chat.members.includes(username)) continue;
    const changed = [];
    for (const m of db.messages[chat.id]) {
      if (m.from !== username && !m.system && !m.deliveredTo.includes(username)) {
        m.deliveredTo.push(username);
        changed.push(m.id);
      }
    }
    if (changed.length) emitToChat(chat, 'status', { chatId: chat.id, ids: changed, deliveredTo: username });
  }
  save();
}

io.on('connection', (socket) => {
  let me = null;

  function login(username) {
    me = username;
    socket.join('user:' + me);
    online.set(me, (online.get(me) || 0) + 1);
    socket.emit('init', {
      me: publicUser(db.users[me]),
      users: Object.values(db.users).map(publicUser),
      chats: chatsFor(me),
    });
    broadcastPresence(me);
    markDelivered(me);
  }

  socket.on('auth', ({ username, password, name } = {}, cb = () => {}) => {
    username = clean(username, 24).toLowerCase();
    password = String(password || '');
    if (!/^[a-z0-9_\.]{3,24}$/.test(username)) return cb({ error: 'اسم المستخدم يجب أن يكون 3-24 حرفًا إنجليزيًا أو أرقامًا' });
    if (password.length < 4) return cb({ error: 'كلمة المرور قصيرة جدًا (4 أحرف على الأقل)' });

    let u = db.users[username];
    if (u) {
      if (hashPw(password, u.salt) !== u.hash) return cb({ error: 'كلمة المرور غير صحيحة' });
    } else {
      const salt = id();
      u = db.users[username] = {
        username,
        name: clean(name, 40) || username,
        color: COLORS[Object.keys(db.users).length % COLORS.length],
        about: 'مرحبًا! أنا أستخدم مِرسال.',
        salt,
        hash: hashPw(password, salt),
        lastSeen: Date.now(),
      };
      io.emit('user_joined', publicUser(u));
    }
    const token = id() + id();
    db.tokens[token] = username;
    save();
    cb({ token });
    login(username);
  });

  socket.on('resume', ({ token } = {}, cb = () => {}) => {
    const username = db.tokens[token];
    if (!username || !db.users[username]) return cb({ error: 'انتهت الجلسة' });
    cb({ ok: true });
    login(username);
  });

  socket.on('logout', ({ token } = {}) => { delete db.tokens[token]; save(); });

  // ---- كل ما يلي يتطلب تسجيل الدخول ----
  const authed = (fn) => (...args) => { if (me) fn(...args); };

  socket.on('update_profile', authed(({ name, about } = {}, cb = () => {}) => {
    const u = db.users[me];
    if (name !== undefined) u.name = clean(name, 40) || u.name;
    if (about !== undefined) u.about = clean(about, 140);
    save();
    broadcastPresence(me);
    cb({ ok: true });
  }));

  socket.on('open_dm', authed(({ username } = {}, cb = () => {}) => {
    if (!db.users[username] || username === me) return cb({ error: 'مستخدم غير موجود' });
    const chat = ensureDm(me, username);
    save();
    cb({ chat: chatSummary(chat, me) });
  }));

  socket.on('create_group', authed(({ name, members } = {}, cb = () => {}) => {
    name = clean(name, 50);
    if (!name) return cb({ error: 'أدخل اسم المجموعة' });
    const list = [...new Set([me, ...(members || []).filter((m) => db.users[m])])];
    if (list.length < 2) return cb({ error: 'اختر عضوًا واحدًا على الأقل' });
    const cid = 'g:' + id();
    const chat = db.chats[cid] = { id: cid, type: 'group', name, members: list, admin: me, createdAt: Date.now() };
    db.messages[cid] = [{
      id: id(), from: me, system: true, ts: Date.now(), readBy: [], deliveredTo: [],
      text: `أنشأ ${db.users[me].name} المجموعة «${name}»`,
    }];
    save();
    list.forEach((m) => io.to('user:' + m).emit('chat_created', chatSummary(chat, m)));
    cb({ chat: chatSummary(chat, me) });
  }));

  socket.on('history', authed(({ chatId } = {}, cb = () => {}) => {
    const chat = db.chats[chatId];
    if (!chat || !chat.members.includes(me)) return cb({ error: 'محادثة غير موجودة' });
    cb({ messages: db.messages[chatId].slice(-300) });
  }));

  socket.on('send', authed(({ chatId, text, image, replyTo } = {}, cb = () => {}) => {
    const chat = db.chats[chatId];
    if (!chat || !chat.members.includes(me)) return cb({ error: 'محادثة غير موجودة' });
    text = clean(text, 4000);

    let imageUrl = null;
    if (image) {
      const match = /^data:image\/(png|jpe?g|gif|webp);base64,(.+)$/.exec(image);
      if (!match) return cb({ error: 'صيغة صورة غير مدعومة' });
      const buf = Buffer.from(match[2], 'base64');
      if (buf.length > MAX_IMAGE_BYTES) return cb({ error: 'الصورة أكبر من 4 ميغابايت' });
      const file = id() + '.' + match[1].replace('jpeg', 'jpg');
      fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
      imageUrl = '/uploads/' + file;
    }
    if (!text && !imageUrl) return cb({ error: 'رسالة فارغة' });

    let reply = null;
    if (replyTo) {
      const orig = db.messages[chatId].find((m) => m.id === replyTo);
      if (orig) reply = { id: orig.id, from: orig.from, text: orig.deleted ? '' : (orig.text || '📷 صورة') };
    }

    // أول رسالة في محادثة خاصة: عرّف الطرف الآخر بالمحادثة أولًا
    if (chat.type === 'dm' && db.messages[chatId].length === 0) {
      chat.members.filter((m) => m !== me).forEach((m) => io.to('user:' + m).emit('chat_created', chatSummary(chat, m)));
    }

    const deliveredTo = chat.members.filter((m) => m !== me && online.has(m));
    const msg = { id: id(), chatId, from: me, text, image: imageUrl, reply, ts: Date.now(), readBy: [], deliveredTo };
    db.messages[chatId].push(msg);
    save();
    emitToChat(chat, 'message', msg);
    cb({ ok: true, id: msg.id });
  }));

  socket.on('read', authed(({ chatId } = {}) => {
    const chat = db.chats[chatId];
    if (!chat || !chat.members.includes(me)) return;
    const ids = [];
    for (const m of db.messages[chatId]) {
      if (m.from !== me && !m.system && !m.readBy.includes(me)) {
        m.readBy.push(me);
        if (!m.deliveredTo.includes(me)) m.deliveredTo.push(me);
        ids.push(m.id);
      }
    }
    if (ids.length) { save(); emitToChat(chat, 'status', { chatId, ids, readBy: me }); }
  }));

  socket.on('delete_message', authed(({ chatId, msgId } = {}) => {
    const chat = db.chats[chatId];
    if (!chat || !chat.members.includes(me)) return;
    const m = db.messages[chatId].find((x) => x.id === msgId);
    if (!m || m.from !== me || m.deleted) return;
    m.deleted = true; m.text = ''; m.image = null; m.reply = null;
    save();
    emitToChat(chat, 'deleted', { chatId, msgId });
  }));

  socket.on('typing', authed(({ chatId, typing } = {}) => {
    const chat = db.chats[chatId];
    if (!chat || !chat.members.includes(me)) return;
    chat.members.filter((m) => m !== me).forEach((m) =>
      io.to('user:' + m).emit('typing', { chatId, username: me, typing: !!typing }));
  }));

  socket.on('disconnect', () => {
    if (!me) return;
    const n = (online.get(me) || 1) - 1;
    if (n <= 0) {
      online.delete(me);
      db.users[me].lastSeen = Date.now();
      save();
      broadcastPresence(me);
    } else online.set(me, n);
  });
});

server.listen(PORT, () => {
  console.log(`مِرسال يعمل على http://localhost:${PORT}`);
});

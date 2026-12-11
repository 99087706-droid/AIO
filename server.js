const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });

fs.mkdirSync('uploads', { recursive: true });
app.use(express.json({ limit: '100kb' }));
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// ---------- Storage (simple JSON file) ----------
const DB_FILE = 'db.json';
let db = { users: {}, posts: [], messages: [], follows: {}, family: {} };
if (fs.existsSync(DB_FILE)) db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE)));
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db));

const tokens = {};   // token -> username
const online = {};   // username -> socket id
const clean = s => String(s || '').slice(0, 500);

function needUser(req, res, next) {
  const u = tokens[(req.headers.authorization || '').replace('Bearer ', '')];
  if (!u) return res.status(401).json({ error: 'Please log in.' });
  req.user = u;
  next();
}

// ---------- Accounts ----------
app.post('/signup', async (req, res) => {
  const username = String(req.body.username || '').toLowerCase().trim();
  const password = String(req.body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username must be 3 to 20 letters, numbers, or underscores.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (db.users[username]) return res.status(400).json({ error: 'That username is taken.' });
  db.users[username] = { hash: await bcrypt.hash(password, 10), bio: '', color: '#ff2d55', displayName: username };
  save();
  const token = crypto.randomBytes(24).toString('hex');
  tokens[token] = username;
  res.json({ token, username });
});

app.post('/login', async (req, res) => {
  const username = String(req.body.username || '').toLowerCase().trim();
  const user = db.users[username];
  if (!user || !(await bcrypt.compare(String(req.body.password || ''), user.hash))) return res.status(400).json({ error: 'Wrong username or password.' });
  const token = crypto.randomBytes(24).toString('hex');
  tokens[token] = username;
  res.json({ token, username });
});

app.get('/profile/:name', needUser, (req, res) => {
  const u = db.users[req.params.name.toLowerCase()];
  if (!u) return res.status(404).json({ error: 'No such user.' });
  res.json({ username: req.params.name, bio: u.bio, color: u.color, displayName: u.displayName,
    posts: db.posts.filter(p => p.user === req.params.name.toLowerCase()) });
});

app.post('/profile', needUser, (req, res) => {
  const u = db.users[req.user];
  u.bio = clean(req.body.bio);
  u.displayName = clean(req.body.displayName) || req.user;
  if (/^#[0-9a-fA-F]{6}$/.test(req.body.color)) u.color = req.body.color;
  save();
  res.json({ ok: true });
});

// ---------- Videos and feed ----------
const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^video\//.test(file.mimetype))
});

app.post('/post', needUser, upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Please choose a video file.' });
  const post = { id: crypto.randomBytes(6).toString('hex'), user: req.user, caption: clean(req.body.caption),
    file: '/uploads/' + req.file.filename, likes: [], comments: [], time: Date.now() };
  db.posts.unshift(post);
  save();
  res.json(post);
});

app.get('/feed', needUser, (req, res) => {
  const following = db.follows[req.user] || [];
  const list = req.query.type === 'friends' ? db.posts.filter(p => following.includes(p.user) || p.user === req.user) : db.posts;
  res.json(list.slice(0, 50));
});

app.post('/like/:id', needUser, (req, res) => {
  const p = db.posts.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const i = p.likes.indexOf(req.user);
  if (i >= 0) p.likes.splice(i, 1); else p.likes.push(req.user);
  save();
  res.json({ likes: p.likes.length });
});

app.post('/comment/:id', needUser, (req, res) => {
  const p = db.posts.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found.' });
  p.comments.push({ user: req.user, text: clean(req.body.text) });
  save();
  res.json(p.comments);
});

app.post('/follow/:name', needUser, (req, res) => {
  const target = req.params.name.toLowerCase();
  if (!db.users[target] || target === req.user) return res.status(400).json({ error: 'Cannot follow that user.' });
  db.follows[req.user] = db.follows[req.user] || [];
  if (!db.follows[req.user].includes(target)) db.follows[req.user].push(target);
  save();
  res.json({ ok: true });
});

// ---------- Family location sharing ----------
// A person shares their location only with usernames they add to their own family list.
app.post('/family/add', needUser, (req, res) => {
  const target = String(req.body.username || '').toLowerCase();
  if (!db.users[target] || target === req.user) return res.status(400).json({ error: 'Cannot add that user.' });
  db.family[req.user] = db.family[req.user] || { sharesWith: [], location: null };
  if (!db.family[req.user].sharesWith.includes(target)) db.family[req.user].sharesWith.push(target);
  save();
  res.json({ ok: true });
});

app.post('/family/location', needUser, (req, res) => {
  const { lat, lng } = req.body;
  if (typeof lat !== 'number' || typeof lng !== 'number') return res.status(400).json({ error: 'Bad location.' });
  db.family[req.user] = db.family[req.user] || { sharesWith: [], location: null };
  db.family[req.user].location = { lat, lng, time: Date.now() };
  save();
  res.json({ ok: true });
});

app.get('/family/locations', needUser, (req, res) => {
  const out = [];
  for (const [name, info] of Object.entries(db.family)) {
    if (info.sharesWith.includes(req.user) && info.location) out.push({ username: name, ...info.location });
  }
  res.json(out);
});

// ---------- Texting inbox ----------
app.get('/messages/:name', needUser, (req, res) => {
  const other = req.params.name.toLowerCase();
  res.json(db.messages.filter(m => (m.from === req.user && m.to === other) || (m.from === other && m.to === req.user)).slice(-200));
});

app.get('/inbox', needUser, (req, res) => {
  const names = new Set();
  db.messages.forEach(m => { if (m.from === req.user) names.add(m.to); if (m.to === req.user) names.add(m.from); });
  res.json([...names]);
});

// ---------- Live sockets: texting and call signaling ----------
io.use((socket, next) => {
  const u = tokens[socket.handshake.auth.token];
  if (!u) return next(new Error('not logged in'));
  socket.username = u;
  next();
});

io.on('connection', socket => {
  online[socket.username] = socket.id;

  socket.on('text', ({ to, message }) => {
    to = String(to || '').toLowerCase();
    if (!db.users[to] || typeof message !== 'string' || !message.trim()) return;
    const m = { from: socket.username, to, message: message.slice(0, 2000), time: Date.now() };
    db.messages.push(m);
    save();
    if (online[to]) io.to(online[to]).emit('text', m);
  });

  socket.on('call-signal', ({ to, data }) => {
    const target = online[String(to || '').toLowerCase()];
    if (target) io.to(target).emit('call-signal', { from: socket.username, data });
    else socket.emit('system', to + ' is offline.');
  });

  socket.on('disconnect', () => { if (online[socket.username] === socket.id) delete online[socket.username]; });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Running on port ' + PORT));

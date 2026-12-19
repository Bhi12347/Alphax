const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '');
const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

if (!BOT_TOKEN || !MONGO_URI || !ADMIN_USERNAME || !ADMIN_PASSWORD || !ADMIN_ID) {
    console.error('❌ Missing env: BOT_TOKEN, MONGO_URI, ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_ID required.');
    process.exit(1);
}

const WEBHOOK_SECRET = crypto.createHash('sha256').update('wh' + BOT_TOKEN).digest('hex').slice(0, 32);

// ---------- REWARDS ----------
const WELCOME_BONUS = 100;   // 🎁 Bonus (pehli baar verify hone par)
const REF_BONUS = 500;       // 👥 Referrals
const TASK_REWARD = 250;     // ✅ Tasks (per task)
const AD_REWARD = 50;        // 📺 Per ad (50 $SHIBA)
const AD_DAILY_LIMIT = 0;    // 0 = unlimited ads
const REF_NEED_ADS = 3;      // referral tab count ho jab naya user itne ads dekhe (0 = verify par hi)

// ---------- TAP & EARN ----------
const TAP_REWARD = 0.5;        // 1 tap = 0.5 $SHIBA
const TAP_DAILY_CAP = 200;     // ek din ki max earning ($SHIBA)
const TAP_MAX_TPS = 12;        // insani limit: taps / second

const MIN_WITHDRAW = 5000;
const REQ_REFS = 4;          // withdraw ke liye kam az kam referrals
const REQ_ADS = 4;           // withdraw ke liye kam az kam ads
const AD_WATCH_MS = 15 * 1000; // ad kam az kam 15 second dekhna lazmi
const BOT_USERNAME = 'AlphaXEarnTg_bot';
const PAYMENT_CHANNEL = '@paymentchanneluta'; // bot is channel ka admin hona chahiye
// Group par bhi bhejna ho to Render env mein PAYMENT_GROUP_ID daalein (e.g. -1001234567890 ya @groupusername)
const POST_TARGETS = [PAYMENT_CHANNEL, process.env.PAYMENT_GROUP_ID].filter(Boolean);

// YouTube: Submit ke kitni der baad Claim allowed hoga (instant click abuse rokne ke liye).
const YT_CLAIM_DELAY = 10 * 1000;

// Verification ke liye channels (app khulne par dono join hone zaroori)
const VERIFY_CHANNELS = [
    { id: '@updatechanneluta', name: 'Channel 1' },
    { id: '@paymentchanneluta', name: 'Channel 2' }
];

// Telegram task (auto verify)
const TASK_CHANNEL = { id: '@cryptotech16', name: 'Telegram Channel 2' };

// YouTube tasks (Open -> Submit -> Claim)
const YT_TASKS = ['yt1', 'yt2'];

const WELCOME_TEXT = '🔥 <b>Welcome to AlphaX!</b>\n\n' +
    '👆 Tap & Earn: tap the coin and collect $SHIBA every day.\n\n' +
    '🎁 Complete tasks, watch ads and invite friends to earn extra rewards.\n\n' +
    '💰 Earn more by staying active and completing daily activities.\n\n' +
    '👇 Join our official channels and then open the bot to get started!\n\n' +
    '🚀 Start earning with AlphaX today!';

mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ MongoDB connected'))
    .catch(err => { console.error('❌ MongoDB error:', err.message); process.exit(1); });

const User = mongoose.model('User', new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    username: { type: String, default: 'User' },
    balance: { type: Number, default: 0 },
    isVerified: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false },
    welcomeGiven: { type: Boolean, default: false },
    adsWatched: { type: Number, default: 0 },
    adDay: { type: String, default: '' },
    adToday: { type: Number, default: 0 },
    // Tap & Earn (UTC din ke hisaab se reset)
    tapDay: { type: String, default: '' },
    tapToday: { type: Number, default: 0 },
    tapLastAt: { type: Number, default: 0 },
    tasks: {
        tg2: { type: Boolean, default: false },
        yt1: { type: Boolean, default: false },
        yt2: { type: Boolean, default: false }
    },
    referredBy: { type: String, default: null },
    refCredited: { type: Boolean, default: false },
    referrals: { type: Array, default: [] },
    totalWithdrawn: { type: Number, default: 0 },
    withdrawals: { type: Array, default: [] },
    createdAt: { type: Number, default: Date.now }
}));

// userId unique: ek user ki ek waqt mein sirf ek pending withdrawal
const PendingRequest = mongoose.model('PendingRequest', new mongoose.Schema({
    reqId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },
    address: { type: String, required: true }
}));

// YouTube pending claim: userId unique => ek user ka ek waqt mein sirf ek pending claim.
const PendingClaim = mongoose.model('PendingClaim', new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    task: { type: String, required: true },
    createdAt: { type: Number, default: Date.now }
}));

// Ad session: Open dabane par banta hai, Claim par check hota hai ke 15 second guzar chuke hain.
const AdSession = mongoose.model('AdSession', new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    adNo: { type: Number, default: 1 },
    startedAt: { type: Number, default: Date.now }
}));

// ---------- MULTIPLE ACCOUNT DETECTION (1 device = 1 account) ----------
const DEVICE_LOCK = true;
// FP_LOCK=false (recommended): sirf deviceId se check. Same model ke alag phones galat block nahi hote.
const FP_LOCK = false;

const Device = mongoose.model('Device', new mongoose.Schema({
    deviceId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    fp: { type: String, default: '', index: true },
    fp2: { type: String, default: '', index: true },
    ip: { type: String, default: '' },
    createdAt: { type: Number, default: Date.now },
    lastSeen: { type: Number, default: Date.now }
}));

// Blocked attempts: admin "Reset Device" se blocked user ko unblock karne ke liye
const Blocked = mongoose.model('Blocked', new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    deviceId: { type: String, default: '' },
    at: { type: Number, default: Date.now }
}));

// IPv6 ke liye pehle 4 groups (/64), IPv4 poora
function normIp(ip) {
    ip = String(ip || '').replace(/^::ffff:/, '');
    if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':');
    return ip;
}

// 1 mobile = 1 account  ->  "pehla account jeetta hai"
// returns null (ok) | 'conflict' | 'missing'
async function deviceConflict(userId, deviceId, fp, fp2, ip) {
    if (!deviceId || deviceId.length < 8 || deviceId.length > 100) return 'missing';

    const or = [{ deviceId }];
    if (FP_LOCK && fp && ip) or.push({ fp, ip });

    const others = await Device.find({ userId: { $ne: userId }, $or: or }, { createdAt: 1 });
    const mine = await Device.findOne({ deviceId, userId });

    if (others.length) {
        if (!mine) return 'conflict';
        const oldestOther = Math.min(...others.map(o => o.createdAt));
        if (mine.createdAt >= oldestOther) return 'conflict';
    }

    if (!mine) {
        try { await Device.create({ deviceId, userId, fp, fp2, ip }); }
        catch (e) {
            const d = await Device.findOne({ deviceId });
            if (d && d.userId !== userId) return 'conflict';
        }
    } else if (mine.fp !== fp || mine.fp2 !== fp2 || mine.ip !== ip) {
        await Device.updateOne({ deviceId, userId }, { $set: { fp, fp2, ip, lastSeen: Date.now() } });
    }
    return null;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wrap = fn => (req, res, next) => fn(req, res, next).catch(e => {
    console.log('Error:', e);
    res.status(500).json({ ok: false, error: 'Server error' });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const toMicroless = x => Math.round(Number(x) * 100) / 100;   // 2 decimal tak

// Ek user ke tap requests ek ke baad ek chalte hain (double-credit / race se bachao)
const locks = new Map();
async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const cur = new Promise(r => { release = r; });
    const chain = prev.then(() => cur);
    locks.set(key, chain);
    await prev;
    try { return await fn(); }
    finally { release(); if (locks.get(key) === chain) locks.delete(key); }
}

async function tg(method, body) {
    try {
        const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(8000)
        });
        return await r.json();
    } catch (e) {
        console.log('Telegram error:', method, e.message);
        return { ok: false, description: e.message };
    }
}

const sendMsg = (chat_id, text, reply_markup, html = true) =>
    tg('sendMessage', { chat_id, text, reply_markup, ...(html ? { parse_mode: 'HTML' } : {}) });

// "member hai" wala jawab 3 minute yaad rakho (har tap par Telegram call na ho)
const memberCache = new Map();
const MEMBER_CACHE_MS = 3 * 60 * 1000;

// true = member, false = not member, null = Telegram error
async function isMember(channel, userId, noCache = false) {
    const key = channel + ':' + userId;
    if (!noCache && memberCache.get(key) > Date.now()) return true;
    const r = await tg('getChatMember', { chat_id: channel, user_id: Number(userId) });
    if (!r.ok) {
        console.log('getChatMember failed for', channel, r.description || '');
        return null;
    }
    const s = r.result.status;
    const ok = ['member', 'administrator', 'creator'].includes(s) || (s === 'restricted' && r.result.is_member === true);
    if (memberCache.size > 50000) memberCache.clear();
    if (ok) memberCache.set(key, Date.now() + MEMBER_CACHE_MS);
    else memberCache.delete(key);
    return ok;
}

// Verification: dono channels check. returns { ok, missing } ya { error }
async function checkVerifyChannels(userId, noCache = false) {
    const missing = [];
    for (const ch of VERIFY_CHANNELS) {
        const m = await isMember(ch.id, userId, noCache);
        if (m === null) return { error: 'Channel check failed' };
        if (!m) missing.push(ch.name);
    }
    return { ok: missing.length === 0, missing };
}

// Telegram security check (YouTube / Ads / Tap par use hota hai)
async function telegramGuard(user, noCache = false) {
    if (!user.isVerified) return 'Please verify channels first.';
    const c = await checkVerifyChannels(user.id, noCache);
    if (c.error) return 'Could not verify right now, please try again shortly';
    if (!c.ok) {
        await User.updateOne({ id: user.id }, { isVerified: false });
        return 'Must join all channels and tap Check again.';
    }
    return null;
}

function validateInitData(initData) {
    if (!initData || initData.length > 4096) return null;
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
    try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}

function displayName(u) { return u.username ? `@${u.username}` : (u.first_name || 'User'); }

async function auth(req, res, next) {
    try {
        const u = validateInitData(req.headers['x-init-data']);
        if (!u || !u.id) return res.status(401).json({ ok: false, error: 'Please open via bot.' });
        const id = String(u.id);
        const user = await User.findOneAndUpdate(
            { id },
            { $set: { username: displayName(u) } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        if (user.isBanned) return res.status(403).json({ ok: false, banned: true, error: 'Your account is banned.' });

        if (DEVICE_LOCK) {
            const dev = await deviceConflict(
                id,
                String(req.headers['x-device-id'] || '').trim(),
                String(req.headers['x-device-fp'] || '').trim().slice(0, 64),
                String(req.headers['x-device-fp2'] || '').trim().slice(0, 64),
                normIp(req.ip)
            );
            if (dev === 'conflict') {
                const did = String(req.headers['x-device-id'] || '').trim().slice(0, 100);
                Blocked.updateOne({ userId: id }, { $set: { deviceId: did, at: Date.now() } }, { upsert: true }).catch(() => {});
                return res.status(403).json({ ok: false, code: 'MULTI_ACCOUNT', error: 'Multiple account detected. Only one account per device is allowed.' });
            }
            if (dev === 'missing') {
                return res.status(400).json({ ok: false, error: 'Please reopen the app from the bot.' });
            }
        }

        req.user = user;
        next();
    } catch (e) {
        console.log('Auth error:', e);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
}

// Aaj ka tap total (naya UTC din = reset)
function tapTodayOf(u) {
    return u.tapDay === utcDay() ? (Number(u.tapToday) || 0) : 0;
}

// Aaj ke ads (naya UTC din = reset)
function adTodayOf(u) {
    return u.adDay === utcDay() ? (Number(u.adToday) || 0) : 0;
}

// Referrer ko reward: sirf ek baar, jab naya user verified ho aur REF_NEED_ADS ads dekh chuka ho
async function creditReferral(userId) {
    const claimed = await User.findOneAndUpdate(
        { id: userId, isVerified: true, referredBy: { $ne: null }, refCredited: false, adsWatched: { $gte: REF_NEED_ADS } },
        { refCredited: true }
    );
    if (!claimed) return;
    const ref = await User.findOneAndUpdate({ id: claimed.referredBy }, {
        $inc: { balance: REF_BONUS },
        $push: {
            referrals: {
                $each: [{ id: userId, date: new Date().toISOString(), bonus: REF_BONUS }],
                $position: 0
            }
        }
    });
    if (ref) sendMsg(ref.id, `🎁 <b>New referral joined!</b>\nUser ID: <code>${esc(userId)}</code>\n+${REF_BONUS} $SHIBA added to your balance.`);
}

// proof: YouTube pending claim | ad: pending ad session
function publicUser(u, pending, adSession) {
    return {
        id: u.id,
        username: u.username,
        balance: u.balance,
        serverTime: Date.now(),
        isVerified: u.isVerified,
        adsWatched: u.adsWatched || 0,
        adReward: AD_REWARD,
        dailyAds: AD_DAILY_LIMIT ? { today: adTodayOf(u), limit: AD_DAILY_LIMIT } : null,
        refNeedAds: REF_NEED_ADS,
        tap: {
            today: tapTodayOf(u),
            cap: TAP_DAILY_CAP,
            reward: TAP_REWARD
        },
        tasks: {
            tg2: !!(u.tasks && u.tasks.tg2),
            yt1: !!(u.tasks && u.tasks.yt1),
            yt2: !!(u.tasks && u.tasks.yt2)
        },
        proof: pending ? { task: pending.task, status: 'ready' } : null,
        ad: adSession ? { adNo: adSession.adNo, startedAt: adSession.startedAt } : null,
        referrals: u.referrals,
        withdrawals: u.withdrawals.slice(0, 50)
    };
}

async function userView(u) {
    const [p, a] = await Promise.all([
        PendingClaim.findOne({ userId: u.id }),
        AdSession.findOne({ userId: u.id })
    ]);
    return publicUser(u, p, a);
}

// CORS: mini app kisi bhi host se khule, API calls kaam karein
app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-init-data, x-device-id, x-device-fp, x-device-fp2');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send('OK'));
app.get('/api/ping', (req, res) => res.json({ ok: true, version: 'v15-ad50-tap200' }));

// ---------- USER API ----------

app.post('/api/me', auth, wrap(async (req, res) => {
    let u = req.user;
    if (u.isVerified) {
        const r = await checkVerifyChannels(u.id);
        if (r.ok === false) {
            await User.updateOne({ id: u.id }, { isVerified: false });
            u = await User.findOne({ id: u.id });
        }
    }
    res.json({ ok: true, data: await userView(u) });
}));

app.post('/api/verify', auth, wrap(async (req, res) => {
    const u = req.user;
    const r = await checkVerifyChannels(u.id);
    if (r.error) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!r.ok) return res.json({ ok: false, missing: r.missing, error: 'Must join all channels and tap Check again.' });

    await User.updateOne({ id: u.id }, { isVerified: true });

    // Welcome bonus: sirf ek baar (atomic)
    let bonus = 0;
    const wb = await User.findOneAndUpdate(
        { id: u.id, welcomeGiven: { $ne: true } },
        { $set: { welcomeGiven: true }, $inc: { balance: WELCOME_BONUS } }
    );
    if (wb) bonus = WELCOME_BONUS;

    await creditReferral(u.id);
    const fresh = await User.findOne({ id: u.id });
    res.json({ ok: true, bonus, data: await userView(fresh) });
}));

// ---------- TAP & EARN ----------
// Client taps ka batch bhejta hai: { taps: n }. Server daily cap aur taps/second limit enforce karta hai.
app.post('/api/tap', auth, wrap(async (req, res) => {
    const u = req.user;
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const taps = Math.floor(Number(req.body.taps));
    if (!Number.isFinite(taps) || taps < 1 || taps > 100) return res.json({ ok: false, error: 'Invalid request' });

    const r = await withLock('tap:' + u.id, async () => {
        const now = Date.now();
        const fresh = await User.findOne({ id: u.id });
        const todayTotal = tapTodayOf(fresh);

        if (todayTotal >= TAP_DAILY_CAP) {
            return { error: 'Daily limit reached. Come back tomorrow!', u: fresh };
        }

        // Insani raftaar: pichle batch ke baad jitne seconds guzre, utne hi taps allow
        const elapsed = Math.min(now - (fresh.tapLastAt || 0), 10000);
        const allowed = Math.floor(elapsed / 1000 * TAP_MAX_TPS) + 3;
        const countTaps = Math.min(taps, allowed);
        if (countTaps <= 0) return { error: 'Too fast, slow down.', u: fresh };

        // Daily cap ke andar hi credit
        const remaining = TAP_DAILY_CAP - todayTotal;
        const earn = toMicroless(Math.min(countTaps * TAP_REWARD, remaining));

        const upd = await User.findOneAndUpdate(
            { id: u.id },
            {
                $set: { tapDay: utcDay(now), tapToday: toMicroless(todayTotal + earn), tapLastAt: now },
                $inc: { balance: earn }
            },
            { new: true }
        );
        return { u: upd };
    });

    if (r.error) {
        return res.json({ ok: false, error: r.error, data: await userView(r.u) });
    }
    res.json({ ok: true, data: await userView(r.u) });
}));

// Telegram Channel 2 task: membership server check karta hai
app.post('/api/task', auth, wrap(async (req, res) => {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    if (taskId !== 'tg2') return res.json({ ok: false, error: 'Invalid task' });
    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });

    const m = await isMember(TASK_CHANNEL.id, u.id);
    if (m === null) return res.json({ ok: false, error: 'Could not verify right now, please try again shortly' });
    if (!m) return res.json({ ok: false, error: 'Please join the channel first!' });

    const done = await User.findOneAndUpdate(
        { id: u.id, 'tasks.tg2': { $ne: true } },
        { $set: { 'tasks.tg2': true }, $inc: { balance: TASK_REWARD } },
        { new: true }
    );
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(done) });
}));

// ---------- YOUTUBE TASKS (Open -> Submit -> Claim) ----------

async function ytSubmit(req, res) {
    const u = req.user;
    const taskId = String(req.body.taskId || '');
    if (!YT_TASKS.includes(taskId)) return res.json({ ok: false, error: 'Invalid task' });

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    if (u.tasks && u.tasks[taskId]) return res.json({ ok: false, error: 'Task already claimed.' });

    const existing = await PendingClaim.findOne({ userId: u.id });
    if (existing) {
        if (existing.task === taskId) {
            return res.json({ ok: true, alreadySubmitted: true, data: await userView(u) });
        }
        return res.json({ ok: false, error: 'Please claim your pending reward first.', data: await userView(u) });
    }

    try {
        await PendingClaim.create({ userId: u.id, task: taskId, createdAt: Date.now() });
    } catch (e) {
        return res.json({ ok: false, error: 'Please claim your pending reward first.' });
    }
    res.json({ ok: true, data: await userView(u) });
}

async function ytClaim(req, res) {
    const u = req.user;

    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const pending = await PendingClaim.findOne({ userId: u.id });
    if (!pending) return res.json({ ok: false, error: 'Nothing to claim. Tap Submit first.' });

    const wait = pending.createdAt + YT_CLAIM_DELAY - Date.now();
    if (wait > 0) {
        return res.json({ ok: false, error: `Please wait ${Math.ceil(wait / 1000)}s and try again.` });
    }

    const pr = await PendingClaim.findOneAndDelete({ userId: u.id, task: pending.task });
    if (!pr) return res.json({ ok: false, error: 'Nothing to claim. Tap Submit first.' });

    const key = `tasks.${pr.task}`;
    const done = await User.findOneAndUpdate(
        { id: u.id, [key]: { $ne: true } },
        { $set: { [key]: true }, $inc: { balance: TASK_REWARD } },
        { new: true }
    );
    if (!done) return res.json({ ok: false, error: 'Task already claimed.' });
    res.json({ ok: true, data: await userView(done) });
}

app.post('/api/yt/submit', auth, wrap(ytSubmit));
app.post('/api/yt/claim', auth, wrap(ytClaim));
app.post('/api/proof/start', auth, wrap(ytSubmit));
app.post('/api/proof/claim', auth, wrap(ytClaim));

// ---------- ADS (unlimited, per ad 50 $SHIBA, 15 second watch lazmi) ----------
// 1) Start: user Open dabata hai -> server time note karta hai
// 2) Claim: 15 second se pehle claim REJECT, baad mein reward + session delete

app.post('/api/ad/start', auth, wrap(async (req, res) => {
    const u = req.user;
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });
    if (AD_DAILY_LIMIT && adTodayOf(u) >= AD_DAILY_LIMIT) {
        return res.json({ ok: false, error: 'Daily ad limit reached. Come back tomorrow!', data: await userView(u) });
    }

    const adNo = Math.max(1, Math.min(1e9, Math.floor(Number(req.body.adNo)) || 1));
    await AdSession.findOneAndUpdate(
        { userId: u.id },
        { $set: { adNo, startedAt: Date.now() } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, data: await userView(u) });
}));

app.post('/api/ad/claim', auth, wrap(async (req, res) => {
    const u = req.user;
    const guard = await telegramGuard(u);
    if (guard) return res.json({ ok: false, error: guard });

    const s = await AdSession.findOne({ userId: u.id });
    if (!s) return res.json({ ok: false, error: 'Please open the ad first.' });

    const wait = s.startedAt + AD_WATCH_MS - Date.now();
    if (wait > 0) {
        return res.json({ ok: false, error: `Please watch the ad fully. ${Math.ceil(wait / 1000)}s remaining.`, data: await userView(u) });
    }

    // Atomic delete: double-click par bhi reward sirf ek baar
    const del = await AdSession.findOneAndDelete({ userId: u.id, startedAt: s.startedAt });
    if (!del) return res.json({ ok: false, error: 'Please open the ad first.' });

    const done = await withLock('ad:' + u.id, async () => {
        const fresh = await User.findOne({ id: u.id });
        const today = adTodayOf(fresh);
        if (AD_DAILY_LIMIT && today >= AD_DAILY_LIMIT) return null;
        return User.findOneAndUpdate(
            { id: u.id },
            { $set: { adDay: utcDay(), adToday: today + 1 }, $inc: { balance: AD_REWARD, adsWatched: 1 } },
            { new: true }
        );
    });
    if (!done) return res.json({ ok: false, error: 'Daily ad limit reached. Come back tomorrow!' });

    // Reward ho chuka hai: referral mein masla aaye to bhi claim fail na ho
    await creditReferral(u.id).catch(e => console.log('Referral error:', e.message));
    res.json({ ok: true, data: await userView(done) });
}));

// User ad se jaldi wapas aa gaya -> session cancel
app.post('/api/ad/cancel', auth, wrap(async (req, res) => {
    await AdSession.deleteOne({ userId: req.user.id });
    res.json({ ok: true, data: await userView(req.user) });
}));

// ---------- WITHDRAW ----------

app.post('/api/withdraw', auth, wrap(async (req, res) => {
    const u = req.user;
    const amt = Math.floor(Number(req.body.amount));
    const address = String(req.body.address || '').trim();

    if (!u.isVerified) return res.json({ ok: false, error: 'Please verify channels first.' });
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return res.json({ ok: false, error: 'Invalid BEP-20 wallet address!' });
    if (!Number.isFinite(amt) || amt < MIN_WITHDRAW) return res.json({ ok: false, error: `Minimum withdrawal is ${MIN_WITHDRAW} $SHIBA!` });

    // Withdraw se pehle channels dobara check (cache ke baghair)
    const guard = await telegramGuard(u, true);
    if (guard) return res.json({ ok: false, error: guard });

    // Requirement: 4 referrals + 4 ads
    const refs = (u.referrals || []).length;
    const ads = u.adsWatched || 0;
    if (refs < REQ_REFS || ads < REQ_ADS) {
        return res.json({
            ok: false,
            error: `To withdraw you must complete ${REQ_REFS} referrals and ${REQ_ADS} ads. Referrals: ${Math.min(refs, REQ_REFS)}/${REQ_REFS} • Ads: ${Math.min(ads, REQ_ADS)}/${REQ_ADS}`
        });
    }

    const reqId = 'wd_' + crypto.randomBytes(6).toString('hex');

    try {
        await PendingRequest.create({ reqId, userId: u.id, amount: amt, address });
    } catch (e) {
        return res.json({ ok: false, error: 'You already have a pending withdrawal request.' });
    }

    let upd;
    try {
        upd = await User.findOneAndUpdate(
            { id: u.id, balance: { $gte: amt } },
            {
                $inc: { balance: -amt },
                $push: { withdrawals: { $each: [{ id: reqId, amount: amt, address, status: 'PENDING', date: new Date().toISOString() }], $position: 0 } }
            },
            { new: true }
        );
    } catch (e) {
        await PendingRequest.deleteOne({ reqId });
        throw e;
    }
    if (!upd) {
        await PendingRequest.deleteOne({ reqId });
        return res.json({ ok: false, error: 'Insufficient balance!' });
    }

    sendMsg(ADMIN_ID,
        `📤 <b>New Withdraw Request</b>\n\n👤 User ID: <code>${esc(u.id)}</code>\n💰 Amount: <b>${amt} $SHIBA</b>\n🏦 Address: <code>${esc(address)}</code>\n\n👥 Total Referrals: <b>${(upd.referrals || []).length}</b>\n📺 Total Ads Watched: <b>${upd.adsWatched || 0}</b>\n📅 Ads Today: <b>${adTodayOf(upd)}</b>`,
        { inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve_${reqId}` }, { text: '❌ Reject', callback_data: `reject_${reqId}` }]] }
    );
    res.json({ ok: true, data: await userView(upd) });
}));

// ---------- WITHDRAW RESOLVE ----------

async function resolveWithdraw(reqId, approve) {
    const pr = await PendingRequest.findOneAndDelete({ reqId: String(reqId) });
    if (!pr) return { ok: false, message: 'Request already handled / not found' };

    const af = { arrayFilters: [{ 'w.id': pr.reqId }] };
    // Sirf wahi request jiska balance waqai kata tha
    const match = { id: pr.userId, withdrawals: { $elemMatch: { id: pr.reqId, status: 'PENDING' } } };
    const change = approve
        ? { $set: { 'withdrawals.$[w].status': 'PAID' }, $inc: { totalWithdrawn: pr.amount } }
        : { $set: { 'withdrawals.$[w].status': 'DECLINED' }, $inc: { balance: pr.amount } };
    const result = await User.updateOne(match, change, af);
    if (!result.matchedCount) {
        return { ok: false, message: 'Balance was not deducted for this request. Removed, do NOT pay.' };
    }

    if (approve) {
        sendMsg(pr.userId, `✅ Your withdrawal of <b>${pr.amount} $SHIBA</b> has been approved and paid!`);

        // Payment channel (aur agar set ho to group) par automatic post
        try {
            const wu = await User.findOne({ id: pr.userId }, { username: 1 });
            const uname = wu && wu.username ? wu.username : 'User';
            const post =
                `🎉 <b>New Withdrawal Successfully Processed!</b> ✅\n\n` +
                `👤 User: ${esc(uname)}\n` +
                `🆔 User ID: <code>${esc(pr.userId)}</code>\n` +
                `💰 Amount: <b>${Number(pr.amount).toLocaleString('en-US')} $SHIB</b>\n` +
                `🏦 Wallet Address:\n<code>${esc(pr.address)}</code>\n\n` +
                `🚀 Start earning free $Shib today!\n@${BOT_USERNAME}`;
            const postButtons = { inline_keyboard: [
                [{ text: '💰 Earn $Baby Doge', url: 'https://t.me/BabydogeTapfiTg_Bot' }],
                [{ text: '💰 Earn $Gold Coin', url: 'https://t.me/GoldCoinsAirdropTg_Bot' }]
            ] };
            for (const target of POST_TARGETS) await sendMsg(target, post, postButtons);
        } catch (e) { console.log('Channel post error:', e.message); }
    } else {
        sendMsg(pr.userId, `❌ Your withdrawal of <b>${pr.amount} $SHIBA</b> was declined and the amount was refunded.`);
    }
    return { ok: true, pr };
}

// ---------- TELEGRAM WEBHOOK ----------

app.post('/api/webhook', async (req, res) => {
    if (req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) return res.sendStatus(403);
    res.sendStatus(200);

    try {
        const update = req.body;

        // Text messages (/start, /admin)
        if (update.message && update.message.text !== undefined) {
            const msg = update.message;
            const chatId = String(msg.chat.id);
            const text = msg.text || '';
            if (msg.chat.type !== 'private') return;

            const known = await User.findOne({ id: chatId });
            if (known && known.isBanned) return sendMsg(chatId, '⚠️ <b>Access Denied:</b> Your account has been banned.');

            if (text.startsWith('/start')) {
                const m = text.match(/^\/start\s+(\d{1,20})$/);
                let referrer = m ? m[1] : null;
                if (referrer === chatId) referrer = null;
                if (referrer && !(await User.exists({ id: referrer }))) referrer = null;

                const name = displayName(msg.from);
                const user = await User.findOneAndUpdate(
                    { id: chatId },
                    { $set: { username: name } },
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );
                if (referrer && !user.referredBy && !user.isVerified && !user.welcomeGiven) {
                    await User.updateOne({ id: chatId, referredBy: null }, { referredBy: referrer });
                }

                const kb = [[
                    { text: '📢 Join AlphaX Official', url: 'https://t.me/updatechanneluta' },
                    { text: '💳 Payments Channel', url: 'https://t.me/paymentchanneluta' }
                ]];
                await sendMsg(chatId, WELCOME_TEXT, { inline_keyboard: kb });
            } else if (text === '/admin' && chatId === ADMIN_ID) {
                await sendMsg(chatId, '👑 <b>AlphaX Admin</b>',
                    PUBLIC_URL ? { inline_keyboard: [[{ text: '🔐 Admin Login Panel', url: `${PUBLIC_URL}/admin/login` }]] } : undefined);
            }

        // Withdraw buttons
        } else if (update.callback_query) {
            const q = update.callback_query;
            const chatId = String(q.message.chat.id);
            const data = q.data || '';

            const m = data.match(/^(approve|reject)_(wd_[a-f0-9]+)$/);
            if (!m) return;

            if (chatId !== ADMIN_ID) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Unauthorized!' });

            const approve = m[1] === 'approve';
            const r = await resolveWithdraw(m[2], approve);
            if (!r.ok) return tg('answerCallbackQuery', { callback_query_id: q.id, text: r.message, show_alert: true });

            tg('editMessageText', {
                chat_id: chatId,
                message_id: q.message.message_id,
                parse_mode: 'HTML',
                text: `${approve ? '✅ <b>Approved</b>' : '❌ <b>Rejected</b>'}\nUser ID: ${esc(r.pr.userId)}\nAmount: ${r.pr.amount} $SHIBA`
            });
            tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Done!' });
        }
    } catch (e) {
        console.log('Webhook error:', e);
    }
});

// ---------- ADMIN PANEL ----------

const sessions = new Map();
const attempts = new Map();
const parseCookies = h => Object.fromEntries(
    (h || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(p => [p[0], decodeURIComponent(p.slice(1).join('='))])
);
const safeEq = (a, b) => {
    const x = crypto.createHash('sha256').update(String(a)).digest();
    const y = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(x, y);
};

function checkAdmin(req, res, next) {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t && sessions.has(t) && sessions.get(t) > Date.now()) return next();
    if (req.method === 'GET') return res.redirect('/admin/login');
    return res.status(401).json({ ok: false, message: 'Not logged in' });
}

app.get('/admin/login', (req, res) => {
    res.send(`<!DOCTYPE html><html><head><title>Admin Login</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#0c0a09;color:#fff;display:flex;justify-content:center;align-items:center;height:100vh;margin:0}.c{background:#1c1917;border:1px solid #292524;padding:30px;border-radius:16px;width:90%;max-width:360px;text-align:center}h2{color:#f5a623}input{width:100%;padding:12px;margin-bottom:12px;background:#0c0a09;border:1px solid #44403c;color:#fff;border-radius:8px}button{width:100%;padding:12px;background:#f5a623;color:#000;font-weight:bold;border:none;border-radius:8px;cursor:pointer}</style></head>
<body><div class="c"><h2>🔐 AlphaX Admin</h2><form action="/admin/login" method="POST"><input name="username" placeholder="Username" required><input type="password" name="password" placeholder="Password" required><button>Login</button></form></div></body></html>`);
});

app.post('/admin/login', (req, res) => {
    const ip = req.ip;
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60 * 1000) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 5) return res.status(429).send('Too many attempts. Try again in 15 minutes.');

    const { username = '', password = '' } = req.body;
    if (safeEq(username, ADMIN_USERNAME) && safeEq(password, ADMIN_PASSWORD)) {
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, Date.now() + 24 * 3600 * 1000);
        res.setHeader('Set-Cookie',
            `admin_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${PUBLIC_URL.startsWith('https') ? '; Secure' : ''}`);
        return res.redirect('/admin/dashboard');
    }
    a.n++;
    attempts.set(ip, a);
    res.send(`<script>alert('Invalid Credentials!');location.href='/admin/login'</script>`);
});

app.get('/admin/logout', (req, res) => {
    const t = parseCookies(req.headers.cookie).admin_session;
    if (t) sessions.delete(t);
    res.setHeader('Set-Cookie', 'admin_session=; Path=/; HttpOnly; Max-Age=0');
    res.redirect('/admin/login');
});

app.get('/admin/dashboard', checkAdmin, wrap(async (req, res) => {
    const [totalUsers, verified, pending, agg] = await Promise.all([
        User.countDocuments(),
        User.countDocuments({ isVerified: true }),
        PendingRequest.find({}).sort({ _id: -1 }),
        User.aggregate([{ $group: { _id: null, bal: { $sum: '$balance' }, paid: { $sum: '$totalWithdrawn' }, ads: { $sum: '$adsWatched' } } }])
    ]);
    const s = agg[0] || { bal: 0, paid: 0, ads: 0 };
    const q = String(req.query.search || '').trim().slice(0, 64);
    const found = q ? await User.findOne({ $or: [{ id: q }, { username: q.startsWith('@') ? q : '@' + q }] }) : null;

    const pu = await User.find({ id: { $in: pending.map(r => r.userId) } }, { id: 1, referrals: 1, adsWatched: 1 });
    const pmap = Object.fromEntries(pu.map(x => [x.id, x]));
    const reqRows = pending.map(r => `<tr><td>${esc(r.userId)}</td><td><b>${r.amount} $SHIBA</b></td><td>👥 ${(pmap[r.userId] && pmap[r.userId].referrals || []).length}<br>📺 ${(pmap[r.userId] && pmap[r.userId].adsWatched) || 0}</td><td><code>${esc(r.address)}</code></td>
<td><button class="b g" data-act="req" data-do="approve" data-id="${esc(r.reqId)}">Approve</button> <button class="b r" data-act="req" data-do="reject" data-id="${esc(r.reqId)}">Reject</button></td></tr>`).join('');

    const userBox = found ? `<div class="box">
<p>👤 <b>${esc(found.username)}</b> | ID: <code>${esc(found.id)}</code></p>
<p>💰 Balance: <b>${found.balance} $SHIBA</b> | 📤 Total Withdrawn: <b>${found.totalWithdrawn}</b></p>
<p>📺 Ads Watched: <b>${found.adsWatched || 0}</b> (aaj: <b>${adTodayOf(found)}</b>) | 👥 Total Referrals: <b>${found.referrals.length}</b> | 👆 Tap today: <b>${tapTodayOf(found)} / ${TAP_DAILY_CAP}</b></p>
<p>✅ Verified: ${found.isVerified ? 'Yes' : 'No'} | 🚫 Banned: ${found.isBanned ? 'Yes' : 'No'} | Referred by: ${esc(found.referredBy || 'Direct')}</p>
<div class="row"><input type="number" id="amt" placeholder="Amount">
<button class="b g" data-act="bal" data-do="add" data-uid="${esc(found.id)}">+ Add</button>
<button class="b r" data-act="bal" data-do="cut" data-uid="${esc(found.id)}">- Cut</button>
<button class="b r" data-act="ban" data-do="ban" data-uid="${esc(found.id)}">Ban</button>
<button class="b g" data-act="ban" data-do="unban" data-uid="${esc(found.id)}">Unban</button>
<button class="b" data-act="dev" data-uid="${esc(found.id)}">Reset Device</button></div>
<div class="row"><input id="smsg" placeholder="Message to this user"><button class="b" data-act="msg" data-uid="${esc(found.id)}">Send</button></div></div>`
        : (q ? '<p style="color:#ef4444">User not found!</p>' : '');

    res.send(`<!DOCTYPE html><html><head><title>AlphaX Admin</title><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>*{box-sizing:border-box;font-family:'Segoe UI',sans-serif}body{background:#0c0a09;color:#f3f4f6;margin:0;padding:16px}h1{color:#f5a623;font-size:22px;margin:0}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.lo{background:#ef4444;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.st{background:#1c1917;border:1px solid #292524;border-radius:12px;padding:14px}.st small{color:#a8a29e;font-size:11px;text-transform:uppercase}.st div{font-size:19px;font-weight:bold;color:#f5a623;margin-top:6px}
.card{background:#1c1917;border:1px solid #292524;border-radius:12px;padding:16px;margin-bottom:16px}.card h3{color:#f5a623;margin:0 0 10px;font-size:15px}
input,textarea{background:#0c0a09;border:1px solid #44403c;color:#fff;padding:10px;border-radius:8px;width:100%;font-size:14px}.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.row input{flex:1;min-width:120px}
.b{background:#f5a623;color:#000;border:none;font-weight:bold;padding:9px 14px;border-radius:8px;cursor:pointer}.b.g{background:#22c55e;color:#fff}.b.r{background:#ef4444;color:#fff}
table{width:100%;border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #292524;font-size:12px;word-break:break-all}th{color:#a8a29e}.box{background:#0c0a09;padding:12px;border-radius:8px;border:1px solid #292524;margin-top:10px;font-size:13px;line-height:1.8}</style></head><body>
<div class="top"><h1>👑 AlphaX Admin</h1><a class="lo" href="/admin/logout">Logout</a></div>
<div class="grid">
<div class="st"><small>Total Users</small><div>${totalUsers}</div></div>
<div class="st"><small>Verified Users</small><div>${verified}</div></div>
<div class="st"><small>Users' Balance</small><div>${Math.floor(s.bal)} $SHIBA</div></div>
<div class="st"><small>Paid Out</small><div>${Math.floor(s.paid)} $SHIBA</div></div>
<div class="st"><small>Total Ads Watched</small><div>${s.ads || 0}</div></div>
<div class="st"><small>Pending Requests</small><div>${pending.length}</div></div></div>
<div class="card"><h3>⏳ Pending Withdrawal Requests</h3>${pending.length ? `<table><tr><th>User ID</th><th>Amount</th><th>Refs / Ads</th><th>Wallet</th><th>Action</th></tr>${reqRows}</table>` : '<p style="color:#a8a29e;font-size:12px">No pending requests.</p>'}</div>
<div class="card"><h3>🔍 Search & Manage User</h3><form method="GET" class="row"><input name="search" placeholder="Telegram ID or @username" value="${esc(q)}"><button class="b">Search</button></form>${userBox}</div>
<div class="card"><h3>📢 Broadcast</h3><textarea id="bc" rows="3" placeholder="Message to all users..."></textarea><button class="b" style="margin-top:10px;width:100%" data-act="bc">Send Broadcast</button></div>
<script>
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});const d=await r.json();alert(d.message||'Done');return d}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-act]');if(!b)return;const a=b.dataset.act;let d;
if(a==='req')d=await post('/admin/action',{reqId:b.dataset.id,action:b.dataset.do});
else if(a==='bal'){const amount=document.getElementById('amt').value;if(!amount)return alert('Enter amount');d=await post('/admin/balance',{userId:b.dataset.uid,amount,action:b.dataset.do})}
else if(a==='ban')d=await post('/admin/ban',{userId:b.dataset.uid,action:b.dataset.do});
else if(a==='dev'){if(!confirm('Reset device lock for this user?'))return;d=await post('/admin/resetdevice',{userId:b.dataset.uid})}
else if(a==='msg'){const message=document.getElementById('smsg').value;if(!message)return;d=await post('/admin/msg',{userId:b.dataset.uid,message})}
else if(a==='bc'){const message=document.getElementById('bc').value;if(!message)return;if(!confirm('Send to all users?'))return;d=await post('/admin/broadcast',{message})}
if(a!=='msg'&&a!=='bc')location.reload()});
</script></body></html>`);
}));

app.post('/admin/action', checkAdmin, wrap(async (req, res) => {
    const { reqId, action } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.json({ ok: false, message: 'Invalid action' });
    const r = await resolveWithdraw(reqId, action === 'approve');
    if (!r.ok) return res.json({ ok: false, message: r.message });
    res.json({ ok: true, message: `Request ${action}d!` });
}));

app.post('/admin/balance', checkAdmin, wrap(async (req, res) => {
    const { userId, action } = req.body;
    const amt = Math.floor(Number(req.body.amount));
    if (!Number.isFinite(amt) || amt <= 0) return res.json({ ok: false, message: 'Invalid amount' });

    let u;
    if (action === 'add') {
        u = await User.findOneAndUpdate({ id: String(userId) }, { $inc: { balance: amt } }, { new: true });
    } else {
        u = await User.findOneAndUpdate(
            { id: String(userId), balance: { $gte: amt } },
            { $inc: { balance: -amt } },
            { new: true }
        );
    }
    if (!u) return res.json({ ok: false, message: 'User not found or balance too low' });

    sendMsg(u.id, action === 'add'
        ? `🎁 Admin added +${amt} $SHIBA to your balance!`
        : `⚠️ Admin deducted ${amt} $SHIBA from your balance.`);
    res.json({ ok: true, message: `Done. New balance: ${u.balance} $SHIBA` });
}));

app.post('/admin/ban', checkAdmin, wrap(async (req, res) => {
    const ban = req.body.action === 'ban';
    const u = await User.findOneAndUpdate({ id: String(req.body.userId) }, { isBanned: ban }, { new: true });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    sendMsg(u.id, ban ? '🚫 <b>Account Banned</b> by admin.' : '✅ <b>Account Unbanned</b> by admin.');
    res.json({ ok: true, message: ban ? 'User banned' : 'User unbanned' });
}));

app.post('/admin/resetdevice', checkAdmin, wrap(async (req, res) => {
    const uid = String(req.body.userId);
    let removed = (await Device.deleteMany({ userId: uid })).deletedCount;
    // Agar ye user blocked tha, to jis account ne is phone ko lock kiya hua tha uska lock bhi hata do
    const b = await Blocked.findOneAndDelete({ userId: uid });
    if (b && b.deviceId) removed += (await Device.deleteMany({ deviceId: b.deviceId })).deletedCount;
    res.json({ ok: true, message: `Device lock reset (${removed} device record removed). User can open the app again.` });
}));

app.post('/admin/msg', checkAdmin, wrap(async (req, res) => {
    const u = await User.findOne({ id: String(req.body.userId) });
    if (!u) return res.json({ ok: false, message: 'User not found' });
    await sendMsg(u.id, `📩 Message from Admin:\n\n${String(req.body.message).slice(0, 3000)}`, undefined, false);
    res.json({ ok: true, message: 'Message sent!' });
}));

app.post('/admin/broadcast', checkAdmin, wrap(async (req, res) => {
    const message = String(req.body.message || '').slice(0, 3500);
    if (!message.trim()) return res.json({ ok: false, message: 'Empty message' });
    const ids = (await User.find({ isBanned: false }, { id: 1 })).map(u => u.id);
    res.json({ ok: true, message: `Broadcast started for ${ids.length} users.` });
    for (const id of ids) {
        await sendMsg(id, message, undefined, false);
        await sleep(60);
    }
}));

// ---------- START ----------

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
    console.log(`Server running on port ${PORT}`);
    if (PUBLIC_URL.startsWith('https://')) {
        const r = await tg('setWebhook', {
            url: `${PUBLIC_URL}/api/webhook`,
            secret_token: WEBHOOK_SECRET,
            allowed_updates: ['message', 'callback_query']
        });
        console.log(r.ok ? '✅ Telegram webhook set' : '❌ Webhook failed', r.description || '');
    } else {
        console.log('⚠️ PUBLIC_URL (https) not set - webhook not configured.');
    }
});

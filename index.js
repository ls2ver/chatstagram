/* Instagram RP v1.1 – SillyTavern extension */
const MODULE = 'insta_rp';
const DEFAULTS = {
    enabled: true,
    autoPost: true,        // RP 상황을 보고 올릴 만한 일이 생기면 자동 게시
    judgeEvery: 1,         // AI 답변 N개마다 판단 (1 = 매번)
    maxAuto: 2,            // 한 번에 자동 게시할 최대 개수
    postsPerGen: 2,        // 수동 새로고침 시 게시물 수
    inject: true,
    userHandle: '',
    userAvatar: '',
    imageGen: true,
    imageEndpoint: '/api/plugins/imessage-img/generate',
    imageFallbackSd: true,
    accounts: [],
};

const ctx = () => SillyTavern.getContext();

let tab = 'home';
let isOpen = false;
const expanded = new Set();
let chain = Promise.resolve();
let pending = 0;
let imgChain = Promise.resolve();
let imgPending = 0;
let codexOk = null;        // null = 미확인, true/false
let judgeCounter = 0;
let lastRoute = '';
const draft = { avatar: '', cardAvatar: '' };

/* ───────── 설정 / 상태 ───────── */

function cfg() {
    const c = ctx();
    if (!c.extensionSettings[MODULE]) c.extensionSettings[MODULE] = structuredClone(DEFAULTS);
    const s = c.extensionSettings[MODULE];
    for (const k in DEFAULTS) if (!(k in s)) s[k] = structuredClone(DEFAULTS[k]);
    if (Array.isArray(s.npcs)) { // v1.0 → v1.1 마이그레이션
        for (const n of s.npcs) {
            s.accounts.push({ id: n.id || uid(), type: 'npc', source: 'manual', cardAvatar: '', name: n.name, handle: n.handle || defaultHandle(n.name), avatar: '', bio: n.bio || '', owner: n.owner || '*', status: n.status || 'requested' });
        }
        delete s.npcs;
    }
    return s;
}
const saveCfg = () => ctx().saveSettingsDebounced();

function st() {
    const md = ctx().chatMetadata;
    if (!md[MODULE]) md[MODULE] = { posts: [], notifs: [], unreadFeed: 0 };
    return md[MODULE];
}
function saveState() {
    ctx().saveMetadata();
    updateBadge();
    updateInjection();
}

/* ───────── 유틸 ───────── */

const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));
const uid = () => Math.random().toString(36).slice(2, 10);
const hue = s => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const trunc = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fmt = n => Number(n || 0).toLocaleString();

function defaultHandle(name) {
    const a = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (a.length >= 3) return a;
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return (a ? a + '_' : 'user_') + h.toString(36).slice(0, 5);
}
const cleanHandle = s => String(s || '').toLowerCase().replace(/^@/, '').replace(/[^a-z0-9._]/g, '').slice(0, 30);
function uniqueHandle(h, selfId) {
    h = cleanHandle(h);
    if (!h) return '';
    const used = new Set(cfg().accounts.filter(a => a.id !== selfId).map(a => a.handle));
    let out = h, i = 2;
    while (used.has(out)) out = h + i++;
    return out;
}

function timeAgo(ts) {
    const d = (Date.now() - ts) / 1000;
    if (d < 60) return '방금 전';
    if (d < 3600) return `${Math.floor(d / 60)}분 전`;
    if (d < 86400) return `${Math.floor(d / 3600)}시간 전`;
    return `${Math.floor(d / 86400)}일 전`;
}

function parseJson(text) {
    if (!text) return null;
    const t = String(text).replace(/```(?:json)?/gi, '').trim();
    const tryParse = s => { try { return JSON.parse(s); } catch { return null; } };
    let r = tryParse(t);
    if (r !== null) return r;
    const a = t.indexOf('['), o = t.indexOf('{');
    const order = (a >= 0 && (o < 0 || a < o)) ? [['[', ']'], ['{', '}']] : [['{', '}'], ['[', ']']];
    for (const [op, cl] of order) {
        const i = t.indexOf(op), j = t.lastIndexOf(cl);
        if (i >= 0 && j > i) { r = tryParse(t.slice(i, j + 1)); if (r !== null) return r; }
    }
    return null;
}

function fileToAvatar(file, size = 192) {
    return new Promise((res, rej) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            const c = document.createElement('canvas');
            c.width = c.height = size;
            const m = Math.min(img.width, img.height);
            c.getContext('2d').drawImage(img, (img.width - m) / 2, (img.height - m) / 2, m, m, 0, 0, size, size);
            URL.revokeObjectURL(url);
            res(c.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = rej;
        img.src = url;
    });
}

async function toDataUrl(src) {
    if (!src) return null;
    if (src.startsWith('data:')) return src;
    try {
        const b = await (await fetch(src)).blob();
        return await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(null); fr.readAsDataURL(b); });
    } catch { return null; }
}

/* ───────── 계정 (캐릭터 / NPC / 유저) ───────── */

const thumb = f => `/thumbnail?type=avatar&file=${encodeURIComponent(f)}`;

function ownerKey() {
    const c = ctx();
    if (c.groupId) return 'g:' + c.groupId;
    if (c.characterId != null && c.characters[c.characterId]) return 'c:' + c.characters[c.characterId].avatar;
    return '';
}
const hasChat = () => ownerKey() !== '';

function cardChars() {
    const c = ctx();
    if (c.groupId) {
        const g = c.groups?.find(x => String(x.id) === String(c.groupId));
        return (g?.members || []).map(av => c.characters.find(ch => ch.avatar === av)).filter(Boolean);
    }
    if (c.characterId != null && c.characters[c.characterId]) return [c.characters[c.characterId]];
    return [];
}

function syncCardAccounts() {
    try {
        const s = cfg();
        let changed = false;
        for (const ch of cardChars()) {
            if (!s.accounts.find(x => x.source === 'card' && x.cardAvatar === ch.avatar)) {
                s.accounts.push({ id: uid(), type: 'char', source: 'card', cardAvatar: ch.avatar, name: ch.name, handle: defaultHandle(ch.name), avatar: '', bio: '', owner: '*', status: 'following' });
                changed = true;
            }
        }
        if (changed) saveCfg();
    } catch { /* 캐릭터 로딩 전 */ }
}

function visibleAccounts() {
    const k = ownerKey();
    const cards = new Set(cardChars().map(c => c.avatar));
    return cfg().accounts.filter(a => (a.owner === '*' || a.owner === k) && (a.source !== 'card' || cards.has(a.cardAvatar)));
}
const accSrc = a => a?.avatar || (a?.cardAvatar ? thumb(a.cardAvatar) : '');
function accBio(a) {
    if (a.bio) return a.bio;
    if (a.cardAvatar) return (ctx().characters.find(c => c.avatar === a.cardAvatar)?.description || '').replace(/\s+/g, ' ');
    return '';
}
const roster = () => visibleAccounts().filter(a => a.status === 'following').map(a => ({ name: a.name, handle: a.handle, bio: accBio(a), kind: a.type, acc: a }));
const me = () => { const c = ctx(); return { name: c.name1 || '나', handle: cleanHandle(cfg().userHandle) || defaultHandle(c.name1 || 'me'), kind: 'user' }; };

function myAvatarSrc() {
    const s = cfg().userAvatar;
    if (s) return s;
    try {
        const f = document.querySelector('#user_avatar_block .avatar-container.selected')?.getAttribute('imgfile');
        if (f) return `/thumbnail?type=persona&file=${encodeURIComponent(f)}`;
    } catch { /* 무시 */ }
    return '';
}

function findAcc(name) {
    const n = String(name).toLowerCase();
    return visibleAccounts().find(a => a.name.toLowerCase() === n || a.handle?.toLowerCase() === n);
}
function handleOf(name) {
    if (name === me().name) return me().handle;
    return findAcc(name)?.handle || defaultHandle(name);
}
function avatar(name, size = 32, ring = false) {
    const isMe = name === me().name;
    const src = isMe ? myAvatarSrc() : accSrc(findAcc(name));
    const inner = src
        ? `<img src="${esc(src)}" alt="">`
        : `<span style="background:hsl(${hue(name)} 42% 38%)">${esc([...String(name)][0] || '?')}</span>`;
    return `<div class="irp-av${ring ? ' ring' : ''}" style="--s:${size}px">${inner}</div>`;
}

/* ───────── LLM 호출 ───────── */

async function ask(prompt) {
    const fn = ctx().generateQuietPrompt;
    // 최신 버전은 객체 인자, 구버전은 문자열 인자
    const out = fn.length === 0 ? await fn({ quietPrompt: prompt }) : await fn(prompt);
    return String(out ?? '');
}

async function waitIdle() {
    for (let i = 0; i < 40; i++) {
        if (!jQuery('#mes_stop').is(':visible')) return;
        await new Promise(r => setTimeout(r, 1500));
    }
}

function enqueue(fn) {
    pending++; setLoading();
    const p = chain.then(async () => { await waitIdle(); return fn(); })
        .catch(e => { console.error('[InstaRP]', e); toastr.error('Instagram: 생성에 실패했어요. 콘솔(F12)을 확인해 주세요.'); })
        .finally(() => { pending--; setLoading(); });
    chain = p.then(() => { }, () => { });
    return p;
}

const rosterText = list => list.map(a => `- ${a.name} (@${a.handle})${a.bio ? ': ' + trunc(a.bio, 160) : ''}`).join('\n');
const recentText = () => st().posts.slice(-6).map(p => `- @${handleOf(p.author)}: ${trunc(p.caption, 80)}`).join('\n') || '(없음)';

/* ───────── 사진 생성 (Codex 플러그인 → 실패 시 Image Generation 확장) ───────── */

function pickImage(d, depth = 0) {
    if (d == null || depth > 3) return null;
    if (typeof d === 'string') return d;
    if (Array.isArray(d)) return pickImage(d[0], depth + 1);
    for (const k of ['url', 'image', 'imageUrl', 'image_url', 'path', 'b64_json', 'base64', 'b64', 'result', 'images', 'data', 'output']) {
        if (d[k] != null) { const r = pickImage(d[k], depth + 1); if (r) return r; }
    }
    return null;
}

async function saveB64(raw) {
    const m = /^data:image\/(\w+);base64,(.*)$/s.exec(raw);
    const format = m ? m[1] : 'png';
    const image = m ? m[2] : raw;
    try {
        const r = await fetch('/api/images/upload', {
            method: 'POST', headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ image, format, ch_name: 'instagram_rp', filename: `irp_${uid()}` }),
        });
        if (!r.ok) throw new Error(String(r.status));
        const d = await r.json();
        return '/' + String(d.path).replace(/^\/+/, '');
    } catch (e) {
        console.warn('[InstaRP] 이미지 서버 저장 실패, data URL 사용', e);
        return `data:image/${format};base64,${image}`;
    }
}

async function viaCodex(prompt, refs) {
    const r = await fetch(cfg().imageEndpoint, {
        method: 'POST', headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ prompt, references: refs, n: 1, size: '1024x1024' }),
    });
    if (!r.ok) { const e = new Error(`Codex 플러그인 응답 ${r.status}`); e.code = r.status; throw e; }
    const raw = pickImage(await r.json());
    if (!raw) throw new Error('Codex 응답에서 이미지를 찾지 못했어요');
    if (/^(https?:\/\/|\/)/.test(raw)) return raw;
    return saveB64(raw);
}

async function viaSd(prompt) {
    const fn = ctx().executeSlashCommandsWithOptions;
    if (!fn) throw new Error('Image Generation 확장을 호출할 수 없어요');
    const clean = prompt.replace(/[|{}]/g, ' ');
    const res = await fn(`/sd quiet=true ${clean}`);
    const out = res?.pipe;
    if (!out || /^\s*$/.test(out)) throw new Error('Image Generation 확장이 이미지를 만들지 못했어요');
    return out;
}

async function generateImage(prompt, refs = []) {
    let last;
    if (codexOk !== false) {
        try { const u = await viaCodex(prompt, refs); codexOk = true; lastRoute = 'Codex 플러그인'; return u; }
        catch (e) { last = e; if (e.code === 404) codexOk = false; console.warn('[InstaRP] Codex 실패', e); }
    }
    if (cfg().imageFallbackSd) { const u = await viaSd(prompt); lastRoute = 'Image Generation 확장'; return u; }
    throw last || new Error('사용 가능한 사진 생성 방법이 없어요');
}

function personInfo(name) {
    if (name === me().name) return { name, src: myAvatarSrc(), bio: '' };
    const a = findAcc(name);
    return a ? { name, src: accSrc(a), bio: accBio(a) } : null;
}

function queueImage(id) {
    const p = st().posts.find(x => x.id === id);
    if (!p) return;
    p.imgState = 'pending';
    saveState();
    refreshPost(id);
    imgPending++; setLoading();
    imgChain = imgChain.then(() => doImage(id)).catch(e => console.warn('[InstaRP]', e)).finally(() => { imgPending--; setLoading(); });
}

async function doImage(id) {
    const p = st().posts.find(x => x.id === id);
    if (!p) return;
    try {
        const refs = [], looks = [];
        for (const n of (p.people || []).slice(0, 3)) {
            const info = personInfo(n);
            if (!info) continue;
            const d = info.src ? await toDataUrl(info.src) : null;
            if (d) refs.push(d);
            else if (info.bio) looks.push(`${info.name}: ${trunc(info.bio, 160)}`);
        }
        const prompt = [
            `Instagram-style photo: ${p.photo}.`,
            refs.length ? 'People in the photo must resemble the reference images.' : '',
            looks.length ? `People appearance: ${looks.join(' / ')}.` : '',
            'Natural, candid, square composition. No text, captions or watermarks.',
        ].filter(Boolean).join(' ');
        p.image = await generateImage(prompt, refs);
        p.imgState = 'done';
    } catch (e) {
        console.warn('[InstaRP] 사진 생성 실패', e);
        p.imgState = 'failed';
    }
    saveState();
    refreshPost(id);
}

/* ───────── 게시물 생성 ───────── */

const cleanPeople = (list, names) => (Array.isArray(list) ? list : []).map(String).filter(n => names.has(n)).slice(0, 3);

function cleanComments(list, base) {
    const myName = me().name;
    return (Array.isArray(list) ? list : []).slice(0, 4)
        .map((cm, i) => ({ author: String(cm?.author || '').slice(0, 40), text: trunc(cm?.text, 300), ts: base + (i + 1) * 60000 }))
        .filter(cm => cm.author && cm.text && cm.author !== myName);
}

function applyPosts(arr, pool) {
    const state = st();
    const names = new Set([...roster().map(a => a.name), me().name]);
    const added = [];
    for (const it of arr) {
        const key = String(it?.author || '').toLowerCase();
        const acc = pool.find(a => a.name.toLowerCase() === key || a.handle.toLowerCase() === key) || (pool.length === 1 ? pool[0] : null);
        if (!acc || !it?.caption) continue;
        const ts = Date.now() - Math.floor(Math.random() * 20 * 60000);
        const post = {
            id: uid(), author: acc.name, isUser: false,
            caption: trunc(it.caption, 600), photo: trunc(it.photo || '', 240), location: trunc(it.location || '', 60),
            people: cleanPeople(it.people, names),
            likes: Math.max(0, Math.min(99999, Number(it.likes) || Math.floor(Math.random() * 300))),
            liked: false, ts, comments: cleanComments(it.comments, ts), image: '', imgState: '',
        };
        state.posts.push(post);
        added.push(post);
    }
    state.posts = state.posts.slice(-60);
    state.unreadFeed = (state.unreadFeed || 0) + added.length;
    saveState();
    if (cfg().imageGen) added.filter(p => p.photo).forEach(p => queueImage(p.id));
    return added;
}

function afterAdded(added) {
    if (!added.length) return;
    if (isOpen && tab === 'home') { st().unreadFeed = 0; saveState(); render(); }
    else toastr.info(`Instagram: @${handleOf(added[0].author)}${added.length > 1 ? ` 외 ${added.length - 1}명` : ''}님이 게시물을 올렸어요`);
}

const JSON_POST_SHAPE = '[{"author":"계정 이름","caption":"","photo":"사진 장면 한 줄 묘사","people":["사진에 나오는 계정 이름"],"location":"","likes":0,"comments":[{"author":"","text":""}]}]';

/** RP 상황을 보고 올릴 만한 일이 생긴 계정이 알아서 게시 */
function judgePosts() {
    if (!hasChat()) return;
    return enqueue(async () => {
        const all = roster();
        if (!all.length) return;
        const c = ctx();
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈춘다. 위 대화의 가장 최근 장면까지를 보고, 이 세계관의 인스타그램에 지금 올릴 만한 일이 생겼는지 판단한다.

계정:
${rosterText(all)}

최근 게시물:
${recentText()}

판단 기준:
- 사건, 식사, 외출, 선물, 다툼, 화해, 성취, 감정 변화처럼 그 계정이 실제로 올릴 이유가 분명할 때만 올린다. 평범한 대화 중이면 올리지 않는다.
- 계정의 성격과 상황에 맞아야 한다. 비밀이거나 올리면 곤란한 일, 그 계정이 알 수 없는 일은 올리지 않는다. 장면에 없던 계정은 자기 일상 범위에서만 올린다.
- ${c.name1}의 말, 행동, 생각을 대신 쓰지 않는다. 최근 게시물과 겹치면 올리지 않는다.
- 한 번에 최대 ${cfg().maxAuto}개. 사진이 필요 없으면 photo는 빈 문자열, 사진에 사람이 나오면 people에 계정 이름(최대 3명).
- 댓글은 0~3개. 언어는 대화 언어와 같게.
- 올릴 게시물이 없으면 빈 배열 [] 만 출력한다.

출력은 JSON 배열 하나만. 설명과 코드블록 금지.
${JSON_POST_SHAPE}]`;
        const data = parseJson(await ask(prompt));
        const arr = Array.isArray(data) ? data : data?.posts;
        if (!Array.isArray(arr) || !arr.length) return;
        afterAdded(applyPosts(arr.slice(0, cfg().maxAuto), all));
    });
}

/** 수동 새로고침 / 팔로우 수락 직후 */
function generateFeed({ only = null } = {}) {
    if (!hasChat()) { toastr.warning('먼저 채팅을 열어 주세요.'); return; }
    return enqueue(async () => {
        const all = roster();
        const pool = only ? [only] : all;
        if (!pool.length) return;
        const pick = only ? [only] : shuffle(pool).slice(0, Math.max(1, Math.min(cfg().postsPerGen, pool.length)));
        const c = ctx();
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈추고, 이 세계관 속 인스타그램 앱을 시뮬레이션한다. 위의 캐릭터 시트, 페르소나, 대화를 바탕으로 아래 "작성자" 계정이 방금 올렸을 법한 게시물을 계정당 1개씩 만든다.

작성자:
${rosterText(pick)}

전체 계정 (댓글 작성자로 쓸 수 있음):
${rosterText(all)}

최근 게시물 (비슷한 내용 반복 금지):
${recentText()}

규칙:
- 각 계정의 성격, 말투, 직업, 취향을 지킨다. ${c.name1}의 말, 행동, 생각을 대신 쓰지 않는다.
- 롤플레이에서 실제로 일어난 일과 현재 시간대, 장소만 반영한다. 아직 일어나지 않은 일이나 그 계정이 알 수 없는 비밀은 쓰지 않는다.
- 모든 게시물이 RP 사건일 필요는 없다. 일상, 취향, 일 이야기를 섞는다.
- photo에는 사진 장면을 한 줄로 묘사하고, 사진에 사람이 나오면 people에 계정 이름(최대 3명)을 적는다.
- 댓글은 0~3개. 작성자는 전체 계정 또는 그럴듯한 일반 팔로워 이름. ${c.name1}의 계정으로는 쓰지 않는다.
- 언어는 대화에 쓰인 언어와 같게. 해시태그는 caption 안에 자연스럽게.

출력은 JSON 배열 하나만. 설명과 코드블록 금지.
${JSON_POST_SHAPE}]`;
        const data = parseJson(await ask(prompt));
        const arr = Array.isArray(data) ? data : data?.posts;
        if (!Array.isArray(arr)) throw new Error('피드 JSON 파싱 실패');
        afterAdded(applyPosts(arr, pick));
    });
}

function reactToPost(postId) {
    return enqueue(async () => {
        const p = st().posts.find(x => x.id === postId);
        if (!p) return;
        const c = ctx();
        const all = roster();
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈추고 인스타그램 앱을 시뮬레이션한다. ${c.name1}(@${me().handle})가 방금 게시물을 올렸다.

캡션: ${p.caption}
사진: ${p.photo || '(설명 없음)'}
위치: ${p.location || '(없음)'}

전체 계정:
${rosterText(all)}

팔로워들의 반응을 만든다.
- 캐릭터와 조연은 롤플레이 속 ${c.name1}와의 관계, 현재 감정, 성격에 맞게 반응한다. 반응할 개연성이 없는 계정은 빼도 된다.
- 일반 팔로워 이름을 지어서 써도 된다.
- 댓글 1~4개. 언어는 대화 언어와 같게.

출력은 JSON 객체 하나만. 설명과 코드블록 금지.
{"likes":0,"comments":[{"author":"","text":""}]}]`;
        const d = parseJson(await ask(prompt));
        if (!d) throw new Error('반응 JSON 파싱 실패');
        const post = st().posts.find(x => x.id === postId);
        if (!post) return;
        const now = Date.now();
        post.likes = Math.max(post.likes, Math.min(99999, Number(d.likes) || Math.floor(Math.random() * 40) + 3));
        const cms = cleanComments(d.comments, now);
        post.comments.push(...cms);
        const likers = shuffle(all).slice(0, 2);
        if (likers.length) notify('like', likers[0].name, postId, `${likers.map(a => a.handle).join(', ')}님 외 ${Math.max(post.likes - likers.length, 0)}명이 회원님의 게시물을 좋아합니다.`);
        cms.forEach(cm => notify('comment', cm.author, postId, `${handleOf(cm.author)}님이 댓글을 남겼습니다: ${trunc(cm.text, 80)}`));
        saveState();
        refreshPost(postId);
        if (isOpen && tab === 'activity') render();
        if (!isOpen) toastr.info('Instagram: 내 게시물에 반응이 달렸어요');
    });
}

function replyToComment(postId, userText) {
    return enqueue(async () => {
        const p = st().posts.find(x => x.id === postId);
        if (!p) return;
        const c = ctx();
        const thread = p.comments.slice(-8).map(cm => `${handleOf(cm.author)}: ${cm.text}`).join('\n');
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈추고 인스타그램 앱을 시뮬레이션한다. ${c.name1}(@${me().handle})가 @${handleOf(p.author)}의 게시물에 댓글을 달았다.

게시물 캡션: ${p.caption}
사진: ${p.photo || '(설명 없음)'}
기존 댓글:
${thread}

${c.name1}의 댓글: ${userText}

이 댓글에 대한 답글을 1~3개 만든다. 보통 게시물 작성자가 먼저 답하고, 다른 계정이 끼어들어도 된다. 각 계정의 성격과 ${c.name1}와의 관계를 지키고, 언어는 대화 언어와 같게 한다.

전체 계정:
${rosterText(roster())}

출력은 JSON 객체 하나만. 설명과 코드블록 금지.
{"replies":[{"author":"","text":""}]}]`;
        const d = parseJson(await ask(prompt));
        const post = st().posts.find(x => x.id === postId);
        if (!post || !d) return;
        const reps = cleanComments(d.replies, Date.now());
        post.comments.push(...reps);
        reps.forEach(r => notify('reply', r.author, postId, `${handleOf(r.author)}님이 답글을 남겼습니다: ${trunc(r.text, 80)}`));
        saveState();
        expanded.add(postId);
        refreshPost(postId);
    });
}

async function suggestHandle(name, bio, selfId) {
    const fallback = uniqueHandle(defaultHandle(name), selfId);
    if (!hasChat()) {
        toastr.info('채팅을 열면 AI가 어울리는 아이디를 지어줘요. 지금은 기본 아이디로 넣었어요.');
        return fallback;
    }
    const used = cfg().accounts.map(a => a.handle).filter(Boolean).join(', ') || '(없음)';
    const out = await enqueue(async () => {
        const d = parseJson(await ask(`[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈춘다. 이 세계관 속 인물의 인스타그램 아이디를 하나 만든다.
이름: ${name}
소개: ${trunc(bio, 300) || '(위 캐릭터 시트와 대화를 참고)'}
규칙: 영문 소문자, 숫자, 밑줄(_), 마침표(.)만 사용. 3~24자. 이 인물이 실제로 만들 법한 개성 있는 아이디로, 성격, 취향, 직업, 별명을 반영해도 좋다. 이미 쓰인 아이디: ${used}
출력은 JSON 객체 하나만: {"handle":""}]`));
        return d?.handle;
    });
    return uniqueHandle(out, selfId) || fallback;
}

/* ───────── 알림 ───────── */

function notify(type, from, postId, text) {
    const s = st();
    s.notifs.unshift({ id: uid(), type, from, postId, text, ts: Date.now(), read: false });
    s.notifs = s.notifs.slice(0, 50);
}

function updateBadge() {
    const btn = document.getElementById('irp_button');
    if (!btn) return;
    let feed = 0, act = 0;
    try {
        if (hasChat()) {
            const s = st();
            feed = s.unreadFeed || 0;
            act = s.notifs.filter(x => !x.read).length + visibleAccounts().filter(x => x.status === 'requested').length;
        }
    } catch { /* 채팅 로딩 중 */ }
    btn.classList.toggle('irp-has-badge', feed + act > 0);
    document.getElementById('irp-tab-home')?.classList.toggle('irp-dot', feed > 0);
    document.getElementById('irp-tab-activity')?.classList.toggle('irp-dot', act > 0);
}

/* ───────── RP 연동 (프롬프트 주입) ───────── */

function updateInjection() {
    try {
        const c = ctx();
        let text = '';
        if (cfg().enabled && cfg().inject && hasChat()) {
            const posts = [...st().posts].sort((a, b) => b.ts - a.ts).slice(0, 4);
            if (posts.length) {
                const lines = posts.map(p => {
                    const mine = p.comments.filter(cm => cm.author === me().name).slice(-1)[0];
                    return `- @${handleOf(p.author)}${p.isUser ? ` (${c.name1})` : ''}: "${trunc(p.caption, 140)}"${p.photo ? ` [사진: ${trunc(p.photo, 70)}]` : ''}${mine ? ` / ${c.name1}의 댓글: "${trunc(mine.text, 60)}"` : ''}`;
                });
                text = `[세계관 속 인스타그램의 최근 게시물. 캐릭터가 볼 법하고 자연스러울 때만 언급할 것:\n${lines.join('\n')}]`;
            }
        }
        c.setExtensionPrompt(MODULE, text, 1, 1);
    } catch (e) { console.warn('[InstaRP] 주입 실패', e); }
}

/* ───────── 렌더링 ───────── */

function photoBlock(p) {
    if (p.image) return `<div class="irp-photo has-img"><img src="${esc(p.image)}" alt=""></div>`;
    const h = hue(p.photo || p.caption || p.id);
    const cls = p.imgState === 'pending' ? ' pending' : '';
    const body = p.photo ? `<p>${esc(p.photo)}</p>` : '<i class="fa-regular fa-image"></i>';
    const note = p.imgState === 'pending' ? '<span class="irp-note-badge"><i class="fa-solid fa-spinner fa-spin"></i> 사진 만드는 중</span>'
        : p.imgState === 'failed' ? '<button class="irp-note-badge" data-act="retryimg"><i class="fa-solid fa-rotate-right"></i> 사진 다시 만들기</button>' : '';
    return `<div class="irp-photo${cls}" style="--h1:${h};--h2:${(h + 50) % 360}">${body}${note}</div>`;
}
const rich = t => esc(t).replace(/(#[\p{L}\p{N}_]+|@[\p{L}\p{N}_.]+)/gu, '<span class="irp-tag">$1</span>');

function postCard(p) {
    const open = expanded.has(p.id);
    const cms = p.comments || [];
    const shown = open ? cms : cms.slice(-2);
    return `<article class="irp-post" data-id="${p.id}">
  <div class="irp-post-head">${avatar(p.author, 34, true)}
    <div class="irp-who"><b>${esc(handleOf(p.author))}</b>${p.location ? `<small>${esc(p.location)}</small>` : ''}</div>
    ${p.isUser ? '<button class="irp-ic" data-act="del" title="삭제"><i class="fa-regular fa-trash-can"></i></button>' : ''}
  </div>
  ${photoBlock(p)}
  <div class="irp-actions">
    <button data-act="like" class="${p.liked ? 'on' : ''}"><i class="fa-${p.liked ? 'solid' : 'regular'} fa-heart"></i></button>
    <button data-act="focus"><i class="fa-regular fa-comment"></i></button>
  </div>
  <div class="irp-likes">좋아요 ${fmt(p.likes)}개</div>
  <div class="irp-cap"><b>${esc(handleOf(p.author))}</b> ${rich(p.caption)}</div>
  ${cms.length > 2 && !open ? `<button class="irp-more" data-act="more">댓글 ${cms.length}개 모두 보기</button>` : ''}
  <div class="irp-cmts">${shown.map(cm => `<div><b>${esc(handleOf(cm.author))}</b> ${rich(cm.text)}</div>`).join('')}</div>
  <div class="irp-time">${timeAgo(p.ts)}</div>
  <div class="irp-cform"><input type="text" placeholder="댓글 달기..." maxlength="300"><button data-act="send">게시</button></div>
</article>`;
}

function refreshPost(id) {
    const p = st().posts.find(x => x.id === id);
    document.querySelectorAll(`#irp-view .irp-post[data-id="${id}"]`).forEach(el => {
        if (p) el.outerHTML = postCard(p); else el.remove();
    });
}

const emptyState = (title, sub, btn = '') => `<div class="irp-empty"><i class="fa-brands fa-instagram"></i><h3>${title}</h3><p>${sub}</p>${btn}</div>`;

function renderHome(v) {
    const state = st();
    state.unreadFeed = 0;
    const posts = [...state.posts].sort((a, b) => b.ts - a.ts);
    v.innerHTML = posts.length
        ? posts.map(postCard).join('')
        : emptyState('아직 피드가 비어 있어요', 'RP에서 올릴 만한 일이 생기면 캐릭터와 NPC가 알아서 올려요. 지금 바로 불러오려면 아래 버튼을 눌러요.', '<button class="irp-btn" data-act="gen">피드 불러오기</button>');
}

function renderCreate(v) {
    v.innerHTML = `<div class="irp-form">
  <label>사진 설명 <small>(사진을 만들 장면을 적어요)</small></label>
  <input id="irp-f-photo" type="text" maxlength="200" placeholder="예) 퇴근길 노을 진 한강">
  <label class="irp-check"><input id="irp-f-gen" type="checkbox" checked> 이 설명으로 사진 만들기</label>
  <label>문구</label>
  <textarea id="irp-f-cap" rows="4" maxlength="600" placeholder="문구 입력..."></textarea>
  <label>위치 <small>(선택)</small></label>
  <input id="irp-f-loc" type="text" maxlength="60" placeholder="위치 추가">
  <button class="irp-btn" data-act="share">공유</button>
  <p class="irp-hint">공유하면 팔로워(캐릭터, NPC)의 좋아요와 댓글이 자동으로 달려요.</p>
</div>`;
}

function renderActivity(v) {
    const s = st();
    const reqs = visibleAccounts().filter(n => n.status === 'requested');
    const reqHtml = reqs.length ? `<h4 class="irp-sec">팔로우 요청</h4>` + reqs.map(n => `<div class="irp-row">
  ${avatar(n.name, 44)}<div class="irp-row-t"><b>${esc(n.handle)}</b><small>${esc(trunc(accBio(n) || n.name, 60))}</small></div>
  <button class="irp-btn sm" data-act="accept" data-npc="${n.id}">수락</button>
  <button class="irp-btn sm ghost" data-act="decline" data-npc="${n.id}">삭제</button></div>`).join('') : '';
    const notifHtml = s.notifs.length ? `<h4 class="irp-sec">활동</h4>` + s.notifs.map(n => `<div class="irp-row">${avatar(n.from, 40)}<div class="irp-row-t">${esc(n.text)}<small>${timeAgo(n.ts)}</small></div></div>`).join('') : '';
    v.innerHTML = (reqHtml + notifHtml) || emptyState('새 활동이 없어요', '팔로우 요청, 좋아요, 댓글이 여기에 표시돼요.');
    s.notifs.forEach(n => n.read = true);
    ctx().saveMetadata();
    updateBadge();
}

function renderProfile(v) {
    const m = me();
    const mine = st().posts.filter(p => p.isUser).sort((a, b) => b.ts - a.ts);
    const r = roster();
    v.innerHTML = `<div class="irp-prof">
  ${avatar(m.name, 78, true)}
  <div class="irp-stats"><div><b>${mine.length}</b>게시물</div><div><b>${r.length}</b>팔로워</div><div><b>${r.length}</b>팔로잉</div></div>
</div>
<div class="irp-prof-name"><b>${esc(m.handle)}</b></div>
<div class="irp-chips">${r.map(a => `<span>${avatar(a.name, 20)}${esc(a.handle)}</span>`).join('')}</div>
${mine.length ? mine.map(postCard).join('') : emptyState('아직 게시물이 없어요', '첫 게시물을 공유해 보세요.', '<button class="irp-btn" data-act="tocreate">게시물 만들기</button>')}`;
}

function render() {
    const v = document.getElementById('irp-view');
    if (!v) return;
    syncCardAccounts();
    document.querySelectorAll('.irp-tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    if (!hasChat()) { v.innerHTML = emptyState('채팅을 먼저 열어 주세요', '캐릭터와 대화를 시작하면 피드가 만들어져요.'); return; }
    ({ home: renderHome, create: renderCreate, activity: renderActivity, profile: renderProfile })[tab](v);
    v.scrollTop = 0;
    updateBadge();
}

function setLoading() {
    const busy = pending > 0 || imgPending > 0;
    document.querySelector('#irp-refresh i')?.classList.toggle('fa-spin', busy);
    document.getElementById('irp-status')?.classList.toggle('show', busy);
}

/* ───────── 동작 ───────── */

function act(name, art, btn) {
    const id = art?.dataset.id;
    const p = id ? st().posts.find(x => x.id === id) : null;
    switch (name) {
        case 'like':
            if (!p) return;
            p.liked = !p.liked; p.likes = Math.max(0, p.likes + (p.liked ? 1 : -1));
            saveState(); refreshPost(id); break;
        case 'more': expanded.add(id); refreshPost(id); break;
        case 'focus': art.querySelector('.irp-cform input')?.focus(); break;
        case 'del':
            if (!p) return;
            st().posts = st().posts.filter(x => x.id !== id);
            saveState(); refreshPost(id); break;
        case 'retryimg': if (p) queueImage(id); break;
        case 'send': {
            const input = art.querySelector('.irp-cform input');
            const text = input.value.trim();
            if (!p || !text) return;
            p.comments.push({ author: me().name, text, ts: Date.now() });
            expanded.add(id);
            saveState(); refreshPost(id);
            replyToComment(id, text);
            break;
        }
        case 'gen': generateFeed(); break;
        case 'tocreate': tab = 'create'; render(); break;
        case 'share': {
            const cap = document.getElementById('irp-f-cap').value.trim();
            const photo = document.getElementById('irp-f-photo').value.trim();
            const wantImg = document.getElementById('irp-f-gen').checked;
            if (!cap && !photo) { toastr.warning('문구나 사진 설명을 입력해 주세요.'); return; }
            const post = { id: uid(), author: me().name, isUser: true, caption: cap, photo, people: [], location: document.getElementById('irp-f-loc').value.trim(), likes: 0, liked: false, ts: Date.now(), comments: [], image: '', imgState: '' };
            st().posts.push(post);
            saveState();
            tab = 'home'; render();
            if (cfg().imageGen && wantImg && photo) queueImage(post.id);
            reactToPost(post.id);
            break;
        }
        case 'accept':
        case 'decline': {
            const n = cfg().accounts.find(x => x.id === btn.dataset.npc);
            if (!n) return;
            n.status = name === 'accept' ? 'following' : 'declined';
            saveCfg(); renderAccList(); render();
            if (name === 'accept') generateFeed({ only: { name: n.name, handle: n.handle, bio: accBio(n), kind: n.type, acc: n } });
            break;
        }
    }
}

/* 화면 크기를 보이는 영역(visualViewport)에 맞춤: 모바일에서 위로 잘리는 문제 방지 */
function fitOverlay() {
    const el = document.getElementById('irp-overlay');
    if (!el) return;
    const vv = window.visualViewport;
    if (vv) {
        el.style.top = vv.offsetTop + 'px';
        el.style.left = vv.offsetLeft + 'px';
        el.style.width = vv.width + 'px';
        el.style.height = vv.height + 'px';
    } else {
        el.style.top = '0px'; el.style.left = '0px';
        el.style.width = window.innerWidth + 'px';
        el.style.height = window.innerHeight + 'px';
    }
}

function openApp() {
    if (!cfg().enabled) { toastr.info('Instagram RP가 꺼져 있어요. 확장 설정에서 켜 주세요.'); return; }
    isOpen = true;
    document.getElementById('irp-overlay').classList.add('open');
    fitOverlay();
    tab = 'home';
    render();
}
function closeApp() { isOpen = false; document.getElementById('irp-overlay').classList.remove('open'); }

function buildOverlay() {
    const el = document.createElement('div');
    el.id = 'irp-overlay';
    el.innerHTML = `<div class="irp-phone">
  <header class="irp-top"><span class="irp-logo">Instagram</span><span id="irp-status">생성 중…</span>
    <button id="irp-refresh" class="irp-ic" title="피드 새로고침"><i class="fa-solid fa-arrows-rotate"></i></button>
    <button id="irp-close" class="irp-ic" title="닫기"><i class="fa-solid fa-xmark"></i></button></header>
  <main id="irp-view"></main>
  <nav class="irp-tabs">
    <button id="irp-tab-home" data-tab="home"><i class="fa-solid fa-house"></i></button>
    <button data-tab="create"><i class="fa-regular fa-square-plus"></i></button>
    <button id="irp-tab-activity" data-tab="activity"><i class="fa-regular fa-heart"></i></button>
    <button data-tab="profile"><i class="fa-regular fa-circle-user"></i></button>
  </nav></div>`;
    document.documentElement.appendChild(el); // body 변형(transform) 영향을 피하려고 html 아래에 붙임

    el.addEventListener('click', e => { if (e.target === el) closeApp(); });
    document.getElementById('irp-close').onclick = closeApp;
    document.getElementById('irp-refresh').onclick = () => generateFeed();
    el.querySelectorAll('.irp-tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); });

    const v = document.getElementById('irp-view');
    v.addEventListener('click', e => {
        const b = e.target.closest('[data-act]');
        if (b) act(b.dataset.act, b.closest('.irp-post'), b);
    });
    v.addEventListener('keydown', e => {
        if (e.key === 'Enter' && e.target.matches('.irp-cform input')) {
            e.preventDefault();
            act('send', e.target.closest('.irp-post'), null);
        }
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen) closeApp(); });
    window.addEventListener('resize', fitOverlay);
    window.visualViewport?.addEventListener('resize', fitOverlay);
    window.visualViewport?.addEventListener('scroll', fitOverlay);
}

/* ───────── 확장 설정 패널 ───────── */

const STATUS = { requested: '팔로우 요청 중', following: '팔로잉', declined: '거절됨' };

function settingsHtml() {
    return `<div class="irp-settings"><div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b><i class="fa-brands fa-instagram"></i> Instagram RP</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">

    <div class="irp-checks">
      <label class="checkbox_label"><input type="checkbox" id="irp_enabled"><span>확장 사용</span></label>
      <label class="checkbox_label"><input type="checkbox" id="irp_auto"><span>RP에서 올릴 만한 일이 생기면 자동 게시</span></label>
      <label class="checkbox_label"><input type="checkbox" id="irp_inject"><span>최근 게시물을 RP 프롬프트에 반영</span></label>
    </div>
    <div class="irp-grid">
      <div class="irp-field"><span>판단 간격 (AI 답변 N개마다, 1=매번)</span><input type="number" id="irp_judge" class="text_pole" min="1" max="30"></div>
      <div class="irp-field"><span>한 번에 자동 게시할 최대 수</span><input type="number" id="irp_maxauto" class="text_pole" min="1" max="5"></div>
    </div>

    <hr>
    <b>사진 생성</b>
    <div class="irp-checks">
      <label class="checkbox_label"><input type="checkbox" id="irp_imggen"><span>게시물 사진 만들기 (Codex 플러그인)</span></label>
      <label class="checkbox_label"><input type="checkbox" id="irp_imgsd"><span>실패하면 Image Generation 확장으로 대체</span></label>
    </div>
    <div class="irp-field"><span>Codex 플러그인 주소</span><input type="text" id="irp_endpoint" class="text_pole"></div>
    <div class="irp-btnrow"><div id="irp_img_test" class="menu_button"><i class="fa-solid fa-image"></i><span>사진 생성 테스트</span></div></div>
    <img id="irp_test_img" alt="" style="display:none">

    <hr>
    <b>내 계정</b>
    <div class="irp-acc">
      <div class="irp-acc-top">
        <label class="irp-acc-av" title="프로필 사진 변경"><span id="irp_my_prev"></span><input type="file" accept="image/*" id="irp_my_file" hidden></label>
        <div class="irp-acc-main">
          <div class="irp-inline"><input type="text" id="irp_handle" class="text_pole" placeholder="인스타그램 아이디 (비우면 자동)"><div class="menu_button irp-sq" id="irp_my_ai" title="AI가 아이디 정하기"><i class="fa-solid fa-wand-magic-sparkles"></i></div></div>
        </div>
      </div>
    </div>

    <hr>
    <b>캐릭터 · NPC 계정</b>
    <small class="irp-note">이름은 캐릭터를 구분하는 용도라 인스타그램에는 표시되지 않아요. 직접 추가한 계정은 활동 탭에 팔로우 요청으로 도착해요.</small>
    <div id="irp_acc_list"></div>

    <div class="irp-add">
      <b>계정 추가</b>
      <select id="irp_a_type" class="text_pole"><option value="npc">NPC</option><option value="char">캐릭터</option></select>
      <select id="irp_a_pick" class="text_pole" style="display:none"></select>
      <input type="text" id="irp_a_name" class="text_pole" placeholder="이름 (구분용)">
      <div class="irp-inline"><input type="text" id="irp_a_handle" class="text_pole" placeholder="인스타그램 아이디 (비우면 AI가 자동 설정)"><div class="menu_button irp-sq" id="irp_a_ai" title="AI가 아이디 정하기"><i class="fa-solid fa-wand-magic-sparkles"></i></div></div>
      <textarea id="irp_a_bio" class="text_pole" rows="2" placeholder="소개: 성격, 말투, 외모, 유저·캐릭터와의 관계"></textarea>
      <div class="irp-inline">
        <label class="irp-acc-av" title="프로필 사진 선택"><span id="irp_a_prev"><i class="fa-solid fa-camera"></i></span><input type="file" accept="image/*" id="irp_a_file" hidden></label>
        <select id="irp_a_scope" class="text_pole"><option value="cur">현재 캐릭터/그룹에서만</option><option value="*">모든 채팅에서</option></select>
      </div>
      <div class="irp-btnrow">
        <div id="irp_add" class="menu_button"><i class="fa-solid fa-user-plus"></i><span>계정 추가 (팔로우 요청)</span></div>
        <div id="irp_extract" class="menu_button"><i class="fa-solid fa-wand-magic-sparkles"></i><span>시트에서 NPC 추출</span></div>
      </div>
    </div>

    <hr>
    <div class="irp-btnrow"><div id="irp_reset" class="menu_button"><i class="fa-solid fa-trash"></i><span>이 채팅의 피드 초기화</span></div></div>
  </div></div></div>`;
}

function avatarThumb(src, name) {
    return src ? `<img src="${esc(src)}" alt="">` : `<span style="background:hsl(${hue(name)} 42% 38%)">${esc([...String(name)][0] || '?')}</span>`;
}

function renderAccList() {
    const el = document.getElementById('irp_acc_list');
    if (!el) return;
    let list = [];
    try { list = visibleAccounts(); } catch { /* 로딩 중 */ }
    el.innerHTML = list.length ? list.map(a => `<div class="irp-acc" data-id="${a.id}">
  <div class="irp-acc-top">
    <label class="irp-acc-av" title="프로필 사진 변경">${avatarThumb(accSrc(a), a.name)}<input type="file" accept="image/*" data-f="avatarfile" hidden></label>
    <div class="irp-acc-main">
      <input type="text" class="text_pole" value="${esc(a.name)}" readonly title="구분용 이름 (인스타그램에는 표시되지 않아요)">
      <div class="irp-inline"><input type="text" class="text_pole" data-f="handle" value="${esc(a.handle)}" placeholder="인스타그램 아이디"><div class="menu_button irp-sq" data-a="aihandle" title="AI가 아이디 정하기"><i class="fa-solid fa-wand-magic-sparkles"></i></div></div>
    </div>
    ${a.source === 'card' ? '' : '<div class="menu_button irp-sq" data-a="del" title="삭제"><i class="fa-solid fa-trash"></i></div>'}
  </div>
  <textarea class="text_pole" rows="2" data-f="bio" placeholder="${a.cardAvatar ? '소개 (비우면 캐릭터 시트 사용)' : '소개: 성격, 말투, 외모, 관계'}">${esc(a.bio)}</textarea>
  <div class="irp-acc-meta"><span class="irp-pill">${a.type === 'char' ? '캐릭터' : 'NPC'}</span><span class="irp-st ${a.status}">${STATUS[a.status]}</span>${a.avatar ? '<span class="irp-link" data-a="clearav">사진 지우기</span>' : ''}${a.status === 'declined' ? '<span class="irp-link" data-a="again">다시 요청</span>' : ''}</div>
</div>`).join('') : '<small class="irp-note">이 채팅에 연결된 계정이 없어요.</small>';
}

function refreshMyPreview() {
    const el = document.getElementById('irp_my_prev');
    if (el) el.innerHTML = avatarThumb(myAvatarSrc(), ctx().name1 || '나');
}
function refreshDraftPreview() {
    const el = document.getElementById('irp_a_prev');
    if (!el) return;
    const src = draft.avatar || (draft.cardAvatar ? thumb(draft.cardAvatar) : '');
    el.innerHTML = src ? `<img src="${esc(src)}" alt="">` : '<i class="fa-solid fa-camera"></i>';
}

function fillCharPicker() {
    const sel = document.getElementById('irp_a_pick');
    if (!sel) return;
    const chars = ctx().characters || [];
    sel.innerHTML = '<option value="">ST 캐릭터에서 선택…</option>' + chars.map((c, i) => `<option value="${i}">${esc(c.name)}</option>`).join('');
}

function resetDraft() {
    draft.avatar = ''; draft.cardAvatar = '';
    jQuery('#irp_a_name, #irp_a_handle, #irp_a_bio').val('');
    jQuery('#irp_a_pick').val('');
    refreshDraftPreview();
}

async function onAddAccount() {
    const $ = jQuery;
    const name = String($('#irp_a_name').val()).trim();
    if (!name) { toastr.warning('이름을 입력해 주세요.'); return; }
    const owner = $('#irp_a_scope').val() === '*' || !ownerKey() ? '*' : ownerKey();
    if (cfg().accounts.some(a => a.name.toLowerCase() === name.toLowerCase() && (a.owner === owner || a.owner === '*' || owner === '*'))) {
        toastr.warning('같은 이름의 계정이 이미 있어요.'); return;
    }
    const bio = String($('#irp_a_bio').val()).trim();
    let handle = uniqueHandle($('#irp_a_handle').val());
    if (!handle) { toastr.info('AI가 아이디를 정하고 있어요…'); handle = await suggestHandle(name, bio); }
    const type = $('#irp_a_type').val();
    cfg().accounts.push({
        id: uid(), type, source: draft.cardAvatar ? 'st' : 'manual', cardAvatar: draft.cardAvatar,
        name, handle, avatar: draft.avatar, bio, owner, status: 'requested',
    });
    saveCfg();
    resetDraft(); renderAccList(); updateBadge();
    toastr.success('팔로우 요청을 보냈어요. 인스타그램 활동 탭에서 확인하세요.');
}

function extractNpcs() {
    if (!hasChat()) { toastr.warning('먼저 채팅을 열어 주세요.'); return; }
    const scope = document.getElementById('irp_a_scope').value;
    return enqueue(async () => {
        const c = ctx();
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈춘다. 위의 캐릭터 시트, 페르소나, 시나리오, 대화에 등장하거나 언급된 이름 있는 조연(NPC)을 추출한다. ${c.name2}와 ${c.name1}는 제외하고 최대 8명. 소셜미디어 계정을 가질 법한 인물만 고른다.

출력은 JSON 배열 하나만. 설명과 코드블록 금지. 없으면 [].
[{"name":"이름","handle":"영문 소문자 아이디","bio":"한두 문장: 성격, 말투, 외모, 주요 인물과의 관계"}]]`;
        const data = parseJson(await ask(prompt));
        if (!Array.isArray(data)) throw new Error('NPC JSON 파싱 실패');
        const skip = [c.name1, c.name2, ...cardChars().map(a => a.name)].map(x => String(x).toLowerCase());
        const owner = scope === '*' ? '*' : ownerKey();
        let n = 0;
        for (const it of data) {
            const name = String(it?.name || '').trim();
            if (!name || skip.includes(name.toLowerCase())) continue;
            if (cfg().accounts.some(a => a.name.toLowerCase() === name.toLowerCase() && (a.owner === owner || a.owner === '*' || owner === '*'))) continue;
            const handle = uniqueHandle(it.handle) || uniqueHandle(defaultHandle(name));
            cfg().accounts.push({ id: uid(), type: 'npc', source: 'manual', cardAvatar: '', name, handle, avatar: '', bio: String(it.bio || '').trim(), owner, status: 'requested' });
            n++;
        }
        saveCfg(); renderAccList(); updateBadge();
        toastr.success(n ? `NPC ${n}명에게서 팔로우 요청이 왔어요.` : '새로 추가할 NPC를 찾지 못했어요.');
    });
}

function bindSettings() {
    const s = cfg();
    const $ = jQuery;
    $('#irp_enabled').prop('checked', s.enabled).on('change', e => { s.enabled = e.target.checked; saveCfg(); updateInjection(); });
    $('#irp_auto').prop('checked', s.autoPost).on('change', e => { s.autoPost = e.target.checked; saveCfg(); });
    $('#irp_inject').prop('checked', s.inject).on('change', e => { s.inject = e.target.checked; saveCfg(); updateInjection(); });
    $('#irp_judge').val(s.judgeEvery).on('input', e => { s.judgeEvery = Math.max(1, Number(e.target.value) || 1); saveCfg(); });
    $('#irp_maxauto').val(s.maxAuto).on('input', e => { s.maxAuto = Math.min(5, Math.max(1, Number(e.target.value) || 2)); saveCfg(); });

    $('#irp_imggen').prop('checked', s.imageGen).on('change', e => { s.imageGen = e.target.checked; saveCfg(); });
    $('#irp_imgsd').prop('checked', s.imageFallbackSd).on('change', e => { s.imageFallbackSd = e.target.checked; saveCfg(); });
    $('#irp_endpoint').val(s.imageEndpoint).on('change', e => { s.imageEndpoint = e.target.value.trim() || DEFAULTS.imageEndpoint; codexOk = null; saveCfg(); });
    $('#irp_img_test').on('click', async () => {
        codexOk = null;
        toastr.info('테스트 사진을 만드는 중이에요. 시간이 좀 걸릴 수 있어요.');
        try {
            const url = await generateImage('A cup of latte on a wooden cafe table, natural window light, instagram photo', []);
            $('#irp_test_img').attr('src', url).show();
            toastr.success(`사진 생성 성공 (${lastRoute})`);
        } catch (e) { toastr.error('사진 생성 실패: ' + (e.message || e)); }
    });

    // 내 계정
    $('#irp_handle').val(s.userHandle).on('change', e => { s.userHandle = cleanHandle(e.target.value); e.target.value = s.userHandle; saveCfg(); updateInjection(); });
    $('#irp_my_file').on('change', async e => {
        const f = e.target.files?.[0]; if (!f) return;
        try { s.userAvatar = await fileToAvatar(f); saveCfg(); refreshMyPreview(); if (isOpen) render(); } catch { toastr.error('이미지를 읽지 못했어요.'); }
        e.target.value = '';
    });
    $('#irp_my_ai').on('click', async () => {
        toastr.info('AI가 아이디를 정하고 있어요…');
        const persona = ctx().powerUserSettings?.persona_description || '';
        const h = cleanHandle(await suggestHandle(ctx().name1 || '나', persona));
        if (h) { s.userHandle = h; $('#irp_handle').val(h); saveCfg(); if (isOpen) render(); }
    });
    refreshMyPreview();

    // 계정 추가 폼
    $('#irp_a_type').on('change', e => {
        const isChar = e.target.value === 'char';
        $('#irp_a_pick').toggle(isChar);
        if (isChar) fillCharPicker(); else { draft.cardAvatar = ''; refreshDraftPreview(); }
    });
    $('#irp_a_pick').on('change', e => {
        const ch = (ctx().characters || [])[Number(e.target.value)];
        if (!ch || e.target.value === '') { draft.cardAvatar = ''; refreshDraftPreview(); return; }
        draft.cardAvatar = ch.avatar;
        $('#irp_a_name').val(ch.name);
        refreshDraftPreview();
    });
    $('#irp_a_file').on('change', async e => {
        const f = e.target.files?.[0]; if (!f) return;
        try { draft.avatar = await fileToAvatar(f); refreshDraftPreview(); } catch { toastr.error('이미지를 읽지 못했어요.'); }
        e.target.value = '';
    });
    $('#irp_a_ai').on('click', async () => {
        const name = String($('#irp_a_name').val()).trim();
        if (!name) { toastr.warning('이름을 먼저 입력해 주세요.'); return; }
        toastr.info('AI가 아이디를 정하고 있어요…');
        $('#irp_a_handle').val(await suggestHandle(name, String($('#irp_a_bio').val())));
    });
    $('#irp_add').on('click', onAddAccount);
    $('#irp_extract').on('click', extractNpcs);
    $('#irp_reset').on('click', () => {
        if (!hasChat()) return;
        if (!confirm('이 채팅의 게시물과 활동 기록을 모두 지울까요?')) return;
        ctx().chatMetadata[MODULE] = { posts: [], notifs: [], unreadFeed: 0 };
        saveState(); if (isOpen) render();
    });

    // 계정 목록 (위임)
    const list = document.getElementById('irp_acc_list');
    list.addEventListener('click', async e => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const a = cfg().accounts.find(x => x.id === b.closest('.irp-acc')?.dataset.id);
        if (!a) return;
        switch (b.dataset.a) {
            case 'del': cfg().accounts = cfg().accounts.filter(x => x.id !== a.id); break;
            case 'again': a.status = 'requested'; break;
            case 'clearav': a.avatar = ''; break;
            case 'aihandle': {
                toastr.info('AI가 아이디를 정하고 있어요…');
                const h = await suggestHandle(a.name, accBio(a), a.id);
                if (h) a.handle = h;
                break;
            }
        }
        saveCfg(); renderAccList(); updateBadge(); if (isOpen) render();
    });
    list.addEventListener('change', async e => {
        const f = e.target.dataset.f;
        const a = cfg().accounts.find(x => x.id === e.target.closest('.irp-acc')?.dataset.id);
        if (!f || !a) return;
        if (f === 'handle') { a.handle = uniqueHandle(e.target.value, a.id) || a.handle; e.target.value = a.handle; }
        else if (f === 'bio') a.bio = e.target.value.trim();
        else if (f === 'avatarfile') {
            const file = e.target.files?.[0];
            if (!file) return;
            try { a.avatar = await fileToAvatar(file); } catch { toastr.error('이미지를 읽지 못했어요.'); return; }
        }
        saveCfg(); renderAccList(); if (isOpen) render();
    });
    renderAccList();
}

/* ───────── RP 이벤트 ───────── */

function onMessageReceived() {
    const s = cfg();
    if (!s.enabled || !s.autoPost || !hasChat()) return;
    judgeCounter++;
    if (judgeCounter >= s.judgeEvery) {
        judgeCounter = 0;
        setTimeout(judgePosts, 1800);
    }
}

/* ───────── 초기화 ───────── */

jQuery(() => {
    const c = ctx();
    cfg();

    const btn = document.createElement('div');
    btn.id = 'irp_button';
    btn.className = 'fa-brands fa-instagram interactable';
    btn.title = 'Instagram';
    btn.tabIndex = 0;
    btn.addEventListener('click', openApp);
    (document.getElementById('leftSendForm') || document.getElementById('rightSendForm'))?.appendChild(btn);

    buildOverlay();
    jQuery('#extensions_settings2').append(settingsHtml());
    syncCardAccounts();
    bindSettings();

    c.eventSource.on(c.eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
        expanded.clear();
        judgeCounter = 0;
        syncCardAccounts();
        updateBadge(); updateInjection(); renderAccList(); refreshMyPreview();
        if (isOpen) render();
    });
    updateBadge();
    updateInjection();
});

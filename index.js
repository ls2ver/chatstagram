/* Instagram RP – SillyTavern extension
 * 입력창 옆 버튼 → 인스타그램풍 피드. 게시물/댓글은 RP 맥락을 읽어 LLM이 생성합니다.
 */
const MODULE = 'insta_rp';
const DEFAULTS = {
    enabled: true,
    auto: true,
    everyN: 4,
    postsPerGen: 2,
    inject: true,
    userHandle: '',
    npcs: [],
};

const ctx = () => SillyTavern.getContext();

let tab = 'home';
let isOpen = false;
const expanded = new Set();
let chain = Promise.resolve();
let pending = 0;

/* ───────── 설정 / 상태 ───────── */

function cfg() {
    const c = ctx();
    if (!c.extensionSettings[MODULE]) c.extensionSettings[MODULE] = structuredClone(DEFAULTS);
    const s = c.extensionSettings[MODULE];
    for (const k in DEFAULTS) if (!(k in s)) s[k] = structuredClone(DEFAULTS[k]);
    return s;
}
const saveCfg = () => ctx().saveSettingsDebounced();

function st() {
    const md = ctx().chatMetadata;
    if (!md[MODULE]) md[MODULE] = { posts: [], notifs: [], counter: 0, unreadFeed: 0 };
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
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9가-힣]+/g, '_').replace(/^_+|_+$/g, '') || 'user';
const trunc = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fmt = n => Number(n || 0).toLocaleString();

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
    if (r) return r;
    const a = t.indexOf('['), o = t.indexOf('{');
    const order = (a >= 0 && (o < 0 || a < o)) ? [['[', ']'], ['{', '}']] : [['{', '}'], ['[', ']']];
    for (const [op, cl] of order) {
        const i = t.indexOf(op), j = t.lastIndexOf(cl);
        if (i >= 0 && j > i) { r = tryParse(t.slice(i, j + 1)); if (r) return r; }
    }
    return null;
}

/* ───────── 계정 (캐릭터 / NPC / 유저) ───────── */

function ownerKey() {
    const c = ctx();
    if (c.groupId) return 'g:' + c.groupId;
    if (c.characterId != null && c.characters[c.characterId]) return 'c:' + c.characters[c.characterId].avatar;
    return '';
}
const hasChat = () => ownerKey() !== '';

function mainChars() {
    const c = ctx();
    let list = [];
    if (c.groupId) {
        const g = c.groups?.find(x => String(x.id) === String(c.groupId));
        list = (g?.members || []).map(av => c.characters.find(ch => ch.avatar === av)).filter(Boolean);
    } else if (c.characterId != null && c.characters[c.characterId]) {
        list = [c.characters[c.characterId]];
    }
    return list.map(ch => ({ name: ch.name, handle: slug(ch.name), avatar: ch.avatar, bio: ch.description || '', kind: 'char' }));
}
const npcs = () => { const k = ownerKey(); return cfg().npcs.filter(n => n.owner === '*' || n.owner === k); };
const roster = () => [...mainChars(), ...npcs().filter(n => n.status === 'following').map(n => ({ name: n.name, handle: n.handle, bio: n.bio, kind: 'npc' }))];
const me = () => { const c = ctx(); return { name: c.name1 || '나', handle: cfg().userHandle || slug(c.name1 || 'me'), kind: 'user' }; };

function findAcc(name) {
    const n = String(name).toLowerCase();
    return [...mainChars(), ...npcs()].find(a => a.name.toLowerCase() === n || a.handle?.toLowerCase() === n);
}
function handleOf(name) {
    if (name === me().name) return me().handle;
    return findAcc(name)?.handle || slug(name);
}
function avatar(name, size = 32, ring = false) {
    const a = findAcc(name);
    const inner = a?.avatar
        ? `<img src="/thumbnail?type=avatar&file=${encodeURIComponent(a.avatar)}" alt="">`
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
    chain = p;
    return p;
}

const rosterText = list => list.map(a => `- ${a.name} (@${a.handle})${a.bio ? ': ' + trunc(a.bio.replace(/\s+/g, ' '), 160) : ''}`).join('\n');

/* ───────── 생성 작업 ───────── */

function generateFeed({ only = null, silent = false } = {}) {
    if (!hasChat()) { toastr.warning('먼저 채팅을 열어 주세요.'); return; }
    return enqueue(async () => {
        const all = roster();
        const pool = only ? [only] : all;
        if (!pool.length) return;
        const pick = only ? [only] : shuffle(pool).slice(0, Math.max(1, Math.min(cfg().postsPerGen, pool.length)));
        const c = ctx();
        const recent = st().posts.slice(-6).map(p => `- @${handleOf(p.author)}: ${trunc(p.caption, 80)}`).join('\n') || '(없음)';

        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈추고, 이 세계관 속 인스타그램 앱을 시뮬레이션한다. 위의 캐릭터 시트, 페르소나, 대화를 바탕으로 아래 "작성자" 계정이 방금 올렸을 법한 게시물을 계정당 1개씩 만든다.

작성자:
${rosterText(pick)}

전체 계정 (댓글 작성자로 쓸 수 있음):
${rosterText(all)}

최근 게시물 (비슷한 내용 반복 금지):
${recent}

규칙:
- 각 계정의 성격, 말투, 직업, 취향을 지킨다. ${c.name1}의 말, 행동, 생각을 대신 쓰지 않는다.
- 롤플레이에서 실제로 일어난 일과 현재 시간대, 장소만 반영한다. 아직 일어나지 않은 일이나 그 계정이 알 수 없는 비밀은 쓰지 않는다.
- 모든 게시물이 RP 사건일 필요는 없다. 일상, 취향, 일 이야기를 섞고 RP 사건은 자연스러울 때만 언급한다.
- 사진은 없으므로 "photo"에 사진에 담긴 장면을 한 줄로 묘사한다.
- 댓글은 0~3개. 작성자는 전체 계정 또는 그럴듯한 일반 팔로워 이름. ${c.name1}의 계정으로는 쓰지 않는다.
- 언어는 대화에 쓰인 언어와 같게. 해시태그는 caption 안에 자연스럽게 넣는다.

출력은 JSON 배열 하나만. 설명과 코드블록 금지.
[{"author":"작성자 이름","caption":"","photo":"","location":"","likes":0,"comments":[{"author":"","text":""}]}]]`;

        const data = parseJson(await ask(prompt));
        const arr = Array.isArray(data) ? data : data?.posts;
        if (!Array.isArray(arr)) throw new Error('피드 JSON 파싱 실패');

        const state = st();
        let added = 0;
        for (const it of arr) {
            const key = String(it.author || '').toLowerCase();
            const acc = pick.find(a => a.name.toLowerCase() === key || a.handle.toLowerCase() === key) || (pick.length === 1 ? pick[0] : null);
            if (!acc || !it.caption) continue;
            const ts = Date.now() - Math.floor(Math.random() * 25 * 60000);
            state.posts.push({
                id: uid(), author: acc.name, isUser: false,
                caption: trunc(it.caption, 600), photo: trunc(it.photo || '', 200), location: trunc(it.location || '', 60),
                likes: Math.max(0, Math.min(99999, Number(it.likes) || Math.floor(Math.random() * 300))),
                liked: false, ts,
                comments: cleanComments(it.comments, ts),
            });
            added++;
        }
        state.posts = state.posts.slice(-60);
        state.unreadFeed = (state.unreadFeed || 0) + added;
        saveState();
        if (isOpen && tab === 'home') { state.unreadFeed = 0; saveState(); render(); }
        else if (added) toastr.info(`Instagram: 새 게시물 ${added}개`);
    });
}

function cleanComments(list, base) {
    const myName = me().name;
    return (Array.isArray(list) ? list : []).slice(0, 4)
        .map((cm, i) => ({ author: String(cm.author || '').slice(0, 40), text: trunc(cm.text, 300), ts: base + (i + 1) * 60000 }))
        .filter(cm => cm.author && cm.text && cm.author !== myName);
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
        const likers = shuffle(all).slice(0, 2).map(a => a.handle);
        if (likers.length) notify('like', all.find(a => a.handle === likers[0])?.name || likers[0], postId, `${likers.join(', ')}님 외 ${Math.max(post.likes - likers.length, 0)}명이 회원님의 게시물을 좋아합니다.`);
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
            act = s.notifs.filter(x => !x.read).length + npcs().filter(x => x.status === 'requested').length;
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
    const h = hue(p.photo || p.caption || p.id);
    return `<div class="irp-photo" style="--h1:${h};--h2:${(h + 50) % 360}">${p.photo ? `<p>${esc(p.photo)}</p>` : '<i class="fa-regular fa-image"></i>'}</div>`;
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
        : emptyState('아직 피드가 비어 있어요', '새로고침을 눌러 지금 RP 상황에 맞는 게시물을 불러오세요.', '<button class="irp-btn" data-act="gen">피드 불러오기</button>');
}

function renderCreate(v) {
    v.innerHTML = `<div class="irp-form">
  <label>사진 설명 <small>(사진 대신 장면을 글로 적어요)</small></label>
  <input id="irp-f-photo" type="text" maxlength="200" placeholder="예) 퇴근길 노을 진 한강">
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
    const reqs = npcs().filter(n => n.status === 'requested');
    const reqHtml = reqs.length ? `<h4 class="irp-sec">팔로우 요청</h4>` + reqs.map(n => `<div class="irp-row">
  ${avatar(n.name, 44)}<div class="irp-row-t"><b>${esc(n.handle)}</b><small>${esc(trunc(n.bio || n.name, 60))}</small></div>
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
<div class="irp-prof-name"><b>${esc(m.name)}</b><small>@${esc(m.handle)}</small></div>
<div class="irp-chips">${r.map(a => `<span>${avatar(a.name, 20)}${esc(a.handle)}</span>`).join('')}</div>
${mine.length ? mine.map(postCard).join('') : emptyState('아직 게시물이 없어요', '첫 게시물을 공유해 보세요.', '<button class="irp-btn" data-act="tocreate">게시물 만들기</button>')}`;
}

function render() {
    const v = document.getElementById('irp-view');
    if (!v) return;
    document.querySelectorAll('.irp-tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    if (!hasChat()) { v.innerHTML = emptyState('채팅을 먼저 열어 주세요', '캐릭터와 대화를 시작하면 피드가 만들어져요.'); return; }
    ({ home: renderHome, create: renderCreate, activity: renderActivity, profile: renderProfile })[tab](v);
    v.scrollTop = 0;
    updateBadge();
}

function setLoading() {
    document.querySelector('#irp-refresh i')?.classList.toggle('fa-spin', pending > 0);
    document.getElementById('irp-status')?.classList.toggle('show', pending > 0);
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
            if (!cap && !photo) { toastr.warning('문구나 사진 설명을 입력해 주세요.'); return; }
            const post = { id: uid(), author: me().name, isUser: true, caption: cap, photo, location: document.getElementById('irp-f-loc').value.trim(), likes: 0, liked: false, ts: Date.now(), comments: [] };
            st().posts.push(post);
            saveState();
            tab = 'home'; render();
            reactToPost(post.id);
            break;
        }
        case 'accept':
        case 'decline': {
            const n = cfg().npcs.find(x => x.id === btn.dataset.npc);
            if (!n) return;
            n.status = name === 'accept' ? 'following' : 'declined';
            saveCfg(); renderNpcList(); render();
            if (name === 'accept') generateFeed({ only: { name: n.name, handle: n.handle, bio: n.bio, kind: 'npc' }, silent: true });
            break;
        }
    }
}

function openApp() {
    if (!cfg().enabled) { toastr.info('Instagram RP가 꺼져 있어요. 확장 설정에서 켜 주세요.'); return; }
    isOpen = true;
    document.getElementById('irp-overlay').classList.add('open');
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
    document.body.appendChild(el);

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
            const art = e.target.closest('.irp-post');
            act('send', art, null);
        }
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen) closeApp(); });
}

/* ───────── 확장 설정 패널 ───────── */

const STATUS_LABEL = { requested: '팔로우 요청 중', following: '팔로잉', declined: '거절됨' };

function settingsHtml() {
    return `<div class="irp-settings"><div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b><i class="fa-brands fa-instagram"></i> Instagram RP</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
    <label class="checkbox_label"><input type="checkbox" id="irp_enabled"><span>확장 사용</span></label>
    <label class="checkbox_label"><input type="checkbox" id="irp_auto"><span>RP 진행 중 게시물 자동 생성</span></label>
    <label class="checkbox_label"><input type="checkbox" id="irp_inject"><span>최근 게시물을 RP 프롬프트에 반영</span></label>
    <div class="irp-grid">
      <label>자동 생성 주기 (AI 답변 N개마다)<input type="number" id="irp_everyN" class="text_pole" min="1" max="30"></label>
      <label>1회 생성 게시물 수<input type="number" id="irp_perGen" class="text_pole" min="1" max="5"></label>
    </div>
    <label>내 계정 아이디 (비우면 페르소나 이름 사용)<input type="text" id="irp_handle" class="text_pole" placeholder="my_handle"></label>
    <hr>
    <b>NPC 계정</b>
    <small class="irp-note">추가한 NPC는 인스타그램 앱의 활동 탭에 팔로우 요청으로 도착하고, 수락하면 게시물을 올려요.</small>
    <div id="irp_npc_list"></div>
    <div class="irp-add">
      <input type="text" id="irp_n_name" class="text_pole" placeholder="이름">
      <input type="text" id="irp_n_handle" class="text_pole" placeholder="아이디 (비우면 자동)">
      <textarea id="irp_n_bio" class="text_pole" rows="2" placeholder="소개: 성격, 말투, 유저·캐릭터와의 관계"></textarea>
      <select id="irp_n_scope" class="text_pole"><option value="cur">현재 캐릭터/그룹에서만</option><option value="*">모든 채팅에서</option></select>
      <div class="irp-btns">
        <div id="irp_add" class="menu_button"><i class="fa-solid fa-user-plus"></i> NPC 추가</div>
        <div id="irp_extract" class="menu_button"><i class="fa-solid fa-wand-magic-sparkles"></i> 캐릭터/페르소나 시트에서 NPC 추출</div>
      </div>
    </div>
    <hr>
    <div id="irp_reset" class="menu_button"><i class="fa-solid fa-trash"></i> 이 채팅의 피드 초기화</div>
  </div></div></div>`;
}

function renderNpcList() {
    const el = document.getElementById('irp_npc_list');
    if (!el) return;
    let list = [];
    try { list = npcs(); } catch { /* 로딩 중 */ }
    el.innerHTML = list.length ? list.map(n => `<div class="irp-npc" data-id="${n.id}">
  <div class="irp-npc-t"><b>${esc(n.name)}</b> <small>@${esc(n.handle)}</small> <span class="irp-st ${n.status}">${STATUS_LABEL[n.status]}</span>
    <div class="irp-npc-bio">${esc(trunc(n.bio, 120))}</div></div>
  <div class="irp-npc-b">${n.status === 'declined' ? '<div class="menu_button" data-a="again" title="다시 요청"><i class="fa-solid fa-rotate-right"></i></div>' : ''}<div class="menu_button" data-a="del" title="삭제"><i class="fa-solid fa-trash"></i></div></div>
</div>`).join('') : '<small class="irp-note">이 채팅에 연결된 NPC가 없어요.</small>';
}

function addNpc({ name, handle, bio, scope }) {
    name = String(name || '').trim();
    if (!name) return false;
    const owner = scope === '*' || !ownerKey() ? '*' : ownerKey();
    if (cfg().npcs.some(n => n.name.toLowerCase() === name.toLowerCase() && (n.owner === owner || n.owner === '*' || owner === '*'))) return false;
    cfg().npcs.push({ id: uid(), name, handle: slug(handle || name), bio: String(bio || '').trim(), owner, status: 'requested' });
    saveCfg();
    return true;
}

function extractNpcs() {
    if (!hasChat()) { toastr.warning('먼저 채팅을 열어 주세요.'); return; }
    const scope = document.getElementById('irp_n_scope').value;
    return enqueue(async () => {
        const c = ctx();
        const prompt = `[시스템 지시 (OOC): 롤플레이 진행을 잠시 멈춘다. 위의 캐릭터 시트, 페르소나, 시나리오, 대화에 등장하거나 언급된 이름 있는 조연(NPC)을 추출한다. ${c.name2}와 ${c.name1}는 제외하고 최대 8명. 소셜미디어 계정을 가질 법한 인물만 고른다.

출력은 JSON 배열 하나만. 설명과 코드블록 금지. 없으면 [].
[{"name":"이름","handle":"영문 소문자 아이디","bio":"한두 문장: 성격, 말투, 주요 인물과의 관계"}]]`;
        const data = parseJson(await ask(prompt));
        if (!Array.isArray(data)) throw new Error('NPC JSON 파싱 실패');
        const mainNames = [c.name1, c.name2, ...mainChars().map(a => a.name)].map(x => String(x).toLowerCase());
        let n = 0;
        for (const it of data) {
            if (!it?.name || mainNames.includes(String(it.name).toLowerCase())) continue;
            if (addNpc({ ...it, scope })) n++;
        }
        renderNpcList(); updateBadge();
        toastr.success(n ? `NPC ${n}명에게서 팔로우 요청이 왔어요.` : '새로 추가할 NPC를 찾지 못했어요.');
    });
}

function bindSettings() {
    const s = cfg();
    const $ = jQuery;
    $('#irp_enabled').prop('checked', s.enabled).on('change', e => { s.enabled = e.target.checked; saveCfg(); updateInjection(); });
    $('#irp_auto').prop('checked', s.auto).on('change', e => { s.auto = e.target.checked; saveCfg(); });
    $('#irp_inject').prop('checked', s.inject).on('change', e => { s.inject = e.target.checked; saveCfg(); updateInjection(); });
    $('#irp_everyN').val(s.everyN).on('input', e => { s.everyN = Math.max(1, Number(e.target.value) || 4); saveCfg(); });
    $('#irp_perGen').val(s.postsPerGen).on('input', e => { s.postsPerGen = Math.min(5, Math.max(1, Number(e.target.value) || 2)); saveCfg(); });
    $('#irp_handle').val(s.userHandle).on('input', e => { s.userHandle = e.target.value.trim(); saveCfg(); });

    $('#irp_add').on('click', () => {
        const ok = addNpc({ name: $('#irp_n_name').val(), handle: $('#irp_n_handle').val(), bio: $('#irp_n_bio').val(), scope: $('#irp_n_scope').val() });
        if (!ok) { toastr.warning('이름이 비었거나 이미 있는 NPC예요.'); return; }
        $('#irp_n_name, #irp_n_handle, #irp_n_bio').val('');
        renderNpcList(); updateBadge();
        toastr.success('팔로우 요청을 보냈어요. 인스타그램 활동 탭에서 확인하세요.');
    });
    $('#irp_extract').on('click', extractNpcs);
    $('#irp_reset').on('click', () => {
        if (!hasChat()) return;
        if (!confirm('이 채팅의 게시물과 활동 기록을 모두 지울까요?')) return;
        ctx().chatMetadata[MODULE] = { posts: [], notifs: [], counter: 0, unreadFeed: 0 };
        saveState(); if (isOpen) render();
    });
    $('#irp_npc_list').on('click', '[data-a]', e => {
        const row = e.currentTarget.closest('.irp-npc');
        const n = cfg().npcs.find(x => x.id === row.dataset.id);
        if (!n) return;
        if (e.currentTarget.dataset.a === 'del') cfg().npcs = cfg().npcs.filter(x => x.id !== n.id);
        else n.status = 'requested';
        saveCfg(); renderNpcList(); updateBadge(); if (isOpen) render();
    });
    renderNpcList();
}

/* ───────── RP 이벤트 ───────── */

function onMessageReceived() {
    const s = cfg();
    if (!s.enabled || !s.auto || !hasChat()) return;
    const state = st();
    state.counter = (state.counter || 0) + 1;
    if (state.counter >= s.everyN) {
        state.counter = 0;
        setTimeout(() => generateFeed({ silent: true }), 2500);
    }
    ctx().saveMetadata();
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
    bindSettings();

    c.eventSource.on(c.eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
        expanded.clear();
        updateBadge(); updateInjection(); renderNpcList();
        if (isOpen) render();
    });
    updateBadge();
    updateInjection();
});

/* 오늘의 레이더 — 읽기 전용 대시보드
 *
 * 구조
 *  1. 설정·저장소(localStorage)   연결 정보와 토큰 만료일만 저장. [연결 해제] 때 모두 지움
 *  2. GitHub 읽기                 ghFetch / ghGetJSON / ghTestConnection (GET만 사용)
 *  3. 데이터 접근                  live: 비공개 데이터 저장소, sample: ./sample/ (가짜 데이터)
 *  4. 공통 도구                    이스케이프, 날짜·숫자 표기, 점수 계산
 *  5. 화면                         홈 / 공고 / 관심회사 / 회사 카드 / 비교 / 시장 분석 / 설정
 *  6. 이벤트·이동                  data-act 위임, history(주소에는 아무것도 넣지 않음)
 *
 * 원칙: 쓰기 기능 없음. 데이터는 메모리에만 두고 기기에 캐시하지 않음.
 *       회사명은 주소(쿼리·#)에 넣지 않음. 외부 스크립트·폰트 없음(CSP로 차단).
 */
'use strict';
(() => {
  /* ───────────── 1. 설정·저장소 ───────────── */
  const GH_API = 'https://api.github.com';
  const LS_PREFIX = 'radar.';
  const LS_CONN = LS_PREFIX + 'conn.v1';
  const LS_EXP = LS_PREFIX + 'tokenExp.v1';
  const TOKEN_WARN_DAYS = 14;
  const RELOAD_AFTER_MS = 30 * 60 * 1000;
  const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const AXES = ['salary', 'stability', 'growth', 'fit', 'commute'];
  const AXIS_LABEL = { salary: '연봉', stability: '회사 규모·안정성', growth: '성장성', fit: '직무 적합도', commute: '통근 거리' };

  function loadConn() {
    try {
      const c = JSON.parse(localStorage.getItem(LS_CONN) || 'null');
      if (c && c.owner && c.repo && c.token) return { owner: c.owner, repo: c.repo, branch: c.branch || 'main', token: c.token };
    } catch (e) { /* 깨진 값은 무시 */ }
    return null;
  }
  function saveConn(c) { localStorage.setItem(LS_CONN, JSON.stringify(c)); }
  function clearDevice() {
    // 이 앱이 쓴 키만 지움(같은 출처의 다른 앱 데이터는 건드리지 않음)
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(LS_PREFIX)) sessionStorage.removeItem(k);
    }
  }

  /* ───────────── 2. GitHub 읽기 ───────────── */
  // fine-grained 토큰이면 GitHub이 응답마다 만료 시각을 헤더로 알려 줌(classic 토큰은 없음)
  let ghTokenExpirationRaw = null;
  function parseGhTokenExpiration(raw) {
    if (!raw) return null;
    const d = new Date(String(raw).trim().replace(' ', 'T').replace(/ UTC$/, 'Z').replace(/ ([+-]\d{4})$/, '$1'));
    return isNaN(d.getTime()) ? null : d;
  }
  function encPath(path) { return path.split('/').map(encodeURIComponent).join('/'); }

  async function ghFetch(cfg, path, opts = {}) {
    const url = `${GH_API}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encPath(path)}${opts.query || ''}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), opts.timeoutMs || 20000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: opts.accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      const expHeader = res.headers && res.headers.get && res.headers.get('github-authentication-token-expiration');
      if (expHeader) {
        ghTokenExpirationRaw = expHeader;
        try { localStorage.setItem(LS_EXP, expHeader); } catch (e) { /* 저장 실패는 무시 */ }
      }
      if (res.status === 401) {
        const expiredAt = parseGhTokenExpiration(expHeader || ghTokenExpirationRaw);
        const hint = expiredAt ? ` (만료일: ${fmtDate(kstDateKey(expiredAt))})` : '';
        throw new Error(`GitHub 토큰이 만료됐거나 더 이상 유효하지 않아요${hint}. 설정에서 토큰을 다시 확인해 주세요.`);
      }
      return res;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('요청 시간이 초과됐어요. 네트워크 상태를 확인하고 다시 시도해 주세요.');
      if (e instanceof TypeError) throw new Error('GitHub에 연결하지 못했어요. 네트워크 상태를 확인해 주세요.');
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // JSON 파일 읽기. 없으면 { data: null }. 배열·객체 모두 그대로 돌려줌.
  async function ghGetJSON(cfg, path) {
    const query = `?ref=${encodeURIComponent(cfg.branch || 'main')}`;
    const res = await ghFetch(cfg, path, { query });
    if (res.status === 404) return { data: null, sha: null };
    if (res.status === 403) throw new Error('접근이 거부됐어요. 토큰에 이 저장소의 Contents 읽기 권한이 있는지 확인해 주세요.');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message ? `GitHub 읽기 실패: ${body.message}` : `GitHub 읽기 실패 (${res.status})`);
    }
    const json = await res.json();
    if (Array.isArray(json)) throw new Error(`${path} 자리에 파일이 아니라 폴더가 있어요.`);
    let text;
    if (json.content != null && json.encoding === 'base64' && json.content !== '') {
      text = base64ToUtf8(json.content);
    } else if (json.size > 0) {
      // 1MB가 넘으면 content가 비어서 옴 → 원본(raw)으로 다시 요청
      const rawRes = await ghFetch(cfg, path, { query, accept: 'application/vnd.github.raw' });
      if (!rawRes.ok) throw new Error(`파일이 커서(1MB 이상) 읽지 못했어요 (${rawRes.status}).`);
      text = await rawRes.text();
    } else {
      return { data: null, sha: json.sha };
    }
    try {
      return { data: JSON.parse(text), sha: json.sha };
    } catch (e) {
      throw new Error(`${path} 파일 형식이 올바르지 않아요(JSON 아님).`);
    }
  }

  async function ghTestConnection(cfg) {
    const res = await ghFetch(cfg, '', { query: '' });
    if (res.status === 404) throw new Error('저장소를 찾을 수 없어요. 계정명·저장소 이름과, 토큰에 이 저장소가 선택돼 있는지 확인해 주세요.');
    if (res.status === 403) throw new Error('접근이 거부됐어요. 토큰 권한(Contents: Read-only)을 확인해 주세요.');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message ? `연결 실패: ${body.message}` : `연결 실패 (${res.status})`);
    }
    const latest = await ghGetJSON(cfg, 'data/latest.json');
    return { hasLatest: latest.data != null };
  }

  function base64ToUtf8(b64) {
    const binary = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /* ───────────── 3. 데이터 접근 ───────────── */
  async function getLocalJSON(path) {
    const res = await fetch(path, { cache: 'no-store', credentials: 'omit' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`샘플 데이터를 읽지 못했어요 (${res.status})`);
    return res.json();
  }
  const Data = {
    async latest() {
      if (S.mode === 'sample') return getLocalJSON('sample/latest.json');
      return (await ghGetJSON(S.conn, 'data/latest.json')).data;
    },
    async summary(key) {
      if (!KEY_RE.test(key)) return null;
      if (S.mode === 'sample') return getLocalJSON(`sample/summary/${key}.json`);
      return (await ghGetJSON(S.conn, `data/summary/${key}.json`)).data;
    },
    async notes(key) {
      if (!KEY_RE.test(key)) return null;
      if (S.mode === 'sample') return getLocalJSON(`sample/notes/${key}.json`);
      return (await ghGetJSON(S.conn, `data/notes/${key}.json`)).data;
    },
  };

  /* ───────────── 상태 ───────────── */
  const S = {
    conn: null,
    mode: 'none',            // none | live | sample
    latest: null,
    loading: false,
    error: null,
    loadedAt: 0,
    stack: [{ name: 'home' }],
    details: new Map(),      // key → { summary, notes, error, loading }
    pf: { q: '', status: 'open', watch: false, kw: false, sort: 'recent', limit: 30 },
    mwin: '12m',
    cmp: { keys: null, picking: false },
    weights: null,
    form: null,
  };

  /* ───────────── 4. 공통 도구 ───────────── */
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) { return v == null ? '' : String(v).replace(/[&<>"']/g, c => ESC[c]); }
  function safeUrl(u, hosts) {
    try {
      const url = new URL(String(u));
      if (url.protocol !== 'https:') return null;
      if (hosts && !hosts.some(h => url.hostname === h || url.hostname.endsWith('.' + h))) return null;
      return url.href;
    } catch (e) { return null; }
  }
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  function kstDateKey(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }
  function parseKey(k) { const [y, m, d] = String(k).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
  function daysBetween(a, b) { return Math.round((parseKey(b) - parseKey(a)) / 86400000); }
  function fmtDate(k) { if (!k) return '-'; const d = parseKey(k); return `${k.slice(0, 4)}.${k.slice(5, 7)}.${k.slice(8, 10)} (${WD[d.getUTCDay()]})`; }
  function fmtDot(k) { return k ? `${k.slice(0, 4)}.${k.slice(5, 7)}.${k.slice(8, 10)}` : '-'; }
  function fmtShortDot(k) { return k ? `${k.slice(5, 7)}.${k.slice(8, 10)}` : '-'; }
  function fmtYm(ym) { return ym ? `${ym.slice(0, 4)}.${ym.slice(5, 7)}` : ''; }
  function fmtTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return null;
    const p = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(d);
    const g = t => (p.find(x => x.type === t) || {}).value || '';
    return { date: `${g('month')}월 ${g('day')}일 (${g('weekday')})`, time: `${g('dayPeriod')} ${g('hour')}:${g('minute')}`, key: kstDateKey(d) };
  }
  function num(v) { return v == null || isNaN(v) ? null : Number(v); }
  function fmtInt(v) { return v == null ? '-' : Math.round(v).toLocaleString('ko-KR'); }
  function fmtWon(v) { return v == null ? '-' : `${Math.round(v / 10000).toLocaleString('ko-KR')}만원`; }
  function fmtPct(v, signed) { if (v == null) return '-'; const r = Math.round(v * 10) / 10; return `${signed && r > 0 ? '+' : ''}${r}%`; }
  function fmtMin(m) { if (!m) return '-'; const h = Math.floor(m / 60), mm = m % 60; return h ? `${h}시간${mm ? ` ${mm}분` : ''}` : `${mm}분`; }
  function ratio(v, base) { return v == null || !base ? null : Math.round(v / base * 100); }
  function hasBatchim(word) {
    const ch = String(word || '').trim().slice(-1);
    const code = ch.charCodeAt(0) - 0xAC00;
    if (code < 0 || code > 11171) return /[0-9LMNRlmnr]$/.test(ch);
    return code % 28 !== 0;
  }
  function josa(word, a, b) { return hasBatchim(word) ? a : b; }
  function tierLabel(t) { return t === 1 ? '1지망' : t === 2 ? '2지망' : t === 'watch' ? '지켜보는 곳' : ''; }
  function nextLabel(nx, today) {
    if (!nx || !nx.month) return null;
    const y = Number(nx.month.slice(0, 4)), m = Number(nx.month.slice(5, 7));
    const sameYear = today && Number(today.slice(0, 4)) === y;
    return `${sameYear ? '' : y + '년 '}${m}월 ${nx.part || ''}`.trim();
  }
  function totalScore(indices, weights) {
    let n = 0, d = 0;
    for (const a of AXES) {
      const v = indices ? indices[a] : null, w = Number(weights[a] || 0);
      if (v != null && w > 0) { n += v * w; d += w; }
    }
    return d ? Math.round(n / d) : null;
  }
  function today() { return S.mode === 'sample' && S.latest && S.latest.today ? S.latest.today : kstDateKey(); }
  function dday(p) {
    if (!p.expires_on || p.closed_on) return null;
    return daysBetween(today(), p.expires_on);
  }
  function ddayText(d) { return d == null ? '' : d < 0 ? '마감일 지남' : d === 0 ? 'D-day' : `D-${d}`; }
  function companies() { return (S.latest && S.latest.companies) || []; }
  function companyByKey(key) { return companies().find(c => c.key === key) || null; }
  function soonDays() { return 7; }

  const ICON = {
    gear: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#111827" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"></path></svg>',
    back: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#111827" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg>',
    search: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#4B5563" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>',
    plus: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>',
    home: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 10l9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"></path></svg>',
    postings: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2"></rect><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"></path></svg>',
    companies: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16M15 9h4a1 1 0 0 1 1 1v11M3 21h18M8 8h3M8 12h3M8 16h3"></path></svg>',
    trends: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 20V11M12 20V4M19 20v-7M3 20h18"></path></svg>',
  };

  /* ───────────── 5. 화면 ───────────── */
  const TABS = [['home', '홈'], ['postings', '공고'], ['companies', '회사'], ['trends', '분석']];
  function tabbar(active) {
    return `<nav class="tabbar" aria-label="주요 화면">${TABS.map(([k, label]) =>
      `<button class="tab${k === active ? ' on' : ''}" data-act="tab" data-tab="${k}"${k === active ? ' aria-current="page"' : ''}>${ICON[k]}${label}</button>`).join('')}</nav>`;
  }
  function backHeader(title, extra = '') {
    return `<header class="hdBack${extra ? ' split' : ''}"><div class="row"><button class="iconBtn plain" data-act="back" aria-label="뒤로">${ICON.back}</button>${title ? `<h1>${esc(title)}</h1>` : ''}</div>${extra}</header>`;
  }
  function commonBanners() {
    let h = '';
    if (S.mode === 'sample') h += `<div class="banner info"><span>샘플 데이터를 보고 있어요. 회사·수치는 모두 가짜예요.</span><button data-act="go" data-view="settings">연결하기</button></div>`;
    const exp = tokenExpiry();
    if (S.mode === 'live' && exp && exp.days <= TOKEN_WARN_DAYS) {
      h += `<div class="banner warn"><span>${exp.days < 0 ? `읽기 토큰이 ${fmtDate(exp.key)}에 만료됐어요.` : `읽기 토큰이 ${exp.days}일 뒤(${fmtDate(exp.key)}) 만료돼요.`}</span><button data-act="go" data-view="settings">설정</button></div>`;
    }
    if (S.error) h += `<div class="banner err"><span>${esc(S.error)}</span><button data-act="reload">다시 시도</button></div>`;
    return h;
  }
  function tokenExpiry() {
    const raw = ghTokenExpirationRaw || localStorage.getItem(LS_EXP);
    const d = parseGhTokenExpiration(raw);
    if (!d) return null;
    const key = kstDateKey(d);
    return { key, days: daysBetween(kstDateKey(), key) };
  }
  function loadingBlock() { return `<p class="empty" role="status">${S.loading ? '데이터를 불러오는 중이에요…' : '데이터가 없어요.'}</p>`; }

  function postingCard(p, opts = {}) {
    const c = p.company_key ? companyByKey(p.company_key) : null;
    const isCurrent = S.latest && S.latest.current && p.company_key === S.latest.current.key;
    const label = c ? `${c.name} · ${tierLabel(c.tier)}` : isCurrent ? `${p.company_name || '-'} · 현재 회사` : `${p.company_name || '회사 미상'}${p.keyword_match ? ' · 키워드 매칭' : ''}`;
    const d = dday(p);
    const isNew = S.latest.postings.new_ids.includes(p.id);
    const right = opts.newBadge && isNew ? '<span class="new">NEW</span>' : d != null ? `<span class="dd${d <= soonDays() ? ' soon' : ''}">${ddayText(d)}</span>` : (isNew ? '<span class="new">NEW</span>' : '');
    const tags = [p.experience, p.location, p.job_type, p.salary].filter(Boolean).slice(0, 4);
    const url = safeUrl(p.url);
    const act = c ? `data-act="company" data-key="${esc(c.key)}"` : url ? `data-act="ext" data-url="${esc(url)}"` : '';
    const matched = (p.matched || []).slice(0, 4);
    const tagName = act ? 'button' : 'div';
    return `<article class="pwrap">
      <${tagName} class="pcard" ${act} ${act ? `aria-label="${esc((c ? c.name + ' 회사 카드: ' : '공고 열기: ') + (p.title || ''))}"` : ''}>
        <div class="top"><span class="co${c ? ' watch' : ''}">${esc(label)}</span>${right}</div>
        <span class="ttl">${esc(p.title || '(제목 없음)')}</span>
        ${tags.length ? `<div class="tags">${tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
        ${p.keyword_match ? `<div class="mt"><b>내 키워드 ${p.keyword_match}개 일치</b><span>${esc(matched.join(' · '))}</span></div>` : ''}
      </${tagName}>
      ${url && c ? `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer">사람인에서 공고 보기 ↗</a>` : ''}
    </article>`;
  }
  function closedItem(p) {
    const c = p.company_key ? companyByKey(p.company_key) : null;
    const act = c ? `data-act="company" data-key="${esc(c.key)}"` : '';
    const tag = c ? 'button' : 'div';
    return `<${tag} class="li col" ${act}>
      <div class="lineTop"><span class="s">${esc(c ? c.name : p.company_name || '-')}</span><span class="period">마감</span></div>
      <span class="m dim">${esc(p.title || '(제목 없음)')}</span>
      <span class="period">${fmtDot(p.first_seen)} ~ ${fmtShortDot(p.last_seen)} · ${p.posted_days}일 게시</span>
    </${tag}>`;
  }

  // 홈
  function viewHome() {
    const L = S.latest;
    const st = L && L.status && L.status.saramin;
    const t = st && st.last_run ? fmtTime(st.last_run) : null;
    const meta = t ? `${t.date} · ${t.time} 수집${st.result === 'error' || st.result === 'partial' ? ' (일부 실패)' : ''}` : L ? '아직 수집 기록이 없어요' : fmtDate(kstDateKey());
    let h = `<header class="hd"><div class="stack"><span class="meta">${esc(meta)}</span><h1>오늘의 레이더</h1></div>
      <button class="iconBtn" data-act="go" data-view="settings" aria-label="설정">${ICON.gear}</button></header>`;
    h += commonBanners();
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    const c = L.counts || {};
    h += `<section class="stats">
      <button class="stat" data-act="toPostings" data-sort="recent"><span class="k">새 공고</span><span class="v c-blue">${fmtInt(c.new)}</span></button>
      <button class="stat" data-act="toPostings" data-sort="deadline"><span class="k">마감 임박</span><span class="v c-orange">${fmtInt(c.closing_soon)}</span></button>
      <button class="stat" data-act="tab" data-tab="companies"><span class="k">관심회사</span><span class="v">${fmtInt(c.watch_companies)}</span></button>
    </section>`;
    // 채용 시즌 신호
    const sig = (L.signals || [])[0];
    h += `<section class="card dark"><span class="kicker">채용 시즌 신호</span>`;
    if (sig) {
      const nx = nextLabel(sig.next_expected, today());
      const months = (sig.season_months || []).map(m => `${m}월`).join('·');
      const text = sig.next_expected.basis === 'recurring_month' && months
        ? `${esc(sig.name)}${josa(sig.name, '은', '는')} 지난 공고 이력상 ${esc(months)}에 공고를 냈어요. 다음 예상 시기는 <b>${esc(nx)}</b>${josa(nx, '이에요', '예요')}.`
        : `${esc(sig.name)}의 공고 간격으로 보면 다음 예상 시기는 <b>${esc(nx)}</b>${josa(nx, '이에요', '예요')}.`;
      h += `<p class="lead">${text}</p><button class="link" data-act="company" data-key="${esc(sig.key)}">${esc(sig.name)} 카드 보기 →</button>`;
      const others = (L.signals || []).slice(1, 3);
      if (others.length) h += `<span class="note">${others.map(s => `${esc(s.name)} ${esc(nextLabel(s.next_expected, today()))}`).join(' · ')}</span>`;
    } else {
      h += `<p class="lead">관심회사의 공고 이력이 2회 이상 쌓이면 다음 채용 시기를 알려 드려요.</p>`;
    }
    h += `</section>`;
    // 새 공고
    const byId = new Map(L.postings.open.map(p => [p.id, p]));
    const news = L.postings.new_ids.map(id => byId.get(id)).filter(Boolean).slice(0, 3);
    h += `<section class="sec"><div class="secHd"><h2>새로 올라온 공고</h2><button class="more" data-act="toPostings" data-sort="recent">전체 보기</button></div>
      ${news.length ? news.map(p => postingCard(p, { newBadge: true })).join('') : '<p class="empty">마지막 수집에서 새로 올라온 공고가 없어요.</p>'}</section>`;
    // 마감 임박
    const soon = L.postings.closing_soon_ids.map(id => byId.get(id)).filter(Boolean)
      .map(p => ({ p, d: dday(p) })).filter(x => x.d != null && x.d >= 0 && x.d <= soonDays()).sort((a, b) => a.d - b.d).slice(0, 5);
    h += `<section class="sec"><h2 class="secHd">마감 임박</h2>${soon.length ? `<div class="list">${soon.map(({ p, d }) => {
      const co = p.company_key ? companyByKey(p.company_key) : null;
      const url = safeUrl(p.url);
      const act = co ? `data-act="company" data-key="${esc(co.key)}"` : url ? `data-act="ext" data-url="${esc(url)}"` : '';
      return `<button class="li" ${act}><span class="two"><span class="s">${esc(co ? co.name : p.company_name || '-')}</span><span class="m">${esc(p.title || '')}</span></span><span class="dd">${ddayText(d)}</span></button>`;
    }).join('')}</div>` : `<p class="empty">${soonDays()}일 안에 마감되는 공고가 없어요.</p>`}</section>`;
    // 소식
    h += `<section class="sec"><h2 class="secHd">관심회사 소식</h2><p class="empty">뉴스 수집은 준비 중이에요.</p></section>`;
    return h;
  }

  // 공고
  function filteredPostings() {
    const L = S.latest, f = S.pf;
    const watchKeys = new Set(companies().map(c => c.key));
    let rows = f.status === 'open' ? L.postings.open : L.postings.closed;
    if (f.watch) rows = rows.filter(p => p.company_key && watchKeys.has(p.company_key));
    if (f.kw) rows = rows.filter(p => p.keyword_match > 0);
    const q = f.q.trim().toLowerCase();
    if (q) rows = rows.filter(p => [p.title, p.company_name, (p.matched || []).join(' '), (p.skills || []).join(' '), p.location]
      .join(' ').toLowerCase().includes(q));
    rows = rows.slice();
    if (f.status === 'closed') rows.sort((a, b) => (b.closed_on || '').localeCompare(a.closed_on || ''));
    else if (f.sort === 'deadline') rows.sort((a, b) => (dday(a) ?? 1e9) - (dday(b) ?? 1e9));
    else if (f.sort === 'match') rows.sort((a, b) => b.keyword_match - a.keyword_match || b.first_seen.localeCompare(a.first_seen));
    else rows.sort((a, b) => b.first_seen.localeCompare(a.first_seen));
    return rows;
  }
  const SORT_LABEL = { recent: '최근 등록순', deadline: '마감 임박순', match: '키워드 일치순' };
  function postingListHtml() {
    const f = S.pf, rows = filteredPostings();
    const shown = rows.slice(0, f.limit);
    let h = `<div class="sortBar"><span>${f.status === 'closed' ? '마감일 최근순' : SORT_LABEL[f.sort]} · ${fmtInt(rows.length)}건</span>${f.status === 'open' ? '<button data-act="sort">정렬 바꾸기</button>' : ''}</div>`;
    if (f.status === 'open') {
      h += `<section class="sec">${shown.length ? shown.map(p => postingCard(p)).join('') : '<p class="empty">조건에 맞는 진행 중 공고가 없어요.</p>'}
        ${rows.length > shown.length ? '<button class="moreBtn" data-act="more">더 보기</button>' : ''}</section>`;
      const closed = S.latest.postings.closed.slice(0, 5);
      h += `<section class="sec"><div class="secHd"><h2>마감된 공고</h2><span class="note">사람인에서 내려가도 여기 남아요</span></div>
        ${closed.length ? `<div class="list">${closed.map(closedItem).join('')}</div><button class="moreBtn" data-act="chip" data-chip="closed">마감된 공고 모두 보기</button>` : '<p class="empty">아직 마감으로 기록된 공고가 없어요.</p>'}</section>`;
    } else {
      h += `<section class="sec"><p class="note">사람인에서 내려가도 여기 남아요. 게시 기간은 처음 본 날부터 마지막으로 본 날까지예요.</p>
        ${shown.length ? `<div class="list">${shown.map(closedItem).join('')}</div>` : '<p class="empty">조건에 맞는 마감 공고가 없어요.</p>'}
        ${rows.length > shown.length ? '<button class="moreBtn" data-act="more">더 보기</button>' : ''}</section>`;
    }
    return h;
  }
  function viewPostings() {
    const L = S.latest, f = S.pf;
    let h = `<header class="hd col"><h1>공고</h1>
      <label class="search">${ICON.search}<span class="sr">공고 검색</span><input id="q" type="search" placeholder="회사, 직무, 키워드 검색" value="${esc(f.q)}" autocomplete="off" enterkeyhint="search"></label>`;
    if (L) {
      h += `<div class="chips" role="group" aria-label="공고 필터">
        <button class="chip${f.status === 'open' ? ' on' : ''}" data-act="chip" data-chip="open" aria-pressed="${f.status === 'open'}">진행 중 ${fmtInt(L.postings.open.length)}</button>
        <button class="chip${f.status === 'closed' ? ' on' : ''}" data-act="chip" data-chip="closed" aria-pressed="${f.status === 'closed'}">마감됨 ${fmtInt(L.postings.closed.length)}</button>
        <button class="chip${f.watch ? ' on' : ''}" data-act="chip" data-chip="watch" aria-pressed="${f.watch}">관심회사만</button>
        <button class="chip${f.kw ? ' on' : ''}" data-act="chip" data-chip="kw" aria-pressed="${f.kw}">키워드 매칭</button>
      </div>`;
    }
    h += `</header>${commonBanners()}`;
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    return h + `<div id="plist">${postingListHtml()}</div>`;
  }

  // 관심회사
  function companyRow(c, base) {
    const sal = c.indices ? c.indices.salary : null;
    const size = ratio(c.metrics && c.metrics.employees, base && base.employees);
    const facts = [
      `<span>연봉 <b class="${sal == null ? '' : sal > 100 ? 'c-green' : sal < 100 ? 'c-red' : ''}">${sal ?? '-'}</b></span>`,
      `<span>규모 <b>${size ?? '-'}</b></span>`,
      `<span>진행 공고 <b>${c.open_postings}</b></span>`,
    ];
    if (c.new_postings) facts.push(`<span><b class="c-green">새 공고 ${c.new_postings}</b></span>`);
    if (c.listed === false) facts.push('<span>비상장 · 지표 일부</span>');
    if (c.score != null && c.score_axes < 3) facts.push(`<span>지표 ${c.score_axes}개 기준</span>`);
    const t2 = c.tier !== 1;
    return `<button class="crow" data-act="company" data-key="${esc(c.key)}">
      <div class="top"><span class="nm">${esc(c.name)}</span><span class="sc${t2 ? ' t2' : ''}">${c.score ?? '-'}</span></div>
      <div class="bar${t2 ? ' t2' : ''}"><i data-w="${c.score == null ? 0 : Math.min(c.score, 200) / 2}"></i></div>
      <div class="facts">${facts.join('')}</div></button>`;
  }
  function viewCompanies() {
    const L = S.latest;
    let h = `<header class="hd center"><h1>관심회사</h1><div class="row">
      <button class="pillBtn" data-act="go" data-view="compare">비교</button>
      <button class="iconBtn dark" data-act="addCompany" aria-label="회사 추가">${ICON.plus}</button></div></header>`;
    h += commonBanners();
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    const cur = L.current || {}, base = cur.metrics || {};
    const hasBase = base.avg_salary_won != null || base.employees != null;
    h += `<section class="card dashed base"><span class="lbl">비교 기준 · 현재 회사</span>
      <div class="top"><span class="nm">${esc(cur.name || '현재 회사')}</span><span class="note">평균연봉 100 · 직원 100 기준</span></div>
      <span class="note">${hasBase ? `아래 수치는 현재 회사를 100으로 놓고 비교한 값이에요. 출처: ${esc(base.source || '-')}` : 'DART 지표가 들어오면 비교 수치가 채워져요.'}</span></section>`;
    const groups = [[1, '1지망'], [2, '2지망']];
    for (const [tier, label] of groups) {
      const list = companies().filter(c => c.tier === tier);
      if (!list.length) continue;
      h += `<div class="groupHd"><h2>${label} · ${list.length}곳</h2>${tier === 1 ? '<span class="note">종합점수순 · 현재 회사 = 100</span>' : ''}</div>
        <section class="card flush">${list.map(c => companyRow(c, base)).join('')}</section>`;
    }
    const watch = companies().filter(c => c.tier !== 1 && c.tier !== 2);
    if (watch.length) {
      h += `<div class="groupHd"><h2>지켜보는 곳 · ${watch.length}곳</h2></div>
        <section class="card"><div class="wchips">${watch.map(c => `<button class="wchip" data-act="company" data-key="${esc(c.key)}">${esc(c.name)}</button>`).join('')}</div></section>`;
    }
    if (!companies().length) h += `<div class="sec"><p class="empty">관심회사가 없어요. 데이터 저장소의 config/watchlist.json에 추가하면 다음 수집부터 보여요.</p></div>`;
    return h;
  }

  // 회사 카드
  function viewCompany(key) {
    const c = companyByKey(key);
    const st = S.details.get(key) || {};
    const d = st.summary || c;
    if (!d) return backHeader('회사') + '<div class="sec"><p class="empty">회사를 찾을 수 없어요.</p></div>';
    const L = S.latest, base = (L.current && L.current.metrics) || {}, m = d.metrics || {};
    const sub = [d.industry, d.listed === true ? '상장' : d.listed === false ? '비상장' : null, d.region].filter(Boolean).join(' · ');
    let h = backHeader('');
    h += `<section class="coHead"><div class="l">${d.tier ? `<span class="badge${d.tier === 1 ? '' : ' gray'}">${esc(tierLabel(d.tier))}</span>` : ''}
      <h1>${esc(d.name)}</h1>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</div>
      <div class="r"><span>종합점수</span><b>${d.score ?? '-'}</b></div></section>`;
    // 현재 회사와 비교
    const salPct = m.avg_salary_won != null && base.avg_salary_won ? (m.avg_salary_won / base.avg_salary_won - 1) * 100 : null;
    const empX = m.employees != null && base.employees ? m.employees / base.employees : null;
    const tenD = m.avg_tenure_years != null && base.avg_tenure_years != null ? m.avg_tenure_years - base.avg_tenure_years : null;
    const good = v => v == null ? '' : v > 0 ? ' c-green' : v < 0 ? ' c-red' : '';
    h += `<section class="sec"><div class="secHd"><h2>현재 회사와 비교</h2><span class="note">${esc(m.source || '지표 없음 (비상장 또는 수집 전)')}</span></div>
      <div class="grid2">
        <div class="mcard"><span class="k">평균 연봉</span><span class="v">${fmtWon(m.avg_salary_won)}</span><span class="d${good(salPct)}">${salPct == null ? '현재 회사와 비교 불가' : `현재 회사 대비 ${fmtPct(salPct, true)}`}</span></div>
        <div class="mcard"><span class="k">직원 수</span><span class="v">${m.employees == null ? '-' : fmtInt(m.employees) + '명'}</span><span class="d${good(empX == null ? null : empX - 1)}">${empX == null ? '현재 회사와 비교 불가' : `현재 회사의 ${empX.toFixed(1)}배`}</span></div>
        <div class="mcard"><span class="k">평균 근속</span><span class="v">${m.avg_tenure_years == null ? '-' : m.avg_tenure_years + '년'}</span><span class="d${good(tenD)}">${tenD == null ? '현재 회사와 비교 불가' : tenD === 0 ? '현재 회사와 같음' : `현재 회사보다 ${Math.abs(Math.round(tenD * 10) / 10)}년 ${tenD > 0 ? '김' : '짧음'}`}</span></div>
        <div class="mcard"><span class="k">매출 성장</span><span class="v">${fmtPct(m.revenue_growth_pct, true)}</span><span class="d">전년 대비${base.revenue_growth_pct != null ? ` · 현재 회사 ${fmtPct(base.revenue_growth_pct, true)}` : ''}</span></div>
      </div></section>`;
    if (!st.summary) {
      h += `<div class="sec"><p class="empty" role="status">${st.error ? esc(st.error) : '공고 이력과 노트를 불러오는 중이에요…'}</p>${st.error ? `<button class="moreBtn" data-act="retryCompany" data-key="${esc(key)}">다시 시도</button>` : ''}</div>`;
      return h;
    }
    // 공고 이력
    const hist = d.history || {};
    const months = hist.months || [];
    const mid = months.length > 12 ? months[12].month : null;
    h += `<section class="card"><h2>공고 이력 · 최근 24개월</h2>
      <div class="months" aria-label="월별 공고 수">${months.map(x => `<i class="${x.count >= 2 ? 'on' : x.count === 1 ? 'on1' : ''}" title="${esc(fmtYm(x.month))} ${x.count}건"></i>`).join('')}</div>
      <div class="axis"><span>${esc(fmtYm(months[0] && months[0].month))}</span><span>${esc(fmtYm(mid))}</span><span>${esc(fmtYm(months.length && months[months.length - 1].month))}</span></div>
      <div class="trio"><div><span>공고 수</span><b>${fmtInt(hist.postings_24m)}건</b></div>
        <div><span>평균 간격</span><b>${hist.avg_interval_days == null ? '-' : (hist.avg_interval_days / 30.4).toFixed(1) + '개월'}</b></div>
        <div><span>평균 게시</span><b>${hist.avg_posted_days == null ? '-' : hist.avg_posted_days + '일'}</b></div></div>
      <p class="hint">${d.season_months && d.season_months.length
        ? `주로 <b>${esc(d.season_months.map(x => x + '월').join('·'))}</b>에 공고를 내요.${d.next_expected ? ` 다음 예상: ${esc(nextLabel(d.next_expected, ''))}` : ''}`
        : '공고 이력이 2회 이상 쌓이면 주기와 다음 예상 시기를 계산해요.'}</p></section>`;
    // 역량
    const skills = d.skills || [];
    const mine = skills.filter(s => s.mine).length;
    h += `<section class="card"><div class="secHd"><h2>자주 요구하는 역량</h2>${skills.length ? `<span class="note c-green"><b>내 경험 ${mine}/${skills.length}</b></span>` : ''}</div>
      ${skills.length ? `<div class="kws">${skills.map(s => `<span class="kw${s.mine ? ' ok' : ''}">${esc(s.name)}${s.mine ? ' ✓' : ''}</span>`).join('')}</div>
      <span class="note">최근 24개월 공고 ${fmtInt(hist.postings_24m)}건의 키워드에서 집계</span>` : '<p class="empty">공고가 쌓이면 자주 요구하는 역량을 보여 드려요.</p>'}</section>`;
    // 이 회사 공고
    const ps = (d.postings || []).slice(0, 5);
    if (ps.length) {
      h += `<section class="sec"><h2 class="secHd">이 회사 공고</h2><div class="list">${ps.map(p => {
        const url = safeUrl(p.url);
        const dd = dday(p);
        const right = p.closed_on ? `<span class="period">마감</span>` : `<span class="dd">${ddayText(dd) || '진행 중'}</span>`;
        const inner = `<div class="lineTop"><span class="m">${esc(p.title || '')}</span>${right}</div><span class="period">${fmtDot(p.first_seen)} ~ ${p.closed_on ? fmtShortDot(p.last_seen) + ` · ${p.posted_days}일 게시` : '진행 중'}</span>`;
        return url ? `<a class="li col" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : `<div class="li col">${inner}</div>`;
      }).join('')}</div></section>`;
    }
    // 소식
    h += `<section class="sec"><h2 class="secHd">최근 소식</h2><p class="empty">뉴스 수집은 준비 중이에요.</p></section>`;
    // 노트
    const n = st.notes;
    const editUrl = S.mode === 'live' ? githubUrl(`edit/${encodeURIComponent(S.conn.branch)}/data/notes/${key}.json`) : null;
    const list = arr => Array.isArray(arr) && arr.filter(Boolean).length ? `<ul>${arr.filter(Boolean).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="c-sub">-</p>';
    h += `<section class="card"><div class="secHd"><h2>면접 준비 노트</h2>${editUrl ? `<a class="textLink" href="${esc(editUrl)}" target="_blank" rel="noopener noreferrer">GitHub에서 편집</a>` : '<span class="note">GitHub에서 편집</span>'}</div>
      ${n ? `<div class="noteBlk"><span class="k">사업 요약</span><p>${esc(n.business_summary || '-')}</p></div>
        <div class="noteBlk"><span class="k">내 경험과 연결할 점</span>${list(n.my_connections)}</div>
        <div class="noteBlk"><span class="k">예상 질문</span>${list(n.expected_questions)}</div>
        ${n.memo ? `<div class="noteBlk"><span class="k">메모</span><p>${esc(n.memo)}</p></div>` : ''}`
        : `<p class="empty">아직 노트가 없어요. 데이터 저장소에 data/notes/${esc(key)}.json 파일을 만들면 여기에 보여요.</p>`}</section>`;
    // 바로가기
    const sUrl = safeUrl(d.saramin_company_url, ['saramin.co.kr']);
    const corp = /^\d{8}$/.test(d.dart_corp_code || '') ? d.dart_corp_code : null;
    const dUrl = corp ? `https://dart.fss.or.kr/dsab007/main.do?option=corp&textCrpCik=${corp}` : null;
    h += `<section class="links2">
      ${sUrl ? `<a class="btnDark" href="${esc(sUrl)}" target="_blank" rel="noopener noreferrer">사람인 기업정보</a>` : '<span class="btnDark" aria-disabled="true">사람인 주소 없음</span>'}
      ${dUrl ? `<a class="btnLine" href="${esc(dUrl)}" target="_blank" rel="noopener noreferrer">DART 공시</a>` : '<span class="btnLine" aria-disabled="true">DART 대상 아님</span>'}
    </section>`;
    return h;
  }
  function githubUrl(rest) {
    if (!S.conn) return null;
    return `https://github.com/${encodeURIComponent(S.conn.owner)}/${encodeURIComponent(S.conn.repo)}/${rest}`;
  }

  // 비교
  function cmpKeys() {
    if (!S.cmp.keys) {
      S.cmp.keys = companies().filter(c => c.tier === 1 || c.tier === 2).slice()
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1)).slice(0, 2).map(c => c.key);
    }
    S.cmp.keys = S.cmp.keys.filter(k => companyByKey(k));
    return S.cmp.keys;
  }
  function weights() {
    if (!S.weights) S.weights = Object.assign({ salary: 30, stability: 20, growth: 20, fit: 20, commute: 10 }, (S.latest && S.latest.weights) || {});
    return S.weights;
  }
  function scoresHtml() {
    const keys = cmpKeys();
    if (!keys.length) return '<p class="lead">비교할 회사를 골라 주세요.</p>';
    return keys.map(k => { const c = companyByKey(k); return `<div><span>${esc(c.name)}</span><b>${totalScore(c.indices, weights()) ?? '-'}</b></div>`; }).join('');
  }
  function wPct(axis) {
    const w = weights(), sum = AXES.reduce((s, a) => s + Number(w[a] || 0), 0);
    return sum ? Math.round(Number(w[axis] || 0) / sum * 100) : 0;
  }
  function viewCompare() {
    const L = S.latest;
    let h = backHeader('회사 비교');
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    const keys = cmpKeys();
    const cs = keys.map(companyByKey);
    const cur = L.current || {}, base = cur.metrics || {};
    h += `<section class="selChips"><span class="sel base">${esc(cur.name || '현재 회사')} (기준)</span>
      ${cs.map((c, i) => `<button class="sel ${i === 0 ? 'a' : 'b'}" data-act="cmpRemove" data-key="${esc(c.key)}" aria-label="${esc(c.name)} 비교에서 빼기">${esc(c.name)} ×</button>`).join('')}
      ${keys.length < 2 ? `<button class="sel add" data-act="cmpPick" aria-expanded="${S.cmp.picking}">+ 추가</button>` : ''}</section>`;
    if (S.cmp.picking && keys.length < 2) {
      const cand = companies().filter(c => !keys.includes(c.key));
      h += `<div class="picker">${cand.length ? cand.map(c => `<button class="wchip" data-act="cmpAdd" data-key="${esc(c.key)}">${esc(c.name)}</button>`).join('') : '<span class="note">더 고를 회사가 없어요.</span>'}</div>`;
    }
    const cell = (v, cls = 'hi') => `<span class="${cls}">${v}</span>`;
    const cmpCls = v => v == null ? 'hi' : v > 100 ? 'up' : v < 100 ? 'down' : 'hi';
    const pad = arr => { while (arr.length < 2) arr.push('<span></span>'); return arr.join(''); };
    const row = (label, curV, fn, last) => `<div class="tr"${last ? '' : ''}><span>${label}</span><span>${curV}</span>${pad(cs.map(fn))}</div>`;
    h += `<section class="card flush"><div class="tbl">
      <div class="tr th"><span></span><span>현재</span>${pad(cs.map((c, i) => `<span class="${i === 0 ? 'c-blue' : ''}">${esc(c.name)}</span>`))}</div>
      ${row('평균 연봉', base.avg_salary_won != null ? 100 : '-', c => { const v = ratio(c.metrics.avg_salary_won, base.avg_salary_won); return cell(v ?? '-', cmpCls(v)); })}
      ${row('직원 수', base.employees != null ? 100 : '-', c => { const v = ratio(c.metrics.employees, base.employees); return cell(v ?? '-'); })}
      ${row('평균 근속', base.avg_tenure_years != null ? 100 : '-', c => { const v = ratio(c.metrics.avg_tenure_years, base.avg_tenure_years); return cell(v ?? '-', cmpCls(v)); })}
      ${row('매출 성장', fmtPct(base.revenue_growth_pct, true), c => cell(fmtPct(c.metrics.revenue_growth_pct, true)))}
      ${row('영업이익률', fmtPct(base.operating_margin_pct), c => cell(fmtPct(c.metrics.operating_margin_pct)))}
      ${row('연간 공고', '-', c => cell(c.metrics.postings_12m == null ? '-' : c.metrics.postings_12m + '건'))}
      ${row(`통근 (${esc(L.home_region || '집')})`, fmtMin(base.commute_minutes), c => cell(fmtMin(c.metrics.commute_minutes)))}
      ${row('역량 일치', '-', c => { const s = c.metrics.skill_match; return cell(s ? `${s.mine}/${s.total}` : '-', s ? 'up' : 'hi'); })}
    </div></section>
    <p class="note sec">연봉·직원 수·근속은 현재 회사를 100으로 놓은 값이에요. 출처: ${esc(base.source || 'DART 지표 없음')}</p>`;
    h += `<section class="card"><div class="secHd"><h2>내 기준 가중치</h2><span class="note">바꾸면 점수가 다시 계산돼요</span></div>
      ${AXES.map(a => `<label class="wt"><span class="lab"><span>${AXIS_LABEL[a]}</span><b data-wpct="${a}">${wPct(a)}%</b></span>
        <input type="range" min="0" max="50" step="1" value="${Number(weights()[a] || 0)}" data-act="weight" data-axis="${a}" aria-label="${AXIS_LABEL[a]} 가중치"></label>`).join('')}
      <span class="note">이 화면에서만 바뀌어요. 기본값은 데이터 저장소의 config/scoring.json이에요.</span></section>
      <section class="card dark"><div class="scores" id="cmpScores">${scoresHtml()}</div></section>`;
    return h;
  }

  // 시장 분석
  function viewTrends() {
    const L = S.latest;
    let h = `<header class="hd center"><h1>시장 분석</h1><div class="seg" role="group" aria-label="기간">
      <button class="${S.mwin === '3m' ? 'on' : ''}" data-act="mwin" data-win="3m" aria-pressed="${S.mwin === '3m'}">3개월</button>
      <button class="${S.mwin === '12m' ? 'on' : ''}" data-act="mwin" data-win="12m" aria-pressed="${S.mwin === '12m'}">1년</button></div></header>`;
    h += commonBanners();
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    const m = (L.market || {})[S.mwin];
    if (!m || !m.total) return h + `<div class="sec"><p class="empty">내 키워드와 맞는 공고가 쌓이면 분석을 보여 드려요.</p></div>`;
    const chg = m.prev_month ? (m.this_month - m.prev_month) / m.prev_month * 100 : null;
    const mx = Math.max(1, ...m.monthly.map(x => x.count));
    const peaks = m.monthly.slice().filter(x => x.count > 0).sort((a, b) => b.count - a.count).slice(0, S.mwin === '3m' ? 1 : 2).map(x => x.month);
    const dayOfMonth = Number(today().slice(8, 10));
    h += `<section class="card"><div class="noteBlk"><span class="note">내 키워드 관련 공고 · 이번 달 (${dayOfMonth}일까지)</span>
      <div class="big"><b>${fmtInt(m.this_month)}건</b>${chg != null ? `<span class="${chg >= 0 ? 'c-green' : 'c-red'}">전월 대비 ${fmtPct(chg, true)}</span>` : `<span class="c-sub">전월 ${fmtInt(m.prev_month)}건</span>`}</div></div>
      <div class="cols" data-cols="${m.monthly.length}">${m.monthly.map(x => `<div class="col" title="${esc(fmtYm(x.month))} ${x.count}건"><i class="${peaks.includes(x.month) ? 'peak' : ''}" data-h="${Math.round(x.count / mx * 100)}"></i>${Number(x.month.slice(5, 7))}</div>`).join('')}</div>
      <p class="hint">${peaks.length ? `${esc(peaks.slice().sort().map(p => Number(p.slice(5, 7)) + '월').join('·'))}에 공고가 가장 많았어요. 기간 합계 ${fmtInt(m.total)}건.` : ''}</p></section>`;
    if (m.job_share && m.job_share.length) {
      h += `<section class="card"><h2>직무별 비중</h2>${m.job_share.map(j => `<div class="hb"><span>${esc(j.name)}</span><div class="track"><i data-w="${j.pct}"></i></div><b>${j.pct}%</b></div>`).join('')}</section>`;
    }
    if (m.top_skills && m.top_skills.length) {
      const top = m.top_skills.slice(0, 8);
      h += `<section class="card"><div class="secHd"><h2>많이 요구하는 역량</h2><span class="note">공고 언급 비율</span></div>
        ${top.map(s => { const pct = Math.round(s.count / m.total * 100); return `<div class="hb"><span class="${s.mine ? 'mine' : ''}">${esc(s.name)}${s.mine ? ' ✓' : ''}</span><div class="track"><i class="${s.mine ? 'g' : 'o'}" data-w="${pct}"></i></div><b>${pct}%</b></div>`; }).join('')}
        <div class="legend"><span><i class="g"></i>내 경험 있음</span><span><i class="o"></i>아직 없음</span></div></section>`;
    }
    const cl = L.checklist || [];
    h += `<section class="card dark"><span class="kicker">3년 준비 체크리스트</span>
      <p class="lead">${cl.length ? '1년간 자주 나왔지만 아직 내 역량 목록에 없는 것들이에요. 지금 회사에서 경험할 기회를 찾아보세요.' : '많이 요구되는 역량을 이미 다 갖고 있어요.'}</p>
      ${cl.length ? `<div class="checklist">${cl.map(x => `<span><span>${esc(x)}</span><em>아직 없음</em></span>`).join('')}</div>` : ''}
      <span class="note">경험이 생기면 데이터 저장소의 config/keywords.json 내 역량 목록에 추가하세요.</span></section>`;
    if (m.experience && m.experience.length) {
      const tot = m.experience.reduce((s, x) => s + x.count, 0);
      h += `<section class="card"><h2>요구 경력 분포</h2>
        <div class="expBar">${m.experience.map(x => { const p = Math.round(x.count / tot * 100); return `<i data-w="${p}" title="${esc(x.bucket)} ${p}%">${p >= 12 ? esc(x.bucket) : ''}</i>`; }).join('')}</div>
        <div class="expList">${m.experience.map(x => `<span>${esc(x.bucket)} ${Math.round(x.count / tot * 100)}%</span>`).join('')}</div></section>`;
    }
    return h;
  }

  // 설정
  function formState() {
    if (!S.form) {
      const c = S.conn || {};
      S.form = { owner: c.owner || '', repo: c.repo || '', branch: c.branch || 'main', token: c.token || '', verified: false, testing: false, msg: null, editing: !S.conn, advanced: false };
    }
    return S.form;
  }
  function viewSettings() {
    const f = formState();
    const top = S.stack.length > 1 ? backHeader('설정') : `<header class="hd"><div class="stack"><span class="meta">읽기 전용 대시보드</span><h1>오늘의 레이더</h1></div></header>`;
    let h = top;
    const badge = S.mode === 'live' ? '<span class="okBadge on">연결됨</span>' : S.mode === 'sample' ? '<span class="okBadge sample">샘플 보는 중</span>' : '<span class="okBadge off">연결 안 됨</span>';
    h += `<section class="card"><div class="secHd"><h2>데이터 연결</h2>${badge}</div>`;
    if (S.conn && !f.editing) {
      h += `<div class="summaryCard"><div><div class="t">${esc(S.conn.owner)}/${esc(S.conn.repo)}</div><div class="s">${S.conn.branch !== 'main' ? `${esc(S.conn.branch)} 브랜치 · ` : ''}읽기 전용 토큰 저장됨</div></div>
        <button class="pillBtn" data-act="editConn">수정</button></div>`;
    } else {
      h += `<label class="f">GitHub 계정<input id="f-owner" data-field="owner" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.owner)}" placeholder="계정명"></label>
        <label class="f">데이터 저장소<input id="f-repo" data-field="repo" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.repo)}" placeholder="비공개 저장소 이름"></label>
        <label class="f">읽기 전용 토큰<input id="f-token" data-field="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.token)}" placeholder="github_pat_…"></label>
        <button class="textLink" data-act="advanced" aria-expanded="${f.advanced}">고급 설정${f.branch !== 'main' ? ` (브랜치: ${esc(f.branch)})` : ''}</button>
        ${f.advanced ? `<label class="f">브랜치 (보통 main)<input id="f-branch" data-field="branch" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.branch)}" placeholder="main"></label>` : ''}
        <span class="note">저장소 하나만 고르고 Contents 읽기 권한만 준 fine-grained 토큰을 쓰세요(만료일 지정). 이 기기에만 저장되고 앱 코드에는 들어가지 않아요.</span>
        <p id="testMsg" class="msg ${f.msg ? (f.msg.ok ? 'ok' : 'err') : ''}"${f.msg ? '' : ' hidden'}>${f.msg ? esc(f.msg.text) : ''}</p>
        <div class="btnRow"><button class="btnDark" data-act="testConn" ${f.testing ? 'disabled' : ''}>${f.testing ? '확인 중…' : '연결 테스트'}</button>
          <button id="saveBtn" class="btnLine" data-act="saveConn" ${f.verified ? '' : 'disabled'}>저장</button></div>
        ${S.conn ? '<button class="textLink" data-act="cancelEdit">취소</button>' : ''}`;
    }
    const exp = tokenExpiry();
    if (S.mode === 'live' && exp) {
      h += `<div class="expBox${exp.days <= TOKEN_WARN_DAYS ? ' warn' : ''}"><span>${exp.days < 0 ? `토큰이 ${fmtDate(exp.key)}에 만료됨` : `토큰 만료까지 ${exp.days}일 (${fmtDate(exp.key)})`}</span>
        <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener noreferrer">새로 발급</a></div>`;
    } else if (S.mode === 'live') {
      h += `<div class="expBox"><span>토큰 만료일을 알 수 없어요(만료일 없는 토큰일 수 있어요).</span></div>`;
    }
    h += `</section>`;
    if (S.mode !== 'live') {
      h += `<section class="card"><h2>먼저 둘러보기</h2><p class="hint">가짜 회사와 가짜 수치로 된 샘플 데이터로 화면을 볼 수 있어요.</p>
        ${S.mode === 'sample' ? '<button class="btnLine" data-act="exitSample">샘플 보기 끝내기</button>' : '<button class="btnLine" data-act="sample">샘플 데이터로 둘러보기</button>'}</section>`;
    }
    // 수집 상태
    const L = S.latest;
    if (L && L.status) {
      const sa = L.status.saramin || {}, da = L.status.dart || {};
      const t = sa.last_run ? fmtTime(sa.last_run) : null;
      const okWord = { ok: '성공', partial: '일부만', error: '실패', skipped_no_key: '키 없음 · 건너뜀', never_run: '아직 안 함' };
      const last = t ? `${t.key === kstDateKey() ? '오늘' : t.date} ${t.time} ${okWord[sa.result] || ''}` : (okWord[sa.result] || '-');
      const calls = sa.date_kst && sa.date_kst === today() && sa.calls_today != null ? `오늘 ${sa.calls_today} / ${sa.daily_limit || 500}회` : sa.calls_today != null ? `마지막 ${sa.calls_today}회 (${fmtShortDot(sa.date_kst)})` : '-';
      const dart = da.last_updated ? `회사별 주 1회 · ${fmtDot(da.last_updated)} 갱신` : (okWord[da.result] || '-');
      h += `<section class="sec"><h2 class="secHd">수집 상태</h2><div class="list">
        <div class="srow"><span>마지막 수집</span><span class="${sa.result === 'ok' ? 'good' : sa.result === 'error' ? 'bad' : ''}">${esc(last)}</span></div>
        <div class="srow"><span>사람인 공고</span><span>${esc(calls)}</span></div>
        <div class="srow"><span>DART 회사 지표</span><span>${esc(dart)}</span></div>
        <div class="srow"><span>뉴스</span><span>준비 중</span></div>
        <div class="srow"><span>화면 데이터</span><span>${L.generated_at ? esc(fmtTime(L.generated_at) ? fmtTime(L.generated_at).date + ' 생성' : '-') : '-'}</span></div>
      </div><button class="moreBtn" data-act="reload">지금 다시 불러오기</button></section>`;
    }
    h += `<section class="card"><h2>관심회사·키워드 편집</h2>
      <p class="hint">관심회사, 키워드, 면접 노트는 이 화면에서 바꾸지 않아요. GitHub 데이터 저장소의 config/ 파일과 data/notes/ 파일을 직접 고치면 다음 수집 때부터 반영돼요.</p>
      ${S.mode === 'live' ? `<a class="textLink" href="${esc(githubUrl(`tree/${encodeURIComponent(S.conn.branch)}/config`))}" target="_blank" rel="noopener noreferrer">GitHub에서 열기 →</a>` : ''}</section>`;
    if (S.conn || S.mode === 'sample') {
      h += `<section class="sec"><button class="btnDanger" data-act="disconnect">연결 해제 + 이 기기 데이터 지우기</button>
        <span class="note center">토큰과 화면에 불러온 데이터를 함께 지워요</span></section>`;
    }
    h += `<p class="note center sec">외부 스크립트·폰트를 쓰지 않고, GitHub에서 읽기만 해요.</p>`;
    return h;
  }

  /* ───────────── 렌더 ───────────── */
  const app = document.getElementById('app');
  function top() { return S.stack[S.stack.length - 1]; }
  function render() {
    const v = top();
    let body, tab = null;
    if (S.mode === 'none' && v.name !== 'settings') { S.stack = [{ name: 'settings' }]; return render(); }
    switch (v.name) {
      case 'home': body = viewHome(); tab = 'home'; break;
      case 'postings': body = viewPostings(); tab = 'postings'; break;
      case 'companies': body = viewCompanies(); tab = 'companies'; break;
      case 'trends': body = viewTrends(); tab = 'trends'; break;
      case 'company': body = viewCompany(v.key); break;
      case 'compare': body = viewCompare(); break;
      case 'settings': body = viewSettings(); break;
      default: body = viewHome(); tab = 'home';
    }
    app.innerHTML = `<main class="screen${tab ? '' : ' noTab'}">${body}</main>${tab ? tabbar(tab) : ''}`;
    applySizes(app);
  }
  // CSP(style-src 'self') 때문에 HTML 안 style 속성 대신 여기서 크기를 넣음
  function applySizes(root) {
    root.querySelectorAll('[data-w]').forEach(el => { el.style.width = Math.max(0, Math.min(100, Number(el.dataset.w) || 0)) + '%'; });
    root.querySelectorAll('[data-h]').forEach(el => { el.style.height = Math.max(0, Math.min(100, Number(el.dataset.h) || 0)) + '%'; });
    root.querySelectorAll('[data-cols]').forEach(el => { el.style.gridTemplateColumns = `repeat(${Number(el.dataset.cols) || 1}, minmax(0, 1fr))`; });
  }
  let toastTimer = null;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  /* ───────────── 6. 이동·이벤트 ───────────── */
  function push(view) {
    top().scroll = window.scrollY;
    S.stack.push(view);
    history.pushState({ depth: S.stack.length - 1 }, '', location.pathname);
    render(); window.scrollTo(0, 0);
  }
  function setTab(name) {
    S.stack = [{ name }];
    render(); window.scrollTo(0, 0);
  }
  window.addEventListener('popstate', () => {
    if (S.stack.length > 1) {
      S.stack.pop(); render();
      const y = top().scroll || 0; window.scrollTo(0, y);
    }
  });

  async function openCompany(key) {
    if (!KEY_RE.test(key) || !companyByKey(key)) return;
    push({ name: 'company', key });
    await loadCompany(key);
  }
  async function loadCompany(key) {
    const cur = S.details.get(key);
    if (cur && cur.summary) return;
    S.details.set(key, { loading: true });
    try {
      const [summary, notes] = await Promise.all([Data.summary(key), Data.notes(key).catch(() => null)]);
      S.details.set(key, { summary: summary || null, notes: notes && typeof notes === 'object' ? notes : null, error: summary ? null : '회사 상세 요약 파일이 아직 없어요(다음 수집 후 생겨요).' });
    } catch (e) {
      S.details.set(key, { error: e.message });
    }
    const v = top();
    if (v.name === 'company' && v.key === key) render();
  }

  async function load() {
    if (S.mode === 'none') return;
    S.loading = true; S.error = null; render();
    try {
      const L = await Data.latest();
      if (!L) throw new Error('data/latest.json이 아직 없어요. 데이터 저장소에서 첫 수집(Actions)이 끝나면 보여요.');
      if (!L.postings || !Array.isArray(L.postings.open)) throw new Error('요약 파일 형식이 예상과 달라요. 데이터 저장소의 분석 스크립트 버전을 확인해 주세요.');
      S.latest = L; S.loadedAt = Date.now(); S.details.clear();
    } catch (e) {
      S.error = e.message;
    } finally {
      S.loading = false; render();
    }
  }

  app.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    const act = el.dataset.act;
    const f = S.form;
    switch (act) {
      case 'tab': setTab(el.dataset.tab); break;
      case 'back': history.back(); break;
      case 'go': push({ name: el.dataset.view }); break;
      case 'company': openCompany(el.dataset.key); break;
      case 'retryCompany': S.details.delete(el.dataset.key); render(); loadCompany(el.dataset.key); break;
      case 'ext': { const u = safeUrl(el.dataset.url); if (u) window.open(u, '_blank', 'noopener,noreferrer'); break; }
      case 'toPostings': S.pf.status = 'open'; S.pf.sort = el.dataset.sort || 'recent'; S.pf.limit = 30; setTab('postings'); break;
      case 'chip': {
        const c = el.dataset.chip;
        if (c === 'open' || c === 'closed') S.pf.status = c; else S.pf[c] = !S.pf[c];
        S.pf.limit = 30; render(); if (c === 'closed' && top().name !== 'postings') setTab('postings');
        break;
      }
      case 'sort': { const order = ['recent', 'deadline', 'match']; S.pf.sort = order[(order.indexOf(S.pf.sort) + 1) % order.length]; refreshPostings(); break; }
      case 'more': S.pf.limit += 30; refreshPostings(); break;
      case 'mwin': S.mwin = el.dataset.win; render(); break;
      case 'addCompany':
        if (S.mode === 'live') window.open(githubUrl(`edit/${encodeURIComponent(S.conn.branch)}/config/watchlist.json`), '_blank', 'noopener,noreferrer');
        else toast('샘플에서는 편집할 수 없어요. 연결 후 GitHub에서 편집해요.');
        break;
      case 'cmpRemove': S.cmp.keys = cmpKeys().filter(k => k !== el.dataset.key); render(); break;
      case 'cmpPick': S.cmp.picking = !S.cmp.picking; render(); break;
      case 'cmpAdd': if (cmpKeys().length < 2) S.cmp.keys.push(el.dataset.key); S.cmp.picking = false; render(); break;
      case 'reload': load(); break;
      case 'advanced': f.advanced = !f.advanced; render(); break;
      case 'editConn': S.form = null; formState().editing = true; S.form.verified = true; render(); break;
      case 'cancelEdit': S.form = null; render(); break;
      case 'testConn': testConn(); break;
      case 'saveConn': saveForm(); break;
      case 'sample': S.mode = 'sample'; S.latest = null; S.stack = [{ name: 'home' }]; load(); break;
      case 'exitSample': S.mode = S.conn ? 'live' : 'none'; S.latest = null; S.details.clear(); S.stack = [{ name: S.conn ? 'home' : 'settings' }]; S.conn ? load() : render(); break;
      case 'disconnect':
        if (!window.confirm('이 기기에서 연결 정보(토큰 포함)와 불러온 데이터를 모두 지울까요?\n데이터 저장소의 파일은 그대로 남아요.')) return;
        clearDevice();
        ghTokenExpirationRaw = null;
        Object.assign(S, { conn: null, mode: 'none', latest: null, error: null, form: null, weights: null, stack: [{ name: 'settings' }] });
        S.details.clear(); S.cmp = { keys: null, picking: false };
        render(); toast('이 기기의 연결 정보와 데이터를 지웠어요.');
        break;
    }
  });
  function refreshPostings() {
    const box = document.getElementById('plist');
    if (box) { box.innerHTML = postingListHtml(); applySizes(box); } else render();
  }
  app.addEventListener('input', e => {
    const el = e.target;
    if (el.id === 'q') { S.pf.q = el.value; S.pf.limit = 30; refreshPostings(); return; }
    if (el.dataset.act === 'weight') {
      weights()[el.dataset.axis] = Number(el.value);
      document.querySelectorAll('[data-wpct]').forEach(b => { b.textContent = wPct(b.dataset.wpct) + '%'; });
      const sc = document.getElementById('cmpScores'); if (sc) sc.innerHTML = scoresHtml();
      return;
    }
    if (el.dataset.field && S.form) {
      S.form[el.dataset.field] = el.value;
      S.form.verified = false; S.form.msg = null;
      const sb = document.getElementById('saveBtn'); if (sb) sb.disabled = true;
      const m = document.getElementById('testMsg'); if (m) { m.hidden = true; m.textContent = ''; }
    }
  });
  function formCfg() {
    const f = S.form;
    return { owner: f.owner.trim(), repo: f.repo.trim(), branch: (f.branch || '').trim() || 'main', token: f.token.trim() };
  }
  async function testConn() {
    const f = formState(), cfg = formCfg();
    if (!cfg.owner || !cfg.repo || !cfg.token) { f.msg = { ok: false, text: '계정, 저장소, 토큰을 모두 입력해 주세요.' }; render(); return; }
    if (!/^[A-Za-z0-9-]{1,39}$/.test(cfg.owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(cfg.repo)) { f.msg = { ok: false, text: '계정명이나 저장소 이름에 쓸 수 없는 글자가 있어요.' }; render(); return; }
    f.testing = true; f.msg = null; f.verified = false; render();
    try {
      const r = await ghTestConnection(cfg);
      f.verified = true;
      f.msg = { ok: true, text: r.hasLatest ? '연결 성공! 저장소를 읽을 수 있어요. [저장]을 누르면 데이터를 불러와요.' : '연결은 됐지만 data/latest.json이 아직 없어요. 저장해 두면 첫 수집 후 보여요.' };
    } catch (e) {
      f.msg = { ok: false, text: e.message };
    } finally {
      f.testing = false; render();
    }
  }
  function saveForm() {
    const f = S.form;
    if (!f || !f.verified) return;
    const cfg = formCfg();
    saveConn(cfg);
    const changed = !S.conn || S.conn.owner !== cfg.owner || S.conn.repo !== cfg.repo || S.conn.branch !== cfg.branch || S.conn.token !== cfg.token;
    S.conn = cfg; S.mode = 'live'; S.form = null;
    if (changed) { S.latest = null; S.details.clear(); S.weights = null; S.cmp = { keys: null, picking: false }; }
    S.stack = [{ name: 'home' }];
    toast('저장했어요.');
    load();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.mode === 'live' && S.loadedAt && Date.now() - S.loadedAt > RELOAD_AFTER_MS) load();
  });

  /* ───────────── 시작 ───────────── */
  S.conn = loadConn();
  if (S.conn) { S.mode = 'live'; ghTokenExpirationRaw = localStorage.getItem(LS_EXP); }
  history.replaceState({ depth: 0 }, '', location.pathname);
  S.stack = [{ name: S.conn ? 'home' : 'settings' }];
  render();
  if (S.conn) load();

})();

/* 오늘의 레이더 — 개인 이직 대시보드
 *
 * 구조
 *  1. 설정·저장소(localStorage)   연결 정보와 토큰 만료일만 저장. [연결 해제] 때 모두 지움
 *  2. GitHub 읽기·쓰기            ghFetch / ghGetJSON / ghPutJSON / saveJSON(충돌 시 다시 읽고 재시도)
 *  3. 데이터 접근                  live: 비공개 데이터 저장소, sample: ./sample/ (가짜 데이터)
 *  4. 공통 도구                    이스케이프, 날짜·숫자 표기, 점수 계산
 *  5. 화면                         홈 / 공고 / 관심회사 / 회사 카드 / 비교 / 시장 분석 / 설정
 *  6. 이벤트·이동                  data-act 위임, history(주소에는 아무것도 넣지 않음)
 *
 * 원칙: 쓰기는 정해 둔 파일(config/*.json, data/notes/*.json)에만. 데이터는 메모리에만 두고 기기에 캐시하지 않음.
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
  const AXIS_SHORT = { salary: '연봉', stability: '안정성', growth: '성장성', fit: '직무 적합', commute: '통근' };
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
        method: opts.method || 'GET',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: opts.accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(opts.method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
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

  // 화면에서 고칠 수 있는 파일만 허용(수집 스크립트·워크플로 등은 앱이 절대 쓰지 않음)
  const WRITABLE = [/^config\/(watchlist|keywords|scoring|external_metrics)\.json$/, /^data\/notes\/[A-Za-z0-9_-]{1,64}\.json$/];
  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  async function ghPutJSON(cfg, path, data, sha, message) {
    if (!WRITABLE.some(r => r.test(path))) throw new Error('이 파일은 화면에서 고칠 수 없어요.');
    const body = { message, content: utf8ToBase64(JSON.stringify(data, null, 1) + '\n'), branch: cfg.branch || 'main' };
    if (sha) body.sha = sha;
    const res = await ghFetch(cfg, path, { method: 'PUT', body });
    if (res.status === 409 || res.status === 422) { const e = new Error('conflict'); e.conflict = true; throw e; }
    if (res.status === 403 || res.status === 404) throw new Error('저장 권한이 없어요. 토큰에 이 저장소의 Contents: Read and write 권한이 있는지 확인해 주세요.');
    if (!res.ok) {
      const b = await res.json().catch(() => ({}));
      throw new Error(b.message ? `저장 실패: ${b.message}` : `저장 실패 (${res.status})`);
    }
    return true;
  }
  // 항상 최신 파일을 다시 읽어 바꾼 뒤 저장. 그사이 다른 곳에서 바뀌었으면(409) 다시 읽어 최대 3번 시도.
  async function saveJSON(path, mutate, message) {
    if (S.mode !== 'live') throw new Error('샘플에서는 저장할 수 없어요. 데이터 저장소를 연결하면 저장돼요.');
    for (let i = 0; i < 3; i++) {
      const { data, sha } = await ghGetJSON(S.conn, path);
      const next = mutate(data == null ? null : JSON.parse(JSON.stringify(data)));
      try {
        await ghPutJSON(S.conn, path, next, sha, message);
        return next;
      } catch (e) {
        if (!e.conflict) throw e;
        if (i === 2) throw new Error('다른 곳에서 동시에 고쳐서 저장하지 못했어요. 다시 시도해 주세요.');
      }
    }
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
    async config(name) {
      if (!/^(watchlist|keywords|scoring|external_metrics)\.json$/.test(name)) return null;
      if (S.mode === 'sample') return getLocalJSON(`sample/config/${name}`);
      return (await ghGetJSON(S.conn, `config/${name}`)).data;
    },
    async npsCandidates() {
      if (S.mode === 'sample') return getLocalJSON('sample/nps_candidates.json');
      return (await ghGetJSON(S.conn, 'data/nps_candidates.json')).data;
    },
    async postingDetails() {
      if (S.mode === 'sample') return getLocalJSON('sample/notes/postings_detail.json');
      return (await ghGetJSON(S.conn, 'data/notes/postings_detail.json')).data;
    },
    async notes(key) {
      if (!KEY_RE.test(key) || key === 'postings_detail') return null;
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
    cf: { tier: 'all', sort: 'score' },   // 관심회사 표: 구분·정렬
    cmp: { keys: null, picking: false },
    weights: null,
    form: null,
    edit: null,              // 편집 화면의 입력 중인 값
    chkPending: {},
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
    const label = c ? `${c.name} · ${tierLabel(c.tier)}` : isCurrent ? `${p.company_name || '-'} · 현재 회사` : (p.company_name || '회사 미상');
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
      <div class="pacts">${url && c ? `<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer">사람인에서 공고 보기 ↗</a>` : ''}${detailBtn(p, 'ext')}</div>
    </article>`;
  }
  function detailBtn(p, cls = 'miniBtn') {
    if (!p || !KEY_RE.test(String(p.id || ''))) return '';
    const has = p.has_detail || (S.detailIds && S.detailIds.has(String(p.id)));
    return `<button class="${cls} det${has ? ' on' : ''}" data-act="detailEdit" data-id="${esc(p.id)}" aria-label="${esc((p.title || '공고') + ' 자격요건 ' + (has ? '보기·고치기' : '붙여넣기'))}">${has ? '자격요건 ✓' : '자격요건 붙여넣기'}</button>`;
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
    const watchOpen = companies().reduce((s, x) => s + (x.open_postings || 0), 0);
    const tier1 = companies().filter(x => x.tier === 1).length;
    h += `<section class="strip stats">
      <button class="stat" data-act="toPostings" data-sort="recent"><span class="k">새 공고</span><span class="v c-blue">${fmtInt(c.new)}</span><span class="s">마지막 수집</span></button>
      <button class="stat" data-act="toPostings" data-sort="deadline"><span class="k">마감 임박</span><span class="v c-orange">${fmtInt(c.closing_soon)}</span><span class="s">${soonDays()}일 안</span></button>
      <button class="stat" data-act="toPostings" data-sort="recent" data-watch="1"><span class="k">관심회사 공고</span><span class="v">${fmtInt(watchOpen)}</span><span class="s">진행 전체 ${fmtInt(c.open)}</span></button>
      <button class="stat" data-act="tab" data-tab="companies"><span class="k">관심회사</span><span class="v">${fmtInt(c.watch_companies)}</span><span class="s">1지망 ${tier1}곳</span></button>
    </section>`;
    // 채용 시즌 신호
    const sigs = L.signals || [];
    h += `<section class="card dark sigCard"><div class="secHd"><span class="kicker">채용 시즌 신호</span><span class="note">공고 이력 기준 예상</span></div>`;
    if (sigs.length) {
      const sig = sigs[0];
      const nx = nextLabel(sig.next_expected, today());
      const months = (sig.season_months || []).map(m => `${m}월`).join('·');
      const text = sig.next_expected.basis === 'recurring_month' && months
        ? `${esc(sig.name)}${josa(sig.name, '은', '는')} 지난 공고 이력상 ${esc(months)}에 공고를 냈어요. 다음 예상 시기는 <b>${esc(nx)}</b>${josa(nx, '이에요', '예요')}.`
        : `${esc(sig.name)}의 공고 간격으로 보면 다음 예상 시기는 <b>${esc(nx)}</b>${josa(nx, '이에요', '예요')}.`;
      h += `<p class="lead">${text}</p>
        <table class="sig"><tbody>${sigs.slice(0, 5).map(s => `<tr data-act="company" data-key="${esc(s.key)}"><td>${esc(s.name)}</td><td class="when">${esc(nextLabel(s.next_expected, today()))}</td>
          <td>${s.next_expected.basis === 'recurring_month' ? `매년 ${esc((s.season_months || []).join('·'))}월` : '평균 간격'}</td></tr>`).join('')}</tbody></table>`;
    } else {
      h += `<p class="lead">관심회사의 공고 이력이 2회 이상 쌓이면 다음 채용 시기를 알려 드려요.</p>`;
    }
    h += `</section>`;
    // 새 공고
    const byId = new Map(L.postings.open.map(p => [p.id, p]));
    const news = L.postings.new_ids.map(id => byId.get(id)).filter(Boolean).slice(0, 3);
    h += `<section class="sec"><div class="secHd"><h2>새로 올라온 공고</h2><button class="more" data-act="toPostings" data-sort="recent">전체 보기</button></div>
      ${news.length ? `<div class="list plist">${news.map(p => postingCard(p, { newBadge: true })).join('')}</div>` : '<p class="empty">마지막 수집에서 새로 올라온 공고가 없어요.</p>'}</section>`;
    // 마감 임박
    const soon = L.postings.closing_soon_ids.map(id => byId.get(id)).filter(Boolean)
      .map(p => ({ p, d: dday(p) })).filter(x => x.d != null && x.d >= 0 && x.d <= soonDays()).sort((a, b) => a.d - b.d).slice(0, 5);
    h += `<section class="sec"><h2 class="secHd">마감 임박</h2>${soon.length ? `<div class="list">${soon.map(({ p, d }) => {
      const co = p.company_key ? companyByKey(p.company_key) : null;
      const url = safeUrl(p.url);
      const act = co ? `data-act="company" data-key="${esc(co.key)}"` : url ? `data-act="ext" data-url="${esc(url)}"` : '';
      return `<button class="li" ${act}><span class="two"><span class="s">${esc(co ? co.name : p.company_name || '-')}</span><span class="m">${esc(p.title || '')}</span></span><span class="dd">${ddayText(d)}</span></button>`;
    }).join('')}</div>` : `<p class="empty">${soonDays()}일 안에 마감되는 공고가 없어요.</p>`}</section>`;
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
      h += `<section class="sec">${shown.length ? `<div class="list plist">${shown.map(p => postingCard(p)).join('')}</div>` : '<p class="empty">조건에 맞는 진행 중 공고가 없어요.</p>'}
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

  // 관심회사(표)
  const CCOLS = [['score', '종합'], ['salary', '연봉'], ['stability', '안정'], ['growth', '성장'], ['fit', '적합'], ['commute', '통근'], ['open', '진행 공고'], ['next', '다음 시기']];
  const TIER_GROUPS = [[1, '1지망'], [2, '2지망'], ['watch', '지켜보는 곳']];
  function fmtMan(v) { return v == null ? '-' : Math.round(v / 10000).toLocaleString('ko-KR'); }
  function ixCell(v, nps, ceil) {
    if (v == null) return '<span class="ix na">-</span>';
    return `<span class="ix${v >= 110 ? ' up' : v <= 90 ? ' dn' : ''}">${v}${nps ? '<sup title="국민연금 기준">N</sup>' : ''}${ceil ? '<sup class="ceilMk" title="국민연금 상한에 걸려 실제보다 낮을 수 있음">↓</sup>' : ''}</span>`;
  }
  // 외부 지표 출처: 자동 수집(국민연금 API) = "국민연금 추정", 화면에서 넣은 값 = "국민연금 입력"
  function extTag(x) { return `<span class="src n">${x && x.origin === 'auto' ? '국민연금 추정' : '국민연금 입력'}</span>`; }
  function ceilNote(x) { return x && x.ceiling_hit ? '<span class="ceil">실제보다 낮을 수 있음</span>' : ''; }
  function coverageHtml(n) {
    return `<span class="cov" aria-label="지표 ${n}/5">${[0, 1, 2, 3, 4].map(i => `<i class="${i < n ? 'on' : ''}"></i>`).join('')}<span>${n}/5</span></span>`;
  }
  function sortValue(c, key) {
    if (key === 'score') return c.score;
    if (key === 'open') return c.open_postings;
    if (key === 'next') return c.next_expected ? -Number(c.next_expected.month.replace('-', '')) : null;
    return c.indices ? c.indices[key] : null;
  }
  function sortedCompanies(list) {
    const k = S.cf.sort;
    return list.slice().sort((a, b) => {
      const va = sortValue(a, k), vb = sortValue(b, k);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return vb - va;
    });
  }
  function companyTableRow(c) {
    const b = c.index_basis || {}, ix = c.indices || {};
    const nx = c.next_expected ? nextLabel(c.next_expected, today()) : '-';
    return `<tr class="crow" data-act="company" data-key="${esc(c.key)}">
      <td><button class="coBtn" data-act="company" data-key="${esc(c.key)}"><span class="nm">${esc(c.name)}</span>${coverageHtml(c.score_axes || 0)}</button></td>
      <td class="sc">${c.score ?? '<span class="ix na">-</span>'}</td>
      <td>${ixCell(ix.salary, b.salary === 'external', b.salary_ceiling)}</td>
      <td>${ixCell(ix.stability, b.size === 'external' || (b.turnover === 'external' && ix.stability != null && !b.size))}</td>
      <td>${ixCell(ix.growth)}</td>
      <td>${ixCell(ix.fit)}</td>
      <td>${ixCell(ix.commute)}</td>
      <td><b>${fmtInt(c.open_postings)}</b>${c.new_postings ? ` <span class="c-green">+${c.new_postings}</span>` : ''}<span class="sub2">12개월 ${fmtInt((c.metrics || {}).postings_12m)}</span></td>
      <td>${esc(nx)}<span class="sub2">${c.season_months && c.season_months.length ? esc(c.season_months.join('·')) + '월' : '&nbsp;'}</span></td></tr>`;
  }
  function viewCompanies() {
    const L = S.latest;
    let h = `<header class="hd"><div class="stack"><span class="meta">${L ? `${companies().length}곳 · ${esc(fmtDot(L.today))} 분석 · 현재 회사 = 100` : '&nbsp;'}</span><h1>관심회사</h1></div><div class="row">
      <button class="pillBtn" data-act="go" data-view="compare">비교</button>
      <button class="iconBtn dark" data-act="addCompany" aria-label="회사 추가">${ICON.plus}</button></div></header>`;
    h += commonBanners();
    if (!L) return h + `<div class="sec">${loadingBlock()}</div>`;
    const cur = L.current || {}, base = cur.metrics || {}, cx = cur.external || {};
    h += `<div class="baseHd"><span class="lbl">비교 기준 · 현재 회사 <b>${esc(cur.name || '현재 회사')}</b></span>
      <span class="btns"><button class="miniBtn" data-act="editExt" data-current="1">외부 지표</button><button class="miniBtn" data-act="editCompany" data-current="1">수정</button></span></div>
      <section class="strip">
        <div><span class="k">연봉 <span class="src d">DART</span></span><span class="v">${fmtMan(base.avg_salary_won)}<small>${base.avg_salary_won == null ? '' : '만'}</small></span><span class="s">국민 ${cx.avg_salary_won == null ? '-' : fmtMan(cx.avg_salary_won) + '만'}</span></div>
        <div><span class="k">직원 <span class="src d">DART</span></span><span class="v">${fmtInt(base.employees)}</span><span class="s">근속 ${base.avg_tenure_years == null ? '-' : base.avg_tenure_years + '년'}</span></div>
        <div><span class="k">퇴사율 <span class="src n">국민</span></span><span class="v">${fmtPct(cx.turnover_pct)}</span><span class="s">${cx.as_of ? esc(fmtYm(cx.as_of)) + ' 기준' : '입력 전'}</span></div>
        <div><span class="k">통근</span><span class="v">${fmtMin(base.commute_minutes)}</span><span class="s">${esc(L.home_region || '')}</span></div>
      </section>`;
    if (!companies().length) return h + `<div class="sec"><p class="empty">관심회사가 없어요. 오른쪽 위 [+]로 추가하세요.</p></div>`;
    const f = S.cf;
    const segs = [['all', '전체'], ...TIER_GROUPS.map(([t, l]) => [String(t), l])];
    h += `<div class="tbar"><div class="seg" role="group" aria-label="구분">${segs.map(([v, l]) => `<button class="${f.tier === v ? 'on' : ''}" data-act="cfilter" data-tier="${v}" aria-pressed="${f.tier === v}">${l}</button>`).join('')}</div></div>`;
    const groups = TIER_GROUPS.filter(([t]) => f.tier === 'all' || f.tier === String(t));
    let body = '';
    for (const [tier, label] of groups) {
      const list = sortedCompanies(companies().filter(c => tier === 'watch' ? c.tier !== 1 && c.tier !== 2 : c.tier === tier));
      if (!list.length) continue;
      body += `<tr class="grp"><td>${label} · ${list.length}곳</td><td colspan="${CCOLS.length}"></td></tr>${list.map(companyTableRow).join('')}`;
    }
    h += `<div class="tblWrap"><table class="ct"><thead><tr><th>회사 · 지표 충실도</th>${CCOLS.map(([k, l]) =>
      `<th class="${f.sort === k ? 'on' : ''}"><button data-act="csort" data-sort="${k}" aria-label="${l} 순으로 정렬">${l}${f.sort === k ? ' ↓' : ''}</button></th>`).join('')}</tr></thead>
      <tbody>${body || `<tr><td colspan="${CCOLS.length + 1}" class="c-sub">이 구분에 회사가 없어요.</td></tr>`}</tbody></table></div>`;
    const w = L.weights || {};
    h += `<section class="sec"><div class="legend"><span><i class="up"></i>110 이상</span><span><i class="dn"></i>90 이하</span><span><b class="nmark">N</b> 국민연금 값끼리 비교</span><span>▪ 채워진 지표 수(5개 축)</span></div>
      <span class="note">열 제목을 누르면 그 순서로 정렬돼요. 표는 가로로 밀어 볼 수 있어요. 가중치: 연봉 ${w.salary ?? '-'} · 안정 ${w.stability ?? '-'} · 성장 ${w.growth ?? '-'} · 적합 ${w.fit ?? '-'} · 통근 ${w.commute ?? '-'}</span></section>`;
    return h;
  }

  // 회사 카드(탭: 개요·지표·채용·노트)
  const CTABS = [['overview', '개요'], ['metrics', '지표'], ['hiring', '채용'], ['notes', '노트']];
  function sparkSvg(values, color) {
    const vs = values.filter(v => v != null);
    if (!vs.length) return '<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="15" x2="100" y2="15" stroke="#E3E6EB" stroke-dasharray="2 2"></line></svg>';
    const mn = Math.min(...vs), mx = Math.max(...vs), span = mx - mn || 1;
    const pts = values.map((v, i) => v == null ? null : [values.length === 1 ? 96 : 4 + i * 92 / (values.length - 1), 26 - (v - mn) / span * 22]).filter(Boolean);
    const line = pts.length > 1 ? `<polyline points="${pts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke"></polyline>` : '<line x1="0" y1="15" x2="100" y2="15" stroke="#E3E6EB" stroke-dasharray="2 2"></line>';
    const last = pts[pts.length - 1];
    return `<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">${line}<circle cx="${last[0].toFixed(1)}" cy="${(pts.length > 1 ? last[1] : 15).toFixed(1)}" r="2" fill="${color}"></circle></svg>`;
  }
  function barsSvg(counts) {
    const mx = Math.max(1, ...counts), n = counts.length || 1, w = 100 / n;
    return `<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">${counts.map((c, i) => {
      const hgt = c ? Math.max(2, c / mx * 28) : 1.5;
      return `<rect x="${(i * w + w * 0.15).toFixed(2)}" y="${(30 - hgt).toFixed(2)}" width="${(w * 0.7).toFixed(2)}" height="${hgt.toFixed(2)}" fill="${c ? '#1D4ED8' : '#E3E6EB'}"></rect>`;
    }).join('')}</svg>`;
  }
  function deltaHtml(a, b, fmt, better = 'high') {
    if (a == null || b == null) return '<span class="dlt na">-</span>';
    const df = Math.round((a - b) * 10) / 10;
    if (df === 0) return '<span class="dlt na">같음</span>';
    const good = better === 'high' ? df > 0 : df < 0;
    return `<span class="dlt ${good ? 'up' : 'dn'}">${df > 0 ? '+' : '−'}${fmt(Math.abs(df))}</span>`;
  }
  function tierRank(d) {
    const same = companies().filter(c => c.tier === d.tier && c.score != null).sort((a, b) => b.score - a.score);
    const i = same.findIndex(c => c.key === d.key);
    return i < 0 ? null : i + 1;
  }
  function indexBars(d) {
    const w = weights(), sum = AXES.reduce((s, a) => s + Number(w[a] || 0), 0) || 1;
    const ix = d.indices || {};
    return `<div class="ib">${AXES.map(a => {
      const v = ix[a];
      const left = v == null ? 50 : Math.min(v, 100) / 2, width = v == null ? 0 : Math.abs(Math.min(v, 200) - 100) / 2;
      return `<div class="row"><span class="lab">${esc(AXIS_SHORT[a])}</span><span class="trk"><i class="${v >= 100 ? 'up' : 'dn'}" data-l="${left}" data-w="${width}"></i><em></em></span><span class="val">${v ?? '-'}</span><span class="w">비중 ${Math.round(Number(w[a] || 0) / sum * 100)}%</span></div>`;
    }).join('')}<div class="axis"><span></span><span><span>0</span><span>100</span><span>200</span></span><span></span><span></span></div></div>`;
  }
  function viewCompany(key) {
    const c = companyByKey(key);
    if (c && !S.details.has(key)) setTimeout(() => loadCompany(key), 0);   // 새로고침 뒤 다시 받기
    const st = S.details.get(key) || {};
    const d = st.summary || c;
    if (!d) return backHeader('회사') + '<div class="sec"><p class="empty">회사를 찾을 수 없어요.</p></div>';
    const v = top(), tab = v.ctab || 'overview';
    const L = S.latest, cur = L.current || {}, base = cur.metrics || {}, bx = cur.external || {};
    const m = d.metrics || {}, x = d.external || (c && c.external) || null;
    const info = [d.industry, d.region, m.commute_minutes ? `통근 ${fmtMin(m.commute_minutes)}` : null].filter(Boolean).join(' · ');
    const rank = tierRank(d);
    let h = backHeader('', `<button class="pillBtn" data-act="editCompany" data-key="${esc(key)}">편집</button>`).replace('class="hdBack', 'class="hdBack flat');
    h += `<section class="coTop"><div class="coRow"><div class="l">
        <div class="badges">${d.tier ? `<span class="badge${d.tier === 1 ? '' : ' gray'}">${esc(tierLabel(d.tier))}</span>` : ''}${d.listed === true ? '<span class="badge gray">상장</span>' : d.listed === false ? '<span class="badge gray">비상장</span>' : ''}</div>
        <h1>${esc(d.name)}</h1>${info ? `<span class="info">${esc(info)}</span>` : ''}</div>
      <div class="scoreBox"><span class="k">종합 (현재=100)</span><b>${d.score ?? '-'}</b><span class="r">${rank ? `${esc(tierLabel(d.tier))} ${rank}위 · ` : ''}지표 ${d.score_axes || 0}/5</span></div></div></section>
      <nav class="ctabs" role="tablist">${CTABS.map(([k, l]) => `<button role="tab" class="${k === tab ? 'on' : ''}" data-act="ctab" data-tab="${k}" aria-selected="${k === tab}">${l}</button>`).join('')}</nav>`;
    const needSummary = () => `<div class="sec"><p class="empty" role="status">${st.error ? esc(st.error) : '상세 정보를 불러오는 중이에요…'}</p>${st.error ? `<button class="moreBtn" data-act="retryCompany" data-key="${esc(key)}">다시 시도</button>` : ''}</div>`;
    const hist = d.history || {};

    if (tab === 'overview') {
      const salDart = m.avg_salary_won != null;
      const sal = salDart ? m.avg_salary_won : x && x.avg_salary_won;
      const salBase = salDart ? base.avg_salary_won : bx.avg_salary_won;
      const emp = m.employees != null ? m.employees : x && x.employees;
      h += `<section class="card"><div class="facts4">
        <div><span class="k">평균 연봉 ${sal == null ? '' : salDart ? '<span class="src d">DART</span>' : extTag(x)}</span><b>${sal == null ? '-' : fmtMan(sal) + '만'}</b><span class="d">${salBase && sal != null ? `현재 대비 ${fmtPct((sal / salBase - 1) * 100, true)}` : '현재와 비교 불가'}</span>${!salDart && sal != null && (x.ceiling_hit || bx.ceiling_hit) ? ceilNote({ ceiling_hit: true }) : ''}</div>
        <div><span class="k">직원 수 ${emp == null ? '' : m.employees != null ? '<span class="src d">DART</span>' : extTag(x)}</span><b>${emp == null ? '-' : fmtInt(emp) + '명'}</b><span class="d">${m.avg_tenure_years != null ? `평균 근속 ${m.avg_tenure_years}년` : '&nbsp;'}</span></div>
        <div><span class="k">연 퇴사율 ${x ? extTag(x) : ''}</span><b>${fmtPct(x && x.turnover_pct)}</b><span class="d">${x && x.flow_annualized ? `${x.flow_months}개월치를 1년으로 환산` : bx.turnover_pct != null ? `현재 ${fmtPct(bx.turnover_pct)}` : '현재 회사 값 없음'}</span></div>
        <div><span class="k">진행 공고</span><b>${fmtInt(d.open_postings)}건</b><span class="d">12개월 ${fmtInt(m.postings_12m)}건</span></div>
      </div></section>
      <section class="card"><div class="secHd"><h2>점수 구성</h2><span class="note">현재 회사 100 기준 · 0~200</span></div>${indexBars(d)}
        ${d.score_axes != null && d.score_axes < 3 ? `<span class="note">지표가 ${d.score_axes}개뿐이라 점수 신뢰도가 낮아요. [지표] 탭에서 외부 지표를 넣으면 보완돼요.</span>` : ''}</section>
      <section class="card"><div class="secHd"><h2>채용 시기</h2><button class="more" data-act="ctab" data-tab="hiring">채용 탭 →</button></div>
        <p class="lead">${d.season_months && d.season_months.length
          ? `주로 <b>${esc(d.season_months.map(x2 => x2 + '월').join('·'))}</b>에 공고를 내요.${d.next_expected ? ` 다음 예상: <b>${esc(nextLabel(d.next_expected, ''))}</b>` : ''}`
          : d.next_expected ? `다음 예상: <b>${esc(nextLabel(d.next_expected, ''))}</b>` : '공고 이력이 2회 이상 쌓이면 주기와 다음 예상 시기를 계산해요.'}</p></section>`;
      if (!st.summary) return h + needSummary();
      const sUrl = safeUrl(d.saramin_company_url, ['saramin.co.kr']);
      const corp = /^\d{8}$/.test(d.dart_corp_code || '') ? d.dart_corp_code : null;
      const dUrl = corp ? `https://dart.fss.or.kr/dsab007/main.do?option=corp&textCrpCik=${corp}` : null;
      const jUrl = safeUrl(d.jobplanet_url, ['jobplanet.co.kr']);
      const kUrl = safeUrl(d.kreditjob_url, ['kreditjob.com']);
      const lnk = (url, label, sub) => url
        ? `<a class="linkBtn" href="${esc(url)}" target="_blank" rel="noopener noreferrer"><b>${label}</b><span>${sub}</span></a>`
        : `<button class="linkBtn off" data-act="editCompany" data-key="${esc(key)}"><b>${label}</b><span>주소 등록</span></button>`;
      h += `<section class="sec"><h2 class="secHd">바로가기</h2><div class="links4">
        ${lnk(sUrl, '사람인', '기업정보·공고')}
        ${dUrl ? `<a class="linkBtn" href="${esc(dUrl)}" target="_blank" rel="noopener noreferrer"><b>DART</b><span>공시</span></a>` : '<span class="linkBtn off" aria-disabled="true"><b>DART</b><span>대상 아님</span></span>'}
        ${lnk(jUrl, '잡플래닛', '리뷰·평점')}
        ${lnk(kUrl, '크레딧잡', '입퇴사·연봉')}
      </div></section>`;
      return h;
    }

    if (tab === 'metrics') {
      const r = (k, a, b, dl) => `<tr><td>${k}</td><td><b>${a}</b></td><td>${b}</td><td>${dl}</td></tr>`;
      const man = v => v == null ? '-' : fmtMan(v) + '만';
      const p1 = v => `${Math.round(v * 10) / 10}`;
      h += `<section class="card flush"><div class="secHd pad"><h2>지표 비교</h2><span class="note">이 회사 / 현재 회사</span></div>
        <table class="mt"><thead><tr><th>항목</th><th>이 회사</th><th>현재</th><th>차이</th></tr></thead><tbody>
        <tr class="sep"><td colspan="4"><span class="src d">DART</span> ${esc(m.source || '지표 없음 (비상장 또는 수집 전)')}</td></tr>
        ${r('평균 연봉', man(m.avg_salary_won), man(base.avg_salary_won), deltaHtml(m.avg_salary_won, base.avg_salary_won, v => fmtMan(v) + '만'))}
        ${r('직원 수', fmtInt(m.employees), fmtInt(base.employees), deltaHtml(m.employees, base.employees, fmtInt))}
        ${r('평균 근속', m.avg_tenure_years == null ? '-' : m.avg_tenure_years + '년', base.avg_tenure_years == null ? '-' : base.avg_tenure_years + '년', deltaHtml(m.avg_tenure_years, base.avg_tenure_years, v => p1(v) + '년'))}
        ${r('매출 성장', fmtPct(m.revenue_growth_pct, true), fmtPct(base.revenue_growth_pct, true), deltaHtml(m.revenue_growth_pct, base.revenue_growth_pct, v => p1(v) + '%p'))}
        ${r('영업이익률', fmtPct(m.operating_margin_pct), fmtPct(base.operating_margin_pct), deltaHtml(m.operating_margin_pct, base.operating_margin_pct, v => p1(v) + '%p'))}
        <tr class="sep"><td colspan="4">${x ? extTag(x) : '<span class="src n">국민연금</span>'} ${x ? `${esc(fmtYm(x.as_of))} · ${x.origin === 'auto' ? '자동 수집' : '직접 입력'}` : '값 없음'}<button class="miniBtn" data-act="editExt" data-key="${esc(key)}">직접 입력</button><button class="miniBtn" data-act="npsPick" data-key="${esc(key)}">사업장</button></td></tr>
        ${x && x.origin === 'auto' && d.nps_match && d.nps_match.wkpl_nm ? `<tr><td colspan="4" class="c-sub">사업장: ${esc(d.nps_match.wkpl_nm)}${d.nps_match.addr ? ` · ${esc(d.nps_match.addr)}` : ''}${d.nps_match.how === 'auto' ? ' · 이름으로 자동 선택(맞는지 [사업장]에서 확인)' : ''}</td></tr>` : ''}
        ${x ? `${r('평균 연봉(추정)', man(x.avg_salary_won) + ceilNote(x), man(bx.avg_salary_won) + ceilNote(bx), deltaHtml(x.avg_salary_won, bx.avg_salary_won, v => fmtMan(v) + '만'))}
        ${x.ceiling_hit || bx.ceiling_hit ? `<tr><td colspan="4" class="ceilRow">국민연금은 기준소득월액 상한이 있어서 연봉이 높은 회사는 실제보다 낮게 나와요.${m.avg_salary_won != null ? ' 이 회사는 DART 연봉을 우선 보세요.' : ''}</td></tr>` : ''}
        ${r('가입자 수', fmtInt(x.employees), fmtInt(bx.employees), deltaHtml(x.employees, bx.employees, fmtInt))}
        ${r(x.flow_annualized ? `12개월 입사/퇴사<span class="sub2">${x.flow_months}개월치 환산</span>` : '12개월 입사/퇴사', `${fmtInt(x.hires_12m)}/${fmtInt(x.leaves_12m)}`, `${fmtInt(bx.hires_12m)}/${fmtInt(bx.leaves_12m)}`, deltaHtml(x.net_12m, bx.net_12m, v => fmtInt(v) + '명'))}
        ${r('연 퇴사율', fmtPct(x.turnover_pct), fmtPct(bx.turnover_pct), deltaHtml(x.turnover_pct, bx.turnover_pct, v => p1(v) + '%p', 'low'))}`
          : '<tr><td colspan="4" class="c-sub">비상장사 비교에 필요해요. 국민연금 API로 주 1회 자동 수집해요. 사업장을 못 찾았다면 [사업장]에서 고르거나 회사 정보에 사업자등록번호를 넣어 주세요. 크레딧잡 등에서 본 값을 [직접 입력]해도 돼요.</td></tr>'}
        <tr class="sep"><td colspan="4"><span class="src s">사람인</span> 공고 기반</td></tr>
        ${r('12개월 공고', fmtInt(m.postings_12m) + '건', '-', '<span class="dlt na">-</span>')}
        ${r('요구 역량 일치', m.skill_match ? `${m.skill_match.mine}/${m.skill_match.total}` : '-', '-', '<span class="dlt na">-</span>')}
        ${r('통근', fmtMin(m.commute_minutes), fmtMin(base.commute_minutes), deltaHtml(m.commute_minutes, base.commute_minutes, v => fmtInt(v) + '분', 'low'))}
        </tbody></table></section>`;
      if (!st.summary) return h + needSummary();
      const eh = (d.external_history || []).slice().reverse();
      const nh = (d.nps_history || []).filter(o => o && o.ym && o.members != null).slice().sort((a, b) => a.ym < b.ym ? -1 : 1);
      const useN = nh.length >= eh.length && nh.length > 0;
      const series = useN ? nh.map(o => o.members) : eh.map(o => o.employees);
      const from = useN ? (nh[0] && nh[0].ym) : (eh[0] && eh[0].as_of);
      h += `<section class="card"><div class="secHd"><h2>추세</h2><span class="note">기록이 쌓일수록 길어져요</span></div><div class="spark">
        <div><span class="k">월별 공고 · 24개월</span><span class="v">${fmtInt(hist.postings_24m)}건</span>${barsSvg((hist.months || []).map(o => o.count))}</div>
        <div><span class="k">가입자 수 ${useN ? '<span class="src n">국민연금 추정</span>' : '<span class="src n">국민연금 입력</span>'}</span><span class="v">${x && x.employees != null ? fmtInt(x.employees) + '명' : '-'}</span>${sparkSvg(series, '#6D28D9')}<span class="k">기록 ${series.length}건${series.length < 2 ? ' · 2건부터 선' : ` · ${esc(fmtYm(from))}~`}</span></div>
      </div></section>`;
      return h;
    }

    if (!st.summary) return h + needSummary();

    if (tab === 'hiring') {
      const months = hist.months || [];
      const mid = months.length > 12 ? months[12].month : null;
      h += `<section class="card"><h2>공고 이력 · 최근 24개월</h2>
        <div class="months" aria-label="월별 공고 수">${months.map(o => `<i class="${o.count >= 2 ? 'on' : o.count === 1 ? 'on1' : ''}" title="${esc(fmtYm(o.month))} ${o.count}건"></i>`).join('')}</div>
        <div class="axis"><span>${esc(fmtYm(months[0] && months[0].month))}</span><span>${esc(fmtYm(mid))}</span><span>${esc(fmtYm(months.length && months[months.length - 1].month))}</span></div>
        <div class="trio"><div><span>공고 수</span><b>${fmtInt(hist.postings_24m)}건</b></div>
          <div><span>평균 간격</span><b>${hist.avg_interval_days == null ? '-' : (hist.avg_interval_days / 30.4).toFixed(1) + '개월'}</b></div>
          <div><span>평균 게시</span><b>${hist.avg_posted_days == null ? '-' : hist.avg_posted_days + '일'}</b></div></div>
        <p class="hint">${d.season_months && d.season_months.length
          ? `주로 <b>${esc(d.season_months.map(o => o + '월').join('·'))}</b>에 공고를 내요.${d.next_expected ? ` 다음 예상: ${esc(nextLabel(d.next_expected, ''))}` : ''}`
          : '공고 이력이 2회 이상 쌓이면 주기와 다음 예상 시기를 계산해요.'}</p></section>`;
      const skills = d.skills || [];
      const mine = skills.filter(s => s.mine).length;
      h += `<section class="card"><div class="secHd"><h2>자주 요구하는 역량</h2>${skills.length ? `<span class="note c-green"><b>내 경험 ${mine}/${skills.length}</b></span>` : ''}</div>
        ${skills.length ? `<div class="kws">${skills.map(s => `<span class="kw${s.mine ? ' ok' : ''}">${esc(s.name)}${s.mine ? ' ✓' : ''}</span>`).join('')}</div>
        <span class="note">최근 24개월 공고 ${fmtInt(hist.postings_24m)}건의 제목·직무 키워드와 직접 붙여 넣은 자격요건에서 집계</span>` : '<p class="empty">공고가 쌓이면 자주 요구하는 역량을 보여 드려요.</p>'}</section>`;
      const ps = (d.postings || []).slice(0, 10);
      h += `<section class="sec"><h2 class="secHd">이 회사 공고</h2>${ps.length ? `<div class="list">${ps.map(p => {
        const url = safeUrl(p.url);
        const dd = dday(p);
        const right = p.closed_on ? `<span class="period">마감</span>` : `<span class="dd">${ddayText(dd) || '진행 중'}</span>`;
        const inner = `<div class="lineTop"><span class="m">${esc(p.title || '')}</span>${right}</div><span class="period">${fmtDot(p.first_seen)} ~ ${p.closed_on ? fmtShortDot(p.last_seen) + ` · ${p.posted_days}일 게시` : '진행 중'}</span>`;
        const main = url ? `<a class="li col" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : `<div class="li col">${inner}</div>`;
        return `<div class="liRow">${main}${detailBtn(p)}</div>`;
      }).join('')}</div>` : '<p class="empty">최근 24개월 공고가 없어요.</p>'}</section>`;
      return h;
    }

    // 노트
    const n = st.notes;
    const list = arr => Array.isArray(arr) && arr.filter(Boolean).length ? `<ul>${arr.filter(Boolean).map(o => `<li>${esc(o)}</li>`).join('')}</ul>` : '<p class="c-sub">-</p>';
    h += `<section class="card"><div class="secHd"><h2>면접 준비 노트</h2><button class="miniBtn" data-act="editNote" data-key="${esc(key)}">편집</button></div>
      ${n ? `<div class="noteBlk"><span class="k">사업 요약</span><p>${esc(n.business_summary || '-')}</p></div>
        <div class="noteBlk"><span class="k">내 경험과 연결할 점</span>${list(n.my_connections)}</div>
        <div class="noteBlk"><span class="k">예상 질문</span>${list(n.expected_questions)}</div>
        ${n.memo ? `<div class="noteBlk"><span class="k">메모</span><p>${esc(n.memo)}</p></div>` : ''}
        ${n.updated_at ? `<span class="note">마지막 수정 ${esc(fmtDot(n.updated_at))}</span>` : ''}`
        : `<p class="empty">아직 노트가 없어요. [편집]을 눌러 사업 요약, 내 경험과 연결할 점, 예상 질문을 적어 두세요.</p>`}</section>
      <section class="sec"><h2 class="secHd">최근 소식</h2><p class="empty">뉴스 수집은 준비 중이에요.</p></section>`;
    return h;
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
    const bx = (L.current && L.current.external) || {};
    const cmpCls = v => v == null ? 'hi' : v > 100 ? 'up' : v < 100 ? 'down' : 'hi';
    const pad = arr => { while (arr.length < 2) arr.push('<span></span>'); return arr.join(''); };
    const row = (label, curV, fn, last) => `<div class="tr"${last ? '' : ''}><span>${label}</span><span>${curV}</span>${pad(cs.map(fn))}</div>`;
    h += `<section class="card flush"><div class="tbl">
      <div class="tr th"><span></span><span>현재</span>${pad(cs.map((c, i) => `<span class="${i === 0 ? 'c-blue' : ''}">${esc(c.name)}</span>`))}</div>
      ${row('평균 연봉', base.avg_salary_won != null ? 100 : '-', c => { const v = ratio(c.metrics.avg_salary_won, base.avg_salary_won); return cell(v ?? '-', cmpCls(v)); })}
      ${row('연봉(국민연금 추정)', bx.avg_salary_won != null ? 100 + (bx.ceiling_hit ? '<sup class="ceilMk">↓</sup>' : '') : '-', c => { const e = c.external || {}; const v = ratio(e.avg_salary_won, bx.avg_salary_won); return cell((v ?? '-') + (v != null && e.ceiling_hit ? '<sup class="ceilMk">↓</sup>' : ''), cmpCls(v)); })}
      ${row('직원 수', base.employees != null ? 100 : '-', c => { const v = ratio(c.metrics.employees, base.employees); return cell(v ?? '-'); })}
      ${row('평균 근속', base.avg_tenure_years != null ? 100 : '-', c => { const v = ratio(c.metrics.avg_tenure_years, base.avg_tenure_years); return cell(v ?? '-', cmpCls(v)); })}
      ${row('연 퇴사율', fmtPct(bx.turnover_pct), c => { const v = (c.external || {}).turnover_pct; return cell(fmtPct(v), v == null || bx.turnover_pct == null ? 'hi' : v < bx.turnover_pct ? 'up' : v > bx.turnover_pct ? 'down' : 'hi'); })}
      ${row('매출 성장', fmtPct(base.revenue_growth_pct, true), c => cell(fmtPct(c.metrics.revenue_growth_pct, true)))}
      ${row('영업이익률', fmtPct(base.operating_margin_pct), c => cell(fmtPct(c.metrics.operating_margin_pct)))}
      ${row('연간 공고', '-', c => cell(c.metrics.postings_12m == null ? '-' : c.metrics.postings_12m + '건'))}
      ${row(`통근 (${esc(L.home_region || '집')})`, fmtMin(base.commute_minutes), c => cell(fmtMin(c.metrics.commute_minutes)))}
      ${row('역량 일치', '-', c => { const s = c.metrics.skill_match; return cell(s ? `${s.mine}/${s.total}` : '-', s ? 'up' : 'hi'); })}
    </div></section>
    <p class="note sec">연봉·직원 수·근속은 현재 회사를 100으로 놓은 값이에요. 출처: ${esc(base.source || 'DART 지표 없음')} · 국민연금 값은 ${bx.origin === 'auto' || cs.some(c => (c.external || {}).origin === 'auto') ? '자동 수집(추정)' : '직접 입력'}${bx.ceiling_hit || cs.some(c => (c.external || {}).ceiling_hit) ? '<br><span class="ceil">↓ 국민연금 상한에 걸려 실제보다 낮을 수 있음 · DART 값이 있으면 DART를 보세요</span>' : ''}</p>`;
    h += `<section class="card"><div class="secHd"><h2>내 기준 가중치</h2><span class="note">바꾸면 점수가 다시 계산돼요</span></div>
      ${AXES.map(a => `<label class="wt"><span class="lab"><span>${AXIS_LABEL[a]}</span><b data-wpct="${a}">${wPct(a)}%</b></span>
        <input type="range" min="0" max="50" step="1" value="${Number(weights()[a] || 0)}" data-act="weight" data-axis="${a}" aria-label="${AXIS_LABEL[a]} 가중치"></label>`).join('')}
      <span class="note">움직이면 이 화면에서 바로 다시 계산돼요. 저장하면 관심회사 목록의 점수에도 반영돼요(1~2분).</span>
      <button class="btnLine" data-act="saveWeights">이 가중치를 기본값으로 저장</button></section>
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
    // 요구 역량 증감(최근 3개월 vs 이전 9개월, 기간 버튼과 상관없이 고정)
    const tr = (L.market || {}).skill_trend;
    if (tr) {
      const ok = tr.rising.length || tr.falling.length;
      const trow = (x, up) => `<tr><td class="${x.mine ? 'mine' : ''}">${esc(x.name)}${x.mine ? ' ✓' : ''}</td><td>${x.base_pct}%</td><td>${x.recent_pct}%</td><td class="${up ? 'c-green' : 'c-red'}"><b>${x.delta_pp > 0 ? '+' : '−'}${Math.abs(x.delta_pp)}%p</b></td></tr>`;
      h += `<section class="card flush"><div class="secHd pad"><h2>요구 역량 증감</h2><span class="note">최근 ${tr.recent_months}개월 ${fmtInt(tr.recent_total)}건 vs 이전 ${tr.base_months}개월 ${fmtInt(tr.base_total)}건</span></div>
        ${ok ? `<table class="mt trend"><thead><tr><th>역량</th><th>이전</th><th>최근</th><th>변화</th></tr></thead><tbody>
          ${tr.rising.length ? `<tr class="sep"><td colspan="4">늘어난 역량</td></tr>${tr.rising.map(x => trow(x, true)).join('')}` : ''}
          ${tr.falling.length ? `<tr class="sep"><td colspan="4">줄어든 역량</td></tr>${tr.falling.map(x => trow(x, false)).join('')}` : ''}
        </tbody></table>
        <p class="note pad">공고 중 그 역량을 언급한 비율의 차이예요. ✓는 내 역량. ${tr.recent_total < 20 ? '최근 공고 수가 적어서 변동이 크게 나올 수 있어요.' : ''}</p>`
        : `<p class="empty pad">두 기간 모두 관련 공고가 5건 이상 쌓이면 늘어나고 줄어든 역량을 보여 드려요.</p>`}</section>`;
    }
    // 지역 분포
    if (m.regions && m.regions.length) {
      const home = (L.home_region || '').trim();
      h += `<section class="card"><div class="secHd"><h2>지역 분포</h2><span class="note">시·도 기준 · 공고 ${fmtInt(m.region_postings)}건</span></div>
        ${m.regions.map(r => `<div class="hb"><span class="${r.home ? 'mine' : ''}">${esc(r.name)}${r.home ? ' · 집' : ''}</span><div class="track"><i class="${r.home ? 'g' : ''}" data-w="${r.pct}"></i></div><b>${r.pct}%</b></div>`).join('')}
        <span class="note">한 공고에 지역이 여러 개면 각각 세서 합이 100%를 넘을 수 있어요.${home ? ` 집 지역: ${esc(home)}` : ''}</span></section>`;
    }
    const cl = (L.checklist || []).map(x => typeof x === 'string' ? { name: x, status: '아직 없음' } : x);
    h += `<section class="card dark"><span class="kicker">3년 준비 체크리스트</span>
      <p class="lead">${cl.length ? '1년간 자주 나왔지만 아직 내 역량 목록에 없는 것들이에요. 지금 회사에서 경험할 기회를 찾아보세요.' : '많이 요구되는 역량을 이미 다 갖고 있어요.'}</p>
      ${cl.length ? `<div class="checklist">${cl.map(x => `<button class="chkBtn" data-act="chk" data-name="${esc(x.name)}" aria-label="${esc(x.name)} 진행 상태: ${esc(x.status)}, 누르면 바뀜"><span>${esc(x.name)}</span><em class="${x.status === '아직 없음' ? '' : 'on'}">${esc(x.status)}</em></button>`).join('')}</div>` : ''}
      <span class="note">항목을 누르면 아직 없음 → 준비 중 → 진행 중으로 바뀌어요. 경험이 생기면 내 역량에 추가하세요.</span>
      <button class="link" data-act="editKeywords">키워드·내 역량 편집 →</button></section>`;
    if (m.experience && m.experience.length) {
      const tot = m.experience.reduce((s, x) => s + x.count, 0);
      h += `<section class="card"><h2>요구 경력 분포</h2>
        <div class="expBar">${m.experience.map(x => { const p = Math.round(x.count / tot * 100); return `<i data-w="${p}" title="${esc(x.bucket)} ${p}%">${p >= 12 ? esc(x.bucket) : ''}</i>`; }).join('')}</div>
        <div class="expList">${m.experience.map(x => `<span>${esc(x.bucket)} ${Math.round(x.count / tot * 100)}%</span>`).join('')}</div></section>`;
    }
    if (m.education && m.education.length) {
      const tot = m.education.reduce((s, x) => s + x.count, 0);
      h += `<section class="card"><div class="secHd"><h2>요구 학력 분포</h2><span class="note">사람인 학력 항목 기준</span></div>
        ${m.education.map(x => { const p = Math.round(x.count / tot * 100); return `<div class="hb"><span>${esc(x.bucket)}</span><div class="track"><i data-w="${p}"></i></div><b>${p}%</b></div>`; }).join('')}</section>`;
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
    const top = S.stack.length > 1 ? backHeader('설정') : `<header class="hd"><div class="stack"><span class="meta">개인 이직 대시보드</span><h1>오늘의 레이더</h1></div></header>`;
    let h = top;
    const badge = S.mode === 'live' ? '<span class="okBadge on">연결됨</span>' : S.mode === 'sample' ? '<span class="okBadge sample">샘플 보는 중</span>' : '<span class="okBadge off">연결 안 됨</span>';
    h += `<section class="card"><div class="secHd"><h2>데이터 연결</h2>${badge}</div>`;
    if (S.conn && !f.editing) {
      h += `<div class="summaryCard"><div><div class="t">${esc(S.conn.owner)}/${esc(S.conn.repo)}</div><div class="s">${S.conn.branch !== 'main' ? `${esc(S.conn.branch)} 브랜치 · ` : ''}토큰 저장됨</div></div>
        <button class="pillBtn" data-act="editConn">수정</button></div>`;
    } else {
      h += `<label class="f">GitHub 계정<input id="f-owner" data-field="owner" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.owner)}" placeholder="계정명"></label>
        <label class="f">데이터 저장소<input id="f-repo" data-field="repo" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.repo)}" placeholder="비공개 저장소 이름"></label>
        <label class="f">토큰<input id="f-token" data-field="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.token)}" placeholder="github_pat_…"></label>
        <button class="textLink" data-act="advanced" aria-expanded="${f.advanced}">고급 설정${f.branch !== 'main' ? ` (브랜치: ${esc(f.branch)})` : ''}</button>
        ${f.advanced ? `<label class="f">브랜치 (보통 main)<input id="f-branch" data-field="branch" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(f.branch)}" placeholder="main"></label>` : ''}
        <span class="note">저장소 하나만 고르고 Contents: Read and write 권한만 준 fine-grained 토큰을 쓰세요(만료일 지정). 이 기기에만 저장되고 앱 코드에는 들어가지 않아요.</span>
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
      const np = L.status.nps || {};
      const npsText = np.result === 'key_pending' ? '키 확인 중 (발급 직후면 동기화 지연일 수 있어요)'
        : np.result === 'error' ? '실패' : np.result === 'skipped_no_key' ? '키 없음 · 건너뜀'
        : np.last_updated ? `회사별 주 1회 · ${fmtDot(np.last_updated)} 갱신` : np.result === 'ok' ? '회사별 주 1회' : '아직 안 함';
      h += `<section class="sec"><h2 class="secHd">수집 상태</h2><div class="list">
        <div class="srow"><span>마지막 수집</span><span class="${sa.result === 'ok' ? 'good' : sa.result === 'error' ? 'bad' : ''}">${esc(last)}</span></div>
        <div class="srow"><span>사람인 공고</span><span>${esc(calls)}</span></div>
        <div class="srow"><span>DART 회사 지표</span><span>${esc(dart)}</span></div>
        <div class="srow"><span>국민연금 사업장</span><span class="${np.result === 'key_pending' || np.result === 'error' ? 'bad' : ''}">${esc(npsText)}${np.unmatched ? ` · <button class="textLink inl" data-act="npsPick">사업장 선택 ${np.unmatched}곳</button>` : ''}</span></div>
        <div class="srow"><span>뉴스</span><span>준비 중</span></div>
        <div class="srow"><span>화면 데이터</span><span>${L.generated_at ? esc(fmtTime(L.generated_at) ? fmtTime(L.generated_at).date + ' 생성' : '-') : '-'}</span></div>
      </div><button class="moreBtn" data-act="reload">지금 다시 불러오기</button></section>`;
    }
    h += `<section class="card"><h2>관심회사·키워드 편집</h2>
      <p class="hint">여기서 고치면 데이터 저장소에 바로 저장돼요. 점수·목록 반영은 1~2분, 새 회사 공고는 다음 날 수집부터 들어와요.</p>
      <div class="btnRow"><button class="btnLine" data-act="editKeywords">키워드·내 역량</button><button class="btnLine" data-act="editCompany">관심회사 추가</button></div>
      <span class="note">면접 노트는 회사 카드에서, 비교 가중치는 비교 화면에서 저장해요.</span></section>`;
    if (S.conn || S.mode === 'sample') {
      h += `<section class="sec"><button class="btnDanger" data-act="disconnect">연결 해제 + 이 기기 데이터 지우기</button>
        <span class="note center">토큰과 화면에 불러온 데이터를 함께 지워요</span></section>`;
    }
    h += `<p class="note center sec">외부 스크립트·폰트를 쓰지 않아요. 저장은 설정·노트 파일에만 해요.</p>`;
    return h;
  }

  /* ───────────── 5-2. 편집 화면 ───────────── */
  const FORM_VIEWS = ['companyEdit', 'noteEdit', 'keywords', 'extEdit', 'detailEdit'];
  function isFormView() { return FORM_VIEWS.includes(top().name); }
  function fInput(label, field, value, o = {}) {
    return `<label class="f">${label}${o.hint ? ` <span class="note">${o.hint}</span>` : ''}<input data-efield="${field}" type="${o.type || 'text'}"${o.inputmode ? ` inputmode="${o.inputmode}"` : ''} value="${esc(value ?? '')}" placeholder="${esc(o.ph || '')}" maxlength="${o.max || 60}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>`;
  }
  function fArea(label, field, value, o = {}) {
    return `<label class="f">${label}${o.hint ? ` <span class="note">${o.hint}</span>` : ''}<textarea data-efield="${field}" rows="${o.rows || 4}" maxlength="${o.max || 4000}" placeholder="${esc(o.ph || '')}">${esc(value ?? '')}</textarea></label>`;
  }
  function fSeg(label, field, value, options) {
    return `<div class="f"><span>${label}</span><div class="seg wide" role="group" aria-label="${esc(label)}">${options.map(([v, l]) =>
      `<button type="button" class="${String(v) === String(value) ? 'on' : ''}" data-act="seg" data-field="${field}" data-value="${esc(String(v))}" aria-pressed="${String(v) === String(value)}">${esc(l)}</button>`).join('')}</div></div>`;
  }
  function editStatus(E) {
    if (E.error) return `<p class="msg err" role="alert">${esc(E.error)}</p>`;
    return '';
  }
  function saveBtn(act, E) {
    return `<button class="btnDark" data-act="${act}" ${E.saving ? 'disabled' : ''}>${E.saving ? '저장 중…' : '저장'}</button>`;
  }

  // 회사 추가·수정
  function viewCompanyEdit() {
    const E = S.edit;
    const title = !E ? '회사' : E.current ? '현재 회사 정보' : E.key ? '회사 정보 수정' : '관심회사 추가';
    let h = backHeader(title);
    if (!E || E.type !== 'company') return h + '<div class="sec"><p class="empty">편집할 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    const f = E.fields;
    h += `<section class="card">
      ${fInput('회사 이름', 'name', f.name, { ph: '사람인·DART에 나오는 이름', max: 40 })}
      ${E.current ? '' : fSeg('구분', 'tier', f.tier, [['1', '1지망'], ['2', '2지망'], ['watch', '지켜보는 곳']])}
      ${fSeg('상장 여부', 'listed', f.listed, [['true', '상장'], ['false', '비상장'], ['', '모름']])}
      ${fInput('업종', 'industry', f.industry, { ph: '예: 반도체 부품 세정·코팅', max: 40 })}
      ${fInput('지역', 'region', f.region, { ph: '예: 경기 평택', max: 30 })}
      ${fInput(`통근 시간(분, ${esc((S.latest && S.latest.home_region) || '집')} 기준)`, 'commute', f.commute, { type: 'text', inputmode: 'numeric', ph: '예: 50', max: 3 })}
    </section>
    <section class="card"><h2>더 정확하게 (선택)</h2>
      ${E.current ? '' : fInput('사람인 검색 이름', 'saramin_name', f.saramin_name, { hint: '회사 이름과 다르게 검색해야 할 때', max: 40 })}
      ${fInput('다른 이름', 'aliases', f.aliases, { hint: '쉼표로 구분. 공고의 회사명이 다르게 나올 때', ph: '예: (주)회사, 회사 영문명', max: 200 })}
      ${fInput('사람인 기업정보 주소', 'saramin_company_url', f.saramin_company_url, { type: 'url', ph: 'https://www.saramin.co.kr/...', max: 300 })}
      ${E.current ? '' : fInput('잡플래닛 기업 주소', 'jobplanet_url', f.jobplanet_url, { type: 'url', ph: 'https://www.jobplanet.co.kr/companies/...', max: 300 })}
      ${E.current ? '' : fInput('크레딧잡 기업 주소', 'kreditjob_url', f.kreditjob_url, { type: 'url', ph: 'https://kreditjob.com/company/...', max: 300 })}
      ${fInput('DART 고유번호(8자리)', 'corp_code', f.corp_code, { inputmode: 'numeric', hint: '비우면 상장사는 이름으로 자동으로 찾아요', max: 8 })}
      ${fInput('사업자등록번호', 'business_no', f.business_no, { inputmode: 'numeric', hint: '국민연금 사업장을 정확히 찾을 때 써요(10자리, - 없이 또는 포함)', ph: '000-00-00000', max: 12 })}
    </section>
    <section class="sec">${editStatus(E)}${saveBtn('saveCompany', E)}
      <span class="note">저장하면 데이터 저장소에 바로 기록돼요. 점수·목록 반영은 1~2분, 새 회사 공고는 다음 날 수집부터예요.</span>
      ${E.key && !E.current ? '<button class="btnDanger" data-act="removeCompany">관심회사에서 빼기</button><span class="note center">뺀 회사의 지난 공고·노트는 지우지 않고 남겨 둬요.</span>' : ''}
    </section>`;
    return h;
  }
  async function openCompanyEdit({ key = null, current = false } = {}) {
    if (key && !KEY_RE.test(key)) return;
    push({ name: 'companyEdit' });
    S.edit = { type: 'company', key, current, loading: true, fields: null, error: null };
    render();
    try {
      const wl = await Data.config('watchlist.json') || {};
      const entry = current ? (wl.current_company || {}) : key ? (wl.companies || []).find(c => c.key === key) : {};
      if (!entry) throw new Error('관심회사 목록에서 이 회사를 찾지 못했어요.');
      S.edit.fields = {
        name: entry.name || '', tier: String(entry.tier ?? '1'),
        listed: entry.listed == null ? '' : String(entry.listed),
        industry: entry.industry || '', region: entry.region || '',
        commute: entry.commute_minutes ?? '', saramin_name: entry.saramin_name || '',
        aliases: (entry.aliases || []).join(', '), saramin_company_url: entry.saramin_company_url || '',
        jobplanet_url: entry.jobplanet_url || '', kreditjob_url: entry.kreditjob_url || '',
        corp_code: entry.corp_code || '', business_no: entry.business_no || '',
      };
      S.edit.loading = false;
    } catch (e) {
      S.edit.error = e.message;
    }
    if (top().name === 'companyEdit') render();
  }
  function companyFieldsFromForm(f) {
    const name = String(f.name || '').trim();
    if (!name) throw new Error('회사 이름을 적어 주세요.');
    const commute = String(f.commute ?? '').trim();
    if (commute && !/^\d{1,3}$/.test(commute)) throw new Error('통근 시간은 분 단위 숫자로 적어 주세요.');
    const url = String(f.saramin_company_url || '').trim();
    if (url && !safeUrl(url, ['saramin.co.kr'])) throw new Error('사람인 주소는 https://www.saramin.co.kr 로 시작해야 해요.');
    const jp = String(f.jobplanet_url || '').trim(), kj = String(f.kreditjob_url || '').trim();
    if (jp && !safeUrl(jp, ['jobplanet.co.kr'])) throw new Error('잡플래닛 주소는 https://www.jobplanet.co.kr 로 시작해야 해요.');
    if (kj && !safeUrl(kj, ['kreditjob.com'])) throw new Error('크레딧잡 주소는 https://kreditjob.com 로 시작해야 해요.');
    const corp = String(f.corp_code || '').trim();
    if (corp && !/^\d{8}$/.test(corp)) throw new Error('DART 고유번호는 숫자 8자리예요.');
    const aliases = String(f.aliases || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 10);
    const bno = String(f.business_no || '').replace(/[-\s]/g, '');
    if (bno && !/^(\d{6}|\d{10})$/.test(bno)) throw new Error('사업자등록번호는 숫자 10자리(또는 앞 6자리)예요.');
    return {
      business_no: bno || null,
      name, listed: f.listed === '' ? null : f.listed === 'true',
      industry: String(f.industry || '').trim() || null, region: String(f.region || '').trim() || null,
      commute_minutes: commute ? Number(commute) : null,
      saramin_name: String(f.saramin_name || '').trim() || null, aliases,
      saramin_company_url: url ? safeUrl(url, ['saramin.co.kr']) : null, corp_code: corp || null,
      jobplanet_url: jp ? safeUrl(jp, ['jobplanet.co.kr']) : null, kreditjob_url: kj ? safeUrl(kj, ['kreditjob.com']) : null,
    };
  }
  function nextKey(keys) {
    let n = 0;
    keys.forEach(k => { const m = /^c(\d+)$/.exec(k || ''); if (m) n = Math.max(n, Number(m[1])); });
    let k;
    do { n += 1; k = `c${n}`; } while (keys.includes(k));
    return k;
  }
  function emptyCompany(key, fields, tier) {
    return {
      key, name: fields.name, tier, listed: fields.listed, industry: fields.industry, region: fields.region,
      score: null, score_axes: 0, indices: { salary: null, size: null, stability: null, growth: null, fit: null, commute: null },
      metrics: { avg_salary_won: null, employees: null, avg_tenure_years: null, revenue_growth_pct: null, operating_margin_pct: null,
        source: null, commute_minutes: fields.commute_minutes, postings_12m: 0, skill_match: null },
      open_postings: 0, new_postings: 0, has_news: false, season_months: [], next_expected: null,
    };
  }
  async function saveCompany() {
    const E = S.edit;
    if (!E || E.saving) return;
    let fields;
    try { fields = companyFieldsFromForm(E.fields); } catch (e) { E.error = e.message; render(); return; }
    const tier = E.fields.tier === 'watch' ? 'watch' : Number(E.fields.tier) === 2 ? 2 : 1;
    E.saving = true; E.error = null; render();
    let newKey = null;
    try {
      await saveJSON('config/watchlist.json', wl => {
        wl = wl && typeof wl === 'object' ? wl : {};
        wl.companies = Array.isArray(wl.companies) ? wl.companies : [];
        if (E.current) {
          const cur = wl.current_company || {};
          wl.current_company = { ...cur, key: cur.key || 'current', ...fields };
          delete wl.current_company.saramin_name;
          delete wl.current_company.jobplanet_url;
          delete wl.current_company.kreditjob_url;
        } else if (E.key) {
          const i = wl.companies.findIndex(c => c.key === E.key);
          if (i < 0) throw new Error('그사이 목록에서 빠진 회사예요.');
          wl.companies[i] = { ...wl.companies[i], ...fields, tier };
        } else {
          newKey = nextKey(wl.companies.map(c => c.key).concat([(wl.current_company || {}).key || 'current']));
          wl.companies.push({ key: newKey, ...fields, tier });
        }
        return wl;
      }, E.current ? '화면에서 편집: 현재 회사' : E.key ? '화면에서 편집: 관심회사 수정' : '화면에서 편집: 관심회사 추가');
    } catch (e) {
      E.saving = false; E.error = e.message; render(); return;
    }
    // 화면에 바로 반영(점수 등은 재분석 후 갱신)
    const L = S.latest;
    if (L) {
      if (E.current) {
        L.current = L.current || {};
        Object.assign(L.current, { name: fields.name, listed: fields.listed, industry: fields.industry, region: fields.region });
        L.current.metrics = { ...(L.current.metrics || {}), commute_minutes: fields.commute_minutes };
      } else if (E.key) {
        const c = companyByKey(E.key);
        if (c) {
          Object.assign(c, { name: fields.name, tier, listed: fields.listed, industry: fields.industry, region: fields.region });
          c.metrics = { ...(c.metrics || {}), commute_minutes: fields.commute_minutes };
        }
        const st = S.details.get(E.key);
        if (st && st.summary) {
          Object.assign(st.summary, { name: fields.name, tier, listed: fields.listed, industry: fields.industry, region: fields.region,
            saramin_company_url: fields.saramin_company_url, jobplanet_url: fields.jobplanet_url, kreditjob_url: fields.kreditjob_url });
          st.summary.metrics = { ...(st.summary.metrics || {}), commute_minutes: fields.commute_minutes };
        }
      } else if (newKey) {
        L.companies.push(emptyCompany(newKey, fields, tier));
        L.counts.watch_companies = L.companies.length;
      }
    }
    S.edit = null;
    scheduleRefresh();
    history.back();
    toast(newKey ? '추가했어요. 공고는 다음 수집부터 들어와요.' : '저장했어요. 점수 반영은 1~2분 걸려요.');
  }
  async function removeCompany() {
    const E = S.edit;
    if (!E || !E.key || E.saving) return;
    const key = E.key;
    E.saving = true; E.error = null; render();
    let removed = null, index = -1;
    try {
      await saveJSON('config/watchlist.json', wl => {
        const list = (wl && Array.isArray(wl.companies)) ? wl.companies : [];
        index = list.findIndex(c => c.key === key);
        if (index < 0) throw new Error('그사이 목록에서 이미 빠졌어요.');
        removed = list.splice(index, 1)[0];
        return wl;
      }, '화면에서 편집: 관심회사 빼기');
    } catch (e) {
      E.saving = false; E.error = e.message; render(); return;
    }
    const L = S.latest;
    let localIdx = -1, localObj = null;
    if (L) {
      localIdx = L.companies.findIndex(c => c.key === key);
      if (localIdx >= 0) localObj = L.companies.splice(localIdx, 1)[0];
      L.counts.watch_companies = L.companies.length;
    }
    if (S.cmp.keys) S.cmp.keys = S.cmp.keys.filter(k => k !== key);
    S.details.delete(key);
    S.edit = null;
    scheduleRefresh();
    goRoot();
    toast(`${removed.name || '회사'}를 관심회사에서 뺐어요.`, {
      label: '되돌리기',
      run: async () => {
        try {
          await saveJSON('config/watchlist.json', wl => {
            wl = wl && typeof wl === 'object' ? wl : {};
            wl.companies = Array.isArray(wl.companies) ? wl.companies : [];
            if (!wl.companies.some(c => c.key === removed.key)) wl.companies.splice(Math.min(index, wl.companies.length), 0, removed);
            return wl;
          }, '화면에서 편집: 관심회사 빼기 취소');
          if (L && localObj && !companyByKey(key)) L.companies.splice(Math.min(localIdx, L.companies.length), 0, localObj);
          if (L) L.counts.watch_companies = L.companies.length;
          scheduleRefresh();
          if (!isFormView()) render();
          toast('되돌렸어요.');
        } catch (e) { toast(e.message); }
      },
    });
  }

  // 외부 지표(국민연금 기준, 직접 입력)
  function extDerive(e) {
    if (!e) return null;
    const r1 = v => Math.round(v * 10) / 10;
    const emp = e.employees, hi = e.hires_12m, lv = e.leaves_12m;
    return { ...e,
      turnover_pct: lv != null && emp ? r1(lv / emp * 100) : null,
      hire_pct: hi != null && emp ? r1(hi / emp * 100) : null,
      net_12m: hi != null && lv != null ? hi - lv : null };
  }
  function viewExtEdit() {
    const E = S.edit;
    let h = backHeader(E && E.title ? `${E.title} 외부 지표` : '외부 지표');
    if (!E || E.type !== 'ext') return h + '<div class="sec"><p class="empty">편집할 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    const f = E.fields;
    h += `<section class="card">
      <p class="hint">크레딧잡 등에서 본 국민연금 기준 값을 옮겨 적으세요. 국민연금 연봉은 상한이 있어 실제보다 낮게 나오기 쉬워서, DART 연봉과 섞지 않고 국민연금 값끼리만 비교해요. 모르는 칸은 비워 두세요.</p>
      ${fInput('기준 연월', 'as_of', f.as_of, { ph: 'YYYY-MM', max: 7, inputmode: 'numeric' })}
      ${fInput('평균 연봉(만원)', 'salary_man', f.salary_man, { inputmode: 'numeric', ph: '예: 4800', max: 6 })}
      ${fInput('가입자 수(명)', 'employees', f.employees, { inputmode: 'numeric', max: 7 })}
      <div class="grid2">${fInput('12개월 입사자', 'hires_12m', f.hires_12m, { inputmode: 'numeric', max: 7 })}${fInput('12개월 퇴사자', 'leaves_12m', f.leaves_12m, { inputmode: 'numeric', max: 7 })}</div>
      ${fSeg('출처', 'source', f.source, [['국민연금', '국민연금'], ['기타', '기타']])}
      ${fInput('메모', 'memo', f.memo, { ph: '어디서 봤는지 등', max: 200 })}
    </section>
    <section class="sec">${editStatus(E)}${saveBtn('saveExt', E)}<span class="note">같은 연월로 다시 저장하면 그 달 기록을 고쳐요. 점수 반영은 1~2분 뒤예요.</span></section>`;
    if (E.history.length) {
      h += `<section class="sec"><h2 class="secHd">입력 기록</h2><div class="card flush tblCard"><table class="dt">
        <thead><tr><th>연월</th><th>연봉</th><th>가입자</th><th>입사/퇴사</th><th></th></tr></thead><tbody>
        ${E.history.map(r => `<tr><td>${esc(r.as_of)}</td><td>${r.avg_salary_won == null ? '-' : fmtInt(r.avg_salary_won / 10000)}</td><td>${fmtInt(r.employees)}</td><td>${fmtInt(r.hires_12m)}/${fmtInt(r.leaves_12m)}</td>
          <td><button class="miniBtn" data-act="delExt" data-asof="${esc(r.as_of)}" aria-label="${esc(r.as_of)} 기록 지우기">지우기</button></td></tr>`).join('')}
        </tbody></table></div><span class="note">연봉 단위: 만원</span></section>`;
    }
    return h;
  }
  const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  function extRowsOf(cfg, key) {
    const list = cfg && cfg.companies && Array.isArray(cfg.companies[key]) ? cfg.companies[key] : [];
    return list.filter(r => r && YM_RE.test(r.as_of)).slice().sort((a, b) => b.as_of < a.as_of ? -1 : 1);
  }
  async function openExtEdit({ key = null, current = false } = {}) {
    const k = current ? ((S.latest && S.latest.current && S.latest.current.key) || 'current') : key;
    if (!k || !KEY_RE.test(k)) return;
    const c = current ? null : companyByKey(k);
    push({ name: 'extEdit' });
    S.edit = { type: 'ext', key: k, current, title: current ? '현재 회사' : c ? c.name : '', loading: true, fields: null, history: [], error: null };
    render();
    try {
      const cfg = await Data.config('external_metrics.json');
      S.edit.history = extRowsOf(cfg, k);
      const last = S.edit.history[0] || {};
      const str = v => v == null ? '' : String(v);
      S.edit.fields = { as_of: kstDateKey().slice(0, 7), salary_man: last.avg_salary_won == null ? '' : String(Math.round(last.avg_salary_won / 10000)),
        employees: str(last.employees), hires_12m: str(last.hires_12m), leaves_12m: str(last.leaves_12m), source: last.source || '국민연금', memo: '' };
      S.edit.loading = false;
    } catch (e) { S.edit.error = e.message; }
    if (top().name === 'extEdit') render();
  }
  function extEntryFromForm(f) {
    const as_of = String(f.as_of || '').trim();
    if (!YM_RE.test(as_of)) throw new Error('기준 연월은 2026-11처럼 적어 주세요.');
    const num = (v, label) => {
      const t = String(v ?? '').replace(/[,\s]/g, '');
      if (!t) return null;
      if (!/^\d{1,9}$/.test(t)) throw new Error(`${label}은(는) 숫자로 적어 주세요.`);
      return Number(t);
    };
    const man = num(f.salary_man, '평균 연봉');
    const e = { as_of, avg_salary_won: man == null ? null : man * 10000, employees: num(f.employees, '가입자 수'),
      hires_12m: num(f.hires_12m, '입사자 수'), leaves_12m: num(f.leaves_12m, '퇴사자 수'),
      source: f.source === '기타' ? '기타' : '국민연금', memo: String(f.memo || '').trim().slice(0, 200) };
    if (e.avg_salary_won == null && e.employees == null && e.hires_12m == null && e.leaves_12m == null) throw new Error('값을 하나 이상 적어 주세요.');
    if (man != null && (man < 1000 || man > 100000)) throw new Error('평균 연봉은 만원 단위로 적어 주세요(예: 4800).');
    return e;
  }
  function applyExtLocal(key, current, rows) {
    const latest = extDerive(rows[0] || null);
    if (latest) delete latest.memo;
    const L = S.latest;
    if (!L) return;
    if (current) { L.current = L.current || {}; L.current.external = latest; L.current.external_history = rows; return; }
    const c = companyByKey(key);
    if (c) c.external = latest;
    const st = S.details.get(key);
    if (st && st.summary) { st.summary.external = latest; st.summary.external_history = rows; }
  }
  async function writeExt(key, change, message) {
    let rows = [];
    await saveJSON('config/external_metrics.json', cfg => {
      cfg = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
      cfg.companies = cfg.companies && typeof cfg.companies === 'object' && !Array.isArray(cfg.companies) ? cfg.companies : {};
      const list = Array.isArray(cfg.companies[key]) ? cfg.companies[key] : [];
      cfg.companies[key] = change(list);
      rows = extRowsOf(cfg, key);
      return cfg;
    }, message);
    return rows;
  }
  async function saveExt() {
    const E = S.edit;
    if (!E || E.saving) return;
    let entry;
    try { entry = extEntryFromForm(E.fields); } catch (e) { E.error = e.message; render(); return; }
    E.saving = true; E.error = null; render();
    try {
      const rows = await writeExt(E.key, list => list.filter(r => r && r.as_of !== entry.as_of).concat([entry]), '화면에서 편집: 외부 지표');
      applyExtLocal(E.key, E.current, rows);
    } catch (e) { E.saving = false; E.error = e.message; render(); return; }
    S.edit = null;
    scheduleRefresh();
    history.back();
    toast('외부 지표를 저장했어요. 점수 반영은 1~2분 뒤예요.');
  }
  async function delExt(asOf) {
    const E = S.edit;
    if (!E || E.saving || !YM_RE.test(asOf)) return;
    if (!window.confirm(`${asOf} 기록을 지울까요?`)) return;
    E.saving = true; E.error = null; render();
    try {
      const rows = await writeExt(E.key, list => list.filter(r => r && r.as_of !== asOf), '화면에서 편집: 외부 지표 기록 지우기');
      E.history = rows;
      applyExtLocal(E.key, E.current, rows);
      scheduleRefresh();
      toast('기록을 지웠어요.');
    } catch (e) { E.error = e.message; }
    E.saving = false;
    if (top().name === 'extEdit') render();
  }

  // 국민연금 사업장 고르기 (수집기가 남긴 후보 중에서)
  function viewNpsPick() {
    const E = S.edit;
    let h = backHeader('국민연금 사업장 선택');
    if (!E || E.type !== 'nps') return h + '<div class="sec"><p class="empty">고를 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    h += `<p class="hint sec">이름이 같은 회사나 지점이 여러 곳이면 자동으로 고르지 않아요. 주소·사업자번호 앞 6자리를 보고 맞는 곳을 골라 주세요. 다음 수집(매일 07:00)부터 그 사업장 값을 받아요.</p>`;
    const keys = E.key ? [E.key] : Object.keys(E.cands).filter(k => KEY_RE.test(k));
    if (!keys.length) return h + '<div class="sec"><p class="empty">고를 후보가 없어요. 모든 회사의 사업장을 찾았거나 아직 수집 전이에요.</p></div>';
    const curKey = (S.latest && S.latest.current && S.latest.current.key) || 'current';
    keys.forEach(k => {
      const c = companyByKey(k);
      const name = k === curKey ? '현재 회사' : c ? c.name : k;
      const info = E.cands[k] || {};
      const list = Array.isArray(info.candidates) ? info.candidates : [];
      const pick = E.picks[k];
      const stWord = { ambiguous: '후보가 여러 곳', none: '이름으로 못 찾음', suspect: '규모가 DART와 달라 확인 필요', matched: '선택됨', auto: '자동으로 찾음(이름 일치)' }[info.status] || '';
      h += `<section class="card flush"><div class="secHd pad"><h2>${esc(name)}</h2><span class="note">${esc(stWord)}${info.checked_at ? ` · ${esc(fmtDot(info.checked_at))} 확인` : ''}</span></div>
        ${pick ? `<p class="pad note">지금 선택: <b>${esc(pick.wkpl_nm || '-')}</b>${pick.addr ? ` · ${esc(pick.addr)}` : ''} <button class="miniBtn" data-act="npsChoose" data-key="${esc(k)}" data-i="" ${E.saving ? 'disabled' : ''}>선택 해제</button></p>` : ''}
        ${list.length ? `<div class="list">${list.map((o, i) => {
          const on = pick && pick.wkpl_nm === o.wkpl_nm && (pick.bzowr_rgst_no || '') === (o.bzowr_rgst_no || '') && (pick.addr || '') === (o.addr || '');
          return `<div class="li npsC"><div class="col"><span class="m">${esc(o.wkpl_nm || '-')}${o.active === false ? ' <span class="badge gray">탈퇴</span>' : ''}</span>
            <span class="period">${esc(o.addr || '주소 없음')} · 사업자 ${esc(o.bzowr_rgst_no || '-')}…${o.data_crt_ym ? ` · ${esc(fmtYm(o.data_crt_ym))} 자료` : ''}</span></div>
            <button class="miniBtn${on ? ' on' : ''}" data-act="npsChoose" data-key="${esc(k)}" data-i="${i}" ${E.saving || on ? 'disabled' : ''}>${on ? '선택됨' : '이 사업장으로'}</button></div>`;
        }).join('')}</div>` : `<p class="pad empty">후보가 없어요. 회사 정보에 사업자등록번호를 넣으면 그 번호로 찾아요.</p>
          ${k === curKey ? '' : `<div class="pad"><button class="btnLine" data-act="editCompany" data-key="${esc(k)}">회사 정보 편집</button></div>`}`}</section>`;
    });
    if (E.error) h += `<div class="sec"><p class="msg err" role="alert">${esc(E.error)}</p></div>`;
    return h;
  }
  async function openNpsPick(key) {
    if (key && !KEY_RE.test(key)) return;
    push({ name: 'npsPick', key });
    S.edit = { type: 'nps', key, loading: true, cands: {}, picks: {}, error: null };
    render();
    try {
      const [cands, wl] = await Promise.all([Data.npsCandidates().catch(e => { if (/404|찾지/.test(e.message)) return null; throw e; }), Data.config('watchlist.json')]);
      S.edit.cands = cands && typeof cands === 'object' && !Array.isArray(cands) ? cands : {};
      const all = [(wl && wl.current_company) || {}].concat((wl && wl.companies) || []);
      all.forEach(c => { if (c && KEY_RE.test(c.key || '') && c.nps && typeof c.nps === 'object') S.edit.picks[c.key] = c.nps; });
      if (!key) Object.keys(S.edit.cands).forEach(k => { const st = (S.edit.cands[k] || {}).status; if (st !== 'ambiguous' && st !== 'none' && st !== 'suspect') delete S.edit.cands[k]; });
      S.edit.loading = false;
    } catch (e) { S.edit.error = e.message; }
    if (top().name === 'npsPick') render();
  }
  async function chooseNps(key, i) {
    const E = S.edit;
    if (!E || E.type !== 'nps' || E.saving || !KEY_RE.test(key || '')) return;
    const list = ((E.cands[key] || {}).candidates) || [];
    const o = i == null ? null : list[i];
    if (i != null && !o) return;
    const pick = o ? { wkpl_nm: String(o.wkpl_nm || '').slice(0, 100), bzowr_rgst_no: String(o.bzowr_rgst_no || '').replace(/\D/g, '').slice(0, 10) || null, addr: String(o.addr || '').slice(0, 200) || null } : null;
    E.saving = true; E.error = null; render();
    try {
      await saveJSON('config/watchlist.json', wl => {
        wl = wl && typeof wl === 'object' ? wl : {};
        const cur = wl.current_company && wl.current_company.key === key ? wl.current_company : null;
        const entry = cur || (Array.isArray(wl.companies) ? wl.companies.find(c => c.key === key) : null);
        if (!entry) throw new Error('관심회사 목록에서 이 회사를 찾지 못했어요.');
        entry.nps = pick;
        return wl;
      }, '화면에서 편집: 국민연금 사업장 선택');
      if (pick) E.picks[key] = pick; else delete E.picks[key];
      toast(pick ? '사업장을 골랐어요. 다음 수집부터 반영돼요.' : '선택을 해제했어요.');
    } catch (e) { E.error = e.message; }
    E.saving = false;
    if (top().name === 'npsPick') render();
  }

  // 공고 자격요건 직접 붙여넣기 (사람인 API는 본문을 주지 않음, 페이지 자동 수집은 하지 않음)
  function findPosting(id) {
    const L = S.latest;
    const pool = L && L.postings ? (L.postings.open || []).concat(L.postings.closed || []) : [];
    let p = pool.find(x => String(x.id) === id);
    if (!p) S.details.forEach(st => { if (!p && st.summary) p = (st.summary.postings || []).find(x => String(x.id) === id); });
    return p || null;
  }
  function viewDetailEdit() {
    const E = S.edit;
    let h = backHeader('공고 자격요건');
    if (!E || E.type !== 'detail') return h + '<div class="sec"><p class="empty">편집할 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    const f = E.fields, p = E.posting || {};
    const url = safeUrl(p.url);
    h += `<section class="card"><span class="note">${esc(p.company_name || '')}</span><h2>${esc(p.title || '공고 ' + E.id)}</h2>
      ${url ? `<a class="textLink" href="${esc(url)}" target="_blank" rel="noopener noreferrer">사람인에서 공고 열기 ↗</a>` : ''}
      <p class="hint">공고의 자격요건·우대사항을 복사해 붙여 넣으세요. 여기 적은 글과 태그가 "자주 요구하는 역량" 집계에 더해져요.</p>
      ${fArea('자격요건', 'requirements', f.requirements, { rows: 6, max: 4000 })}
      ${fArea('우대사항', 'preferred', f.preferred, { rows: 4, max: 4000 })}
      ${fInput('역량 태그', 'skills', f.skills, { hint: '쉼표로 구분. 글에서 못 찾는 역량을 직접 적어요', ph: '예: 역량A, 역량B', max: 300 })}
    </section><section class="sec">${editStatus(E)}${saveBtn('saveDetail', E)}
      <span class="note">분석 반영은 1~2분 뒤예요.</span>
      ${E.exists ? `<button class="btnDanger" data-act="delDetail" ${E.saving ? 'disabled' : ''}>이 공고 자격요건 지우기</button>` : ''}</section>`;
    return h;
  }
  async function openDetailEdit(id) {
    id = String(id || '');
    if (!KEY_RE.test(id)) return;
    push({ name: 'detailEdit', id });
    S.edit = { type: 'detail', id, posting: findPosting(id), loading: true, fields: null, exists: false, error: null };
    render();
    try {
      const doc = await Data.postingDetails().catch(e => { if (/404|찾지/.test(e.message)) return null; throw e; });
      const row = doc && doc.postings && doc.postings[id];
      S.edit.exists = !!row;
      S.edit.fields = { requirements: (row && row.requirements) || '', preferred: (row && row.preferred) || '', skills: ((row && row.skills) || []).join(', ') };
      S.edit.loading = false;
    } catch (e) { S.edit.error = e.message; }
    if (top().name === 'detailEdit') render();
  }
  function markDetail(id, on) {
    S.detailIds = S.detailIds || new Set();
    if (on) S.detailIds.add(id); else S.detailIds.delete(id);
    const set = p => { if (p && String(p.id) === id) p.has_detail = on; };
    const L = S.latest;
    if (L && L.postings) (L.postings.open || []).concat(L.postings.closed || []).forEach(set);
    S.details.forEach(st => { if (st.summary) (st.summary.postings || []).forEach(set); });
  }
  async function saveDetail(remove) {
    const E = S.edit;
    if (!E || E.type !== 'detail' || E.saving) return;
    const f = E.fields || {};
    const requirements = String(f.requirements || '').trim().slice(0, 4000);
    const preferred = String(f.preferred || '').trim().slice(0, 4000);
    const skills = String(f.skills || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 20).map(x => x.slice(0, 40));
    if (!remove && !requirements && !preferred && !skills.length) { E.error = '자격요건·우대사항·태그 중 하나는 적어 주세요.'; render(); return; }
    if (remove && !window.confirm('이 공고의 자격요건 기록을 지울까요?')) return;
    const p = E.posting || {};
    E.saving = true; E.error = null; render();
    try {
      await saveJSON('data/notes/postings_detail.json', doc => {
        doc = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
        doc.postings = doc.postings && typeof doc.postings === 'object' && !Array.isArray(doc.postings) ? doc.postings : {};
        if (remove) delete doc.postings[E.id];
        else doc.postings[E.id] = { requirements, preferred, skills, saved_at: kstDateKey(), title: p.title || null, company_name: p.company_name || null };
        return doc;
      }, remove ? '화면에서 편집: 공고 자격요건 지우기' : '화면에서 편집: 공고 자격요건');
    } catch (e) { E.saving = false; E.error = e.message; render(); return; }
    markDetail(E.id, !remove);
    S.edit = null;
    scheduleRefresh();
    history.back();
    toast(remove ? '자격요건을 지웠어요.' : '자격요건을 저장했어요. 분석 반영은 1~2분 뒤예요.');
  }

  // 면접 노트
  function viewNoteEdit() {
    const E = S.edit;
    const c = E && companyByKey(E.key);
    let h = backHeader(c ? `${c.name} 노트` : '면접 준비 노트');
    if (!E || E.type !== 'note') return h + '<div class="sec"><p class="empty">편집할 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    const f = E.fields;
    h += `<section class="card">
      ${fArea('사업 요약', 'business_summary', f.business_summary, { rows: 4, ph: '주력 사업, 고객사, 최근 이슈' })}
      ${fArea('내 경험과 연결할 점', 'my_connections', f.my_connections, { rows: 4, hint: '한 줄에 하나씩' })}
      ${fArea('예상 질문', 'expected_questions', f.expected_questions, { rows: 4, hint: '한 줄에 하나씩' })}
      ${fArea('메모', 'memo', f.memo, { rows: 3 })}
    </section><section class="sec">${editStatus(E)}${saveBtn('saveNote', E)}</section>`;
    return h;
  }
  async function openNoteEdit(key) {
    if (!KEY_RE.test(key)) return;
    push({ name: 'noteEdit', key });
    S.edit = { type: 'note', key, loading: true, fields: null, error: null };
    render();
    try {
      const n = await Data.notes(key) || {};
      const lines = v => Array.isArray(v) ? v.join('\n') : (v || '');
      S.edit.fields = { business_summary: n.business_summary || '', my_connections: lines(n.my_connections), expected_questions: lines(n.expected_questions), memo: n.memo || '' };
      S.edit.loading = false;
    } catch (e) { S.edit.error = e.message; }
    if (top().name === 'noteEdit') render();
  }
  async function saveNote() {
    const E = S.edit;
    if (!E || E.saving) return;
    const f = E.fields, key = E.key;
    const toLines = v => String(v || '').split('\n').map(x => x.trim()).filter(Boolean).slice(0, 30);
    E.saving = true; E.error = null; render();
    let saved;
    try {
      saved = await saveJSON(`data/notes/${key}.json`, prev => ({
        ...(prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}),
        company_key: key, updated_at: kstDateKey(),
        business_summary: String(f.business_summary || '').trim(),
        my_connections: toLines(f.my_connections), expected_questions: toLines(f.expected_questions),
        memo: String(f.memo || '').trim(),
      }), '화면에서 편집: 면접 노트');
    } catch (e) { E.saving = false; E.error = e.message; render(); return; }
    const d = S.details.get(key);
    if (d) d.notes = saved;
    S.edit = null;
    history.back();
    toast('노트를 저장했어요.');
  }

  // 키워드·내 역량
  const KW_LISTS = [
    ['search', '검색 키워드', '사람인에서 이 말로 공고를 찾아요.'],
    ['skills', '내 역량', '공고의 요구 역량과 비교해 "내 경험 n/m"과 직무 적합도를 계산해요.'],
    ['exclude', '제외 키워드', '공고 제목·직무에 이 말이 있으면 화면과 분석에서 빼요(기록은 보관).'],
  ];
  function viewKeywords() {
    const E = S.edit;
    let h = backHeader('키워드·내 역량');
    if (!E || E.type !== 'kw') return h + '<div class="sec"><p class="empty">편집할 내용이 없어요.</p></div>';
    if (E.loading) return h + `<div class="sec">${E.error ? `<p class="msg err">${esc(E.error)}</p>` : '<p class="empty" role="status">불러오는 중이에요…</p>'}</div>`;
    const f = E.fields;
    for (const [list, title, help] of KW_LISTS) {
      const items = f[list];
      h += `<section class="card"><div class="secHd"><h2>${title}</h2><span class="note">${items.length}개</span></div>
        <span class="note">${help}</span>
        <div class="kws">${items.length ? items.map((t, i) => `<span class="kwchip">${esc(t)}<button data-act="kwDel" data-list="${list}" data-i="${i}" aria-label="${esc(t)} 빼기">×</button></span>`).join('') : '<span class="note">없음</span>'}</div>
        <div class="addRow"><input id="kw-in-${list}" data-kwlist="${list}" type="text" maxlength="60" placeholder="추가할 말 (쉼표로 여러 개)" autocomplete="off" aria-label="${title} 추가">
          <button class="btnLine" data-act="kwAdd" data-list="${list}">추가</button></div>
        ${list === 'search' ? `<span class="note">예상 사람인 호출: (검색어 ${items.length} + 관심회사 ${companies().length}) × 최대 ${E.maxPages}쪽 = 최대 ${(items.length + companies().length) * E.maxPages}회 / 하루 ${E.budget}회${(items.length + companies().length) * E.maxPages > E.budget ? ' — <b class="c-orange">예산을 넘으면 일부 검색어는 다음 날로 밀려요</b>' : ''}</span>` : ''}
      </section>`;
    }
    h += `<section class="sec">${editStatus(E)}${saveBtn('saveKeywords', E)}<span class="note">점수·일치 표시는 1~2분 뒤, 새 검색어의 공고는 다음 수집부터 반영돼요.</span></section>`;
    return h;
  }
  async function openKeywords() {
    push({ name: 'keywords' });
    S.edit = { type: 'kw', loading: true, fields: null, error: null, budget: 450, maxPages: 3 };
    render();
    try {
      const kw = await Data.config('keywords.json') || {};
      const arr = v => Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
      S.edit.fields = { search: arr(kw.search_keywords), skills: arr(kw.my_skills), exclude: arr(kw.exclude_keywords) };
      const sa = kw.saramin || {};
      S.edit.budget = Math.min(Number(sa.daily_budget) || 450, 500);
      S.edit.maxPages = Number(sa.max_pages_per_query) || 3;
      S.edit.loading = false;
    } catch (e) { S.edit.error = e.message; }
    if (top().name === 'keywords') render();
  }
  function kwAdd(list) {
    const E = S.edit;
    const input = document.getElementById(`kw-in-${list}`);
    if (!E || !input) return;
    const items = E.fields[list];
    const add = input.value.split(',').map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
    for (const t of add) {
      if (t.length > 30) { E.error = '한 항목은 30자까지 적을 수 있어요.'; continue; }
      if (items.length >= 40) { E.error = '항목은 40개까지예요.'; break; }
      if (!items.some(x => x.toLowerCase() === t.toLowerCase())) items.push(t);
    }
    render();
    const again = document.getElementById(`kw-in-${list}`);
    if (again) again.focus();
  }
  async function saveKeywords() {
    const E = S.edit;
    if (!E || E.saving) return;
    const f = E.fields;
    E.saving = true; E.error = null; render();
    try {
      await saveJSON('config/keywords.json', kw => {
        kw = kw && typeof kw === 'object' && !Array.isArray(kw) ? kw : {};
        kw.search_keywords = f.search.slice(); kw.my_skills = f.skills.slice(); kw.exclude_keywords = f.exclude.slice();
        return kw;
      }, '화면에서 편집: 키워드·내 역량');
    } catch (e) { E.saving = false; E.error = e.message; render(); return; }
    if (S.latest) Object.assign(S.latest, { search_keywords: f.search.slice(), my_skills: f.skills.slice(), exclude_keywords: f.exclude.slice() });
    S.edit = null;
    scheduleRefresh();
    history.back();
    toast('저장했어요. 일치 표시는 1~2분 뒤 갱신돼요.');
  }

  // 가중치 기본값 저장
  async function saveWeights(btn) {
    if (btn) btn.disabled = true;
    const w = { ...weights() };
    try {
      await saveJSON('config/scoring.json', sc => {
        sc = sc && typeof sc === 'object' && !Array.isArray(sc) ? sc : {};
        sc.weights = w;
        return sc;
      }, '화면에서 편집: 비교 가중치');
      if (S.latest) S.latest.weights = { ...w };
      scheduleRefresh();
      toast('기본 가중치로 저장했어요. 목록 점수는 1~2분 뒤 갱신돼요.');
    } catch (e) { toast(e.message); }
    if (btn) btn.disabled = false;
  }

  // 체크리스트 진행 상태(연달아 누르면 1.5초 뒤 한 번에 저장)
  const CHK_ORDER = ['아직 없음', '준비 중', '진행 중'];
  let chkTimer = null;
  function cycleChecklist(name) {
    if (S.mode !== 'live') { toast('샘플에서는 저장할 수 없어요.'); return; }
    const L = S.latest;
    if (!L) return;
    L.checklist = (L.checklist || []).map(x => typeof x === 'string' ? { name: x, status: '아직 없음' } : x);
    const item = L.checklist.find(x => x.name === name);
    if (!item) return;
    item.status = CHK_ORDER[(CHK_ORDER.indexOf(item.status) + 1) % CHK_ORDER.length];
    S.chkPending[name] = item.status;
    render();
    clearTimeout(chkTimer);
    chkTimer = setTimeout(async () => {
      const pending = S.chkPending; S.chkPending = {};
      try {
        await saveJSON('config/keywords.json', kw => {
          kw = kw && typeof kw === 'object' && !Array.isArray(kw) ? kw : {};
          kw.checklist_status = { ...(kw.checklist_status || {}), ...pending };
          return kw;
        }, '화면에서 편집: 체크리스트 상태');
        toast('진행 상태를 저장했어요.');
      } catch (e) { toast(e.message); }
    }, 1500);
  }

  // 설정 저장 뒤 재분석 결과가 올라오면 화면 데이터를 다시 받음(자동, 최대 5번)
  let refreshTimer = null;
  function scheduleRefresh() {
    S.cfgSavedAt = Date.now(); S.refreshTries = 0;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(tryRefresh, 60000);
  }
  async function tryRefresh() {
    if (S.mode !== 'live') return;
    S.refreshTries += 1;
    try {
      const L = await Data.latest();
      const gen = Date.parse(L && L.generated_at);
      if (L && gen >= S.cfgSavedAt - 5000) {
        S.latest = L; S.loadedAt = Date.now(); S.details.clear();
        if (!isFormView()) render();
        toast('바꾼 설정이 화면에 반영됐어요.');
        return;
      }
    } catch (e) { /* 다음에 다시 시도 */ }
    if (S.refreshTries < 5) refreshTimer = setTimeout(tryRefresh, 45000);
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
      case 'companyEdit': body = viewCompanyEdit(); break;
      case 'noteEdit': body = viewNoteEdit(); break;
      case 'keywords': body = viewKeywords(); break;
      case 'extEdit': body = viewExtEdit(); break;
      case 'npsPick': body = viewNpsPick(); break;
      case 'detailEdit': body = viewDetailEdit(); break;
      default: body = viewHome(); tab = 'home';
    }
    app.innerHTML = `<main class="screen${tab ? '' : ' noTab'}">${body}</main>${tab ? tabbar(tab) : ''}`;
    applySizes(app);
  }
  // CSP(style-src 'self') 때문에 HTML 안 style 속성 대신 여기서 크기를 넣음
  function applySizes(root) {
    root.querySelectorAll('[data-l]').forEach(el => { el.style.left = Math.max(0, Math.min(100, Number(el.dataset.l) || 0)) + '%'; });
    root.querySelectorAll('[data-w]').forEach(el => { el.style.width = Math.max(0, Math.min(100, Number(el.dataset.w) || 0)) + '%'; });
    root.querySelectorAll('[data-h]').forEach(el => { el.style.height = Math.max(0, Math.min(100, Number(el.dataset.h) || 0)) + '%'; });
    root.querySelectorAll('[data-cols]').forEach(el => { el.style.gridTemplateColumns = `repeat(${Number(el.dataset.cols) || 1}, minmax(0, 1fr))`; });
  }
  let toastTimer = null, toastAction = null;
  function toast(msg, action) {
    const t = document.getElementById('toast');
    t.textContent = '';
    const span = document.createElement('span'); span.textContent = msg; t.appendChild(span);
    toastAction = action || null;
    if (action) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = action.label; t.appendChild(b);
      t.classList.add('act');
    } else t.classList.remove('act');
    t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.classList.remove('show', 'act'); toastAction = null; }, action ? 6000 : 2600);
  }
  document.getElementById('toast').addEventListener('click', e => {
    if (!e.target.closest('button') || !toastAction) return;
    const a = toastAction; toastAction = null;
    document.getElementById('toast').classList.remove('show', 'act');
    a.run();
  });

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
  window.addEventListener('popstate', e => {
    const depth = e.state && typeof e.state.depth === 'number' ? e.state.depth : 0;
    if (depth < S.stack.length - 1) {
      S.stack = S.stack.slice(0, depth + 1);
      if (!isFormView()) S.edit = null;
      render();
      const y = top().scroll || 0; window.scrollTo(0, y);
    }
  });
  function goRoot() {
    const back = S.stack.length - 1;
    if (back > 0) history.go(-back); else render();
  }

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
    S.loading = true; S.error = null;
    if (!isFormView()) render();
    try {
      const L = await Data.latest();
      if (!L) throw new Error('data/latest.json이 아직 없어요. 데이터 저장소에서 첫 수집(Actions)이 끝나면 보여요.');
      if (!L.postings || !Array.isArray(L.postings.open)) throw new Error('요약 파일 형식이 예상과 달라요. 데이터 저장소의 분석 스크립트 버전을 확인해 주세요.');
      S.latest = L; S.loadedAt = Date.now(); S.details.clear();
    } catch (e) {
      S.error = e.message;
    } finally {
      S.loading = false;
      if (!isFormView()) render();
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
      case 'ctab': if (top().name === 'company') { top().ctab = el.dataset.tab; render(); window.scrollTo(0, 0); } break;
      case 'cfilter': S.cf.tier = el.dataset.tier; render(); break;
      case 'csort': S.cf.sort = el.dataset.sort; render(); break;
      case 'retryCompany': S.details.delete(el.dataset.key); render(); loadCompany(el.dataset.key); break;
      case 'ext': { const u = safeUrl(el.dataset.url); if (u) window.open(u, '_blank', 'noopener,noreferrer'); break; }
      case 'toPostings': S.pf.status = 'open'; S.pf.sort = el.dataset.sort || 'recent'; S.pf.watch = el.dataset.watch === '1'; S.pf.limit = 30; setTab('postings'); break;
      case 'chip': {
        const c = el.dataset.chip;
        if (c === 'open' || c === 'closed') S.pf.status = c; else S.pf[c] = !S.pf[c];
        S.pf.limit = 30; render(); if (c === 'closed' && top().name !== 'postings') setTab('postings');
        break;
      }
      case 'sort': { const order = ['recent', 'deadline', 'match']; S.pf.sort = order[(order.indexOf(S.pf.sort) + 1) % order.length]; refreshPostings(); break; }
      case 'more': S.pf.limit += 30; refreshPostings(); break;
      case 'mwin': S.mwin = el.dataset.win; render(); break;
      case 'addCompany': openCompanyEdit({}); break;
      case 'editCompany': openCompanyEdit({ key: el.dataset.key || null, current: el.dataset.current === '1' }); break;
      case 'saveCompany': saveCompany(); break;
      case 'removeCompany': removeCompany(); break;
      case 'editNote': openNoteEdit(el.dataset.key); break;
      case 'saveNote': saveNote(); break;
      case 'editExt': openExtEdit({ key: el.dataset.key || null, current: el.dataset.current === '1' }); break;
      case 'saveExt': saveExt(); break;
      case 'delExt': delExt(el.dataset.asof); break;
      case 'npsPick': openNpsPick(el.dataset.key || null); break;
      case 'npsChoose': chooseNps(el.dataset.key, el.dataset.i === '' ? null : Number(el.dataset.i)); break;
      case 'detailEdit': openDetailEdit(el.dataset.id); break;
      case 'saveDetail': saveDetail(false); break;
      case 'delDetail': saveDetail(true); break;
      case 'editKeywords': openKeywords(); break;
      case 'kwAdd': kwAdd(el.dataset.list); break;
      case 'kwDel': if (S.edit && S.edit.fields) { S.edit.fields[el.dataset.list].splice(Number(el.dataset.i), 1); render(); } break;
      case 'saveKeywords': saveKeywords(); break;
      case 'saveWeights': saveWeights(el); break;
      case 'chk': cycleChecklist(el.dataset.name); break;
      case 'seg':
        if (S.edit && S.edit.fields) {
          S.edit.fields[el.dataset.field] = el.dataset.value;
          el.parentElement.querySelectorAll('button').forEach(b => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
        }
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
    if (el.dataset.efield && S.edit && S.edit.fields) { S.edit.fields[el.dataset.efield] = el.value; return; }
    if (el.dataset.field && S.form) {
      S.form[el.dataset.field] = el.value;
      S.form.verified = false; S.form.msg = null;
      const sb = document.getElementById('saveBtn'); if (sb) sb.disabled = true;
      const m = document.getElementById('testMsg'); if (m) { m.hidden = true; m.textContent = ''; }
    }
  });
  app.addEventListener('keydown', e => {
    const el = e.target;
    if (e.key === 'Enter' && el.dataset && el.dataset.kwlist) { e.preventDefault(); kwAdd(el.dataset.kwlist); }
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

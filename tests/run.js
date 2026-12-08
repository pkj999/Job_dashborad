// 회귀 테스트: node tests/run.js [--shots 폴더]
// 가짜 데이터(sample/)만 사용. GitHub API는 page.route로 흉내 냄(실제 네트워크 호출 없음).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { start, ROOT } = require('./server');

const shotsIdx = process.argv.indexOf('--shots');
const SHOTS = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;
const results = [];
function check(name, ok, detail = '') { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ' — ' + detail : ''}`); }

const readSample = rel => fs.readFileSync(path.join(ROOT, 'sample', rel));
function contentsBody(buf, { big = false } = {}) {
  return JSON.stringify(big
    ? { type: 'file', encoding: 'none', content: '', size: buf.length, sha: 'x' }
    : { type: 'file', encoding: 'base64', content: buf.toString('base64'), size: buf.length, sha: 'x' });
}

async function newPage(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  // 외부 요청 감시(api.github.com 외 차단 확인)
  const external = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.origin !== base && u.hostname !== 'api.github.com') external.push(u.origin); });
  await page.goto(base + '/');
  return { ctx, page, errors, external };
}
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); } }

(async () => {
  const srv = await start();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();

  /* 1. 샘플 모드: 7화면 */
  {
    const { ctx, page, errors, external } = await newPage(browser, base);
    check('처음엔 연결 화면', await page.getByText('데이터 연결').isVisible());
    await shot(page, '0-connect');
    await page.getByRole('button', { name: '샘플 데이터로 둘러보기' }).click();
    await page.getByRole('heading', { name: '오늘의 레이더' }).waitFor();
    await page.getByText('채용 시즌 신호').waitFor();
    check('홈: 제목 보임', await page.locator('h1', { hasText: '오늘의 레이더' }).evaluate(el => el.getBoundingClientRect().height > 20));
    check('홈: 숫자 4칸', await page.locator('.stat').count() === 4);
    check('홈: 시즌 신호 표', await page.locator('table.sig tr').count() >= 1);
    check('홈: 시즌 신호 문장', (await page.locator('.card.dark .lead').innerText()).includes('다음 예상 시기'));
    check('홈: 마감 임박 D-day', await page.locator('.li .dd').first().innerText().then(t => /^D-\d+$/.test(t)));
    await shot(page, '1-home');

    await page.locator('.tab[data-tab="postings"]').click();
    await page.locator('#q').waitFor();
    const cnt0 = await page.locator('#plist .pcard').count();
    check('공고: 진행 중 목록', cnt0 > 0, String(cnt0));
    await page.locator('#q').fill('샘플회사C');
    await page.waitForTimeout(50);
    check('공고: 검색 후 포커스 유지', await page.evaluate(() => document.activeElement && document.activeElement.id === 'q'));
    check('공고: 검색 결과 줄어듦', (await page.locator('#plist .pcard').count()) < cnt0);
    await page.locator('#q').fill('');
    check('공고: 마감된 공고 구역', await page.getByText('사람인에서 내려가도 여기 남아요').first().isVisible());
    await shot(page, '2-postings');
    await page.getByRole('button', { name: /^마감됨/ }).click();
    check('공고: 마감됨 칩 → 게시 일수 표시', (await page.locator('.li .period').nth(1).innerText()).includes('일 게시'));
    await page.getByRole('button', { name: /^진행 중/ }).click();

    await page.locator('.tab[data-tab="companies"]').click();
    await page.getByText('비교 기준 · 현재 회사').waitFor();
    check('회사: 1지망·2지망·지켜보는 곳', await page.getByText(/1지망 · \d곳/).isVisible() && await page.getByText(/지켜보는 곳 · \d곳/).isVisible());
    check('회사: 표에 6곳', await page.locator('table.ct tr.crow').count() === 6);
    check('회사: 지표 충실도 표시', /^\d\/5$/.test((await page.locator('tr.crow[data-key="s6"] .cov').innerText()).trim()));
    check('회사: 국민연금 비교 표시(N)', await page.locator('tr.crow[data-key="s5"] sup').count() > 0);
    await shot(page, '3-companies');
    await page.locator('th button[data-sort="commute"]').click();
    check('회사: 열 눌러 정렬', (await page.locator('tr.crow').first().getAttribute('data-key')) === 's1' && (await page.locator('th.on').innerText()).includes('통근'));
    await page.locator('th button[data-sort="score"]').click();
    await page.locator('[data-act="cfilter"][data-tier="watch"]').click();
    check('회사: 구분 필터', await page.locator('tr.crow').count() === 2);
    await page.locator('[data-act="cfilter"][data-tier="all"]').click();

    await page.locator('.crow').first().click();
    await page.locator('.ctabs').waitFor();
    await page.locator('.links4').waitFor();
    check('회사 카드: 개요 탭 기본', (await page.locator('.ctabs button.on').innerText()) === '개요');
    check('회사 카드: 점수 구성 막대(CSP 안전 방식)', await page.locator('.ib .trk i').first().evaluate(el => /%$/.test(el.style.left) && /%$/.test(el.style.width)));
    check('회사 카드: 바로가기 4개', await page.locator('.links4 .linkBtn').count() === 4);
    check('회사 카드: 주소 없으면 등록 버튼', await page.locator('.links4 button.linkBtn', { hasText: '잡플래닛' }).count() === 1);
    await shot(page, '4-company');
    await page.locator('[data-act="ctab"][data-tab="metrics"]').click();
    const mt = await page.locator('table.mt').innerText();
    check('회사 카드: 지표 탭(출처별 표)', mt.includes('DART') && mt.includes('국민연금') && mt.includes('연 퇴사율'));
    await shot(page, '4-company-metrics');
    await page.locator('[data-act="ctab"][data-tab="hiring"]').click();
    check('회사 카드: 24칸', await page.locator('.months i').count() === 24);
    check('회사 카드: 내 경험 n/m', await page.getByText(/내 경험 \d+\/\d+/).isVisible());
    await page.locator('[data-act="ctab"][data-tab="notes"]').click();
    check('회사 카드: 노트 표시', await page.getByText('샘플 사업 요약입니다.').isVisible());
    check('회사 카드: 탭은 주소에 안 남김', !page.url().includes('?') && !page.url().includes('#'));
    await page.locator('[data-act="ctab"][data-tab="overview"]').click();
    check('회사 카드: 주소에 회사 정보 없음', !page.url().includes('?') && !page.url().includes('#'), page.url());
    await page.goBack();
    await page.getByText('비교 기준 · 현재 회사').waitFor();
    check('뒤로 가기 → 관심회사', true);

    await page.getByRole('button', { name: '비교' }).click();
    await page.getByRole('heading', { name: '회사 비교' }).waitFor();
    const before = await page.locator('#cmpScores b').first().innerText();
    await page.locator('input[data-axis="salary"]').fill('0');
    await page.locator('input[data-axis="commute"]').fill('50');
    const after = await page.locator('#cmpScores b').first().innerText();
    check('비교: 가중치 바꾸면 점수 재계산', before !== after, `${before} → ${after}`);
    await page.locator('input[data-axis="salary"]').fill('30');
    await page.locator('input[data-axis="commute"]').fill('10');
    await shot(page, '5-compare');
    await page.goBack();

    await page.locator('.tab[data-tab="trends"]').click();
    await page.getByRole('heading', { name: '시장 분석' }).waitFor();
    check('분석: 1년 = 12칸', await page.locator('.cols .col').count() === 12);
    check('분석: 요구 역량 증감 표', (await page.locator('table.trend').innerText()).includes('늘어난 역량') && await page.locator('table.trend tbody tr:not(.sep)').count() > 0);
    check('분석: 지역 분포(집 지역 표시)', await page.getByText('샘플시도A · 집').isVisible());
    await shot(page, '6-trends');
    await page.getByRole('button', { name: '3개월' }).click();
    check('분석: 3개월 = 3칸', await page.locator('.cols .col').count() === 3);
    check('분석: 지역 분포도 기간 따라 바뀜', (await page.locator('.hb .mine', { hasText: '집' }).count()) === 1);
    await page.getByRole('button', { name: '1년' }).click();

    await page.locator('.tab[data-tab="home"]').click();
    await page.locator('.iconBtn[aria-label="설정"]').click();
    await page.getByText('수집 상태').waitFor();
    check('설정: 수집 상태·뉴스 준비 중', await page.getByText('준비 중').isVisible());
    await shot(page, '7-settings');

    // 샘플 모드: 편집 화면은 열리지만 저장은 거부
    await page.goBack();
    await page.locator('.tab[data-tab="companies"]').click();
    await page.locator('.crow').first().click();
    await page.getByRole('button', { name: '편집' }).first().click();
    await page.locator('[data-efield="name"]').waitFor();
    check('샘플: 회사 편집 화면에 현재 값', (await page.inputValue('[data-efield="name"]')).startsWith('샘플회사'));
    await shot(page, '9-company-edit');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('.msg.err').waitFor();
    check('샘플: 저장 거부 안내', (await page.locator('.msg.err').innerText()).includes('샘플에서는 저장할 수 없어요'));
    await page.goBack();
    await page.locator('.ctabs').waitFor();
    check('샘플: 편집에서 뒤로 → 회사 카드', true);

    check('샘플: 콘솔 오류·CSP 위반 없음', errors.length === 0, errors.join(' | '));
    check('샘플: 외부 요청 없음', external.length === 0, [...new Set(external)].join(', '));
    await ctx.close();
  }

  /* 2. 연결 모드(가짜 GitHub API) */
  {
    const { ctx, page, errors } = await newPage(browser, base);
    const seen = [];
    let mode = 'ok';
    const exp = '2099-01-01 00:00:00 UTC';
    await page.route('https://api.github.com/**', async route => {
      const req = route.request();
      const u = new URL(req.url());
      seen.push({ method: req.method(), path: u.pathname, accept: req.headers()['accept'], auth: req.headers()['authorization'] });
      const headers = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'github-authentication-token-expiration', 'github-authentication-token-expiration': mode === 'soon' ? soonExp : exp, 'content-type': 'application/json' };
      if (mode === '401') return route.fulfill({ status: 401, headers, body: '{"message":"Bad credentials"}' });
      const m = u.pathname.match(/^\/repos\/fake-owner\/fake-data\/contents\/?(.*)$/);
      if (!m) return route.fulfill({ status: 404, headers, body: '{}' });
      const p = decodeURIComponent(m[1]);
      if (p === '') return route.fulfill({ status: 200, headers, body: '[]' });
      const map = { 'data/latest.json': 'latest.json' };
      let rel = map[p] || (p.startsWith('data/summary/') ? 'summary/' + p.slice(13) : p.startsWith('data/notes/') ? 'notes/' + p.slice(11) : null);
      if (!rel || !fs.existsSync(path.join(ROOT, 'sample', rel))) return route.fulfill({ status: 404, headers, body: '{}' });
      const buf = readSample(rel);
      if (p === 'data/latest.json' && mode === 'big') {
        if ((req.headers()['accept'] || '').includes('raw')) return route.fulfill({ status: 200, headers: { ...headers, 'content-type': 'application/octet-stream' }, body: buf });
        return route.fulfill({ status: 200, headers, body: contentsBody(buf, { big: true }) });
      }
      return route.fulfill({ status: 200, headers, body: contentsBody(buf) });
    });
    const soonDate = new Date(Date.now() + 5 * 86400000);
    const soonExp = soonDate.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';

    await page.fill('#f-owner', 'fake-owner');
    await page.fill('#f-repo', 'fake-data');
    await page.fill('#f-token', 'github_pat_FAKE');
    check('연결: 테스트 전 저장 비활성', await page.locator('#saveBtn').isDisabled());
    mode = '401';
    await page.getByRole('button', { name: '연결 테스트' }).click();
    await page.locator('#testMsg.err').waitFor();
    check('연결: 401 안내', (await page.locator('#testMsg').innerText()).includes('토큰이 만료됐거나'));
    mode = 'ok';
    await page.getByRole('button', { name: '연결 테스트' }).click();
    await page.locator('#testMsg.ok').waitFor();
    check('연결: 성공 후 저장 활성', await page.locator('#saveBtn').isEnabled());
    await page.locator('#saveBtn').click();
    await page.getByText('채용 시즌 신호').waitFor();
    check('연결: 저장 후 홈 데이터 표시', await page.locator('.stat .v').first().innerText() !== '');
    check('연결: GET 요청만 사용', seen.every(s => s.method === 'GET'));
    check('연결: Bearer 토큰 헤더', seen.every(s => s.auth === 'Bearer github_pat_FAKE'));
    const ls = await page.evaluate(() => Object.keys(localStorage));
    check('연결: localStorage에는 radar.* 키만', ls.every(k => k.startsWith('radar.')), ls.join(','));
    const lsVals = await page.evaluate(() => Object.values(localStorage).join(' '));
    check('연결: 기기에 데이터 캐시 없음', !lsVals.includes('샘플회사'));

    // 회사 카드(요약·노트 읽기)
    await page.locator('.tab[data-tab="companies"]').click();
    await page.locator('.crow').first().click();
    await page.locator('[data-act="ctab"][data-tab="notes"]').click();
    await page.getByText('샘플 사업 요약입니다.').waitFor();
    check('연결: 회사 카드 요약·노트 읽기', seen.some(s => s.path.endsWith('/data/summary/s1.json')) && seen.some(s => s.path.endsWith('/data/notes/s1.json')));
    await page.goBack();

    // 1MB 초과 → raw로 다시 받기
    mode = 'big';
    await page.locator('.tab[data-tab="home"]').click();
    await page.locator('.iconBtn[aria-label="설정"]').click();
    await page.getByRole('button', { name: '지금 다시 불러오기' }).click();
    await page.waitForTimeout(300);
    check('연결: 1MB 초과 파일은 raw로 다시 요청', seen.some(s => s.path.endsWith('/data/latest.json') && (s.accept || '').includes('raw')));
    check('연결: raw로 받은 뒤에도 정상', !(await page.locator('.banner.err').count()));

    // 만료 임박 알림
    mode = 'soon';
    await page.getByRole('button', { name: '지금 다시 불러오기' }).click();
    await page.waitForTimeout(300);
    check('연결: 토큰 만료 14일 전 알림(설정)', await page.locator('.expBox.warn').isVisible());
    await page.goBack();
    check('연결: 토큰 만료 알림(홈 배너)', await page.locator('.banner.warn').isVisible());
    await shot(page, '8-live-token-warn');

    // 연결 해제
    await page.locator('.iconBtn[aria-label="설정"]').click();
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '연결 해제 + 이 기기 데이터 지우기' }).click();
    await page.getByText('연결 안 됨').waitFor();
    const left = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('radar.')));
    check('연결 해제: 토큰·만료일 모두 삭제', left.length === 0, left.join(','));
    check('연결 해제: 입력칸 비어 있음', (await page.inputValue('#f-token')) === '');
    check('연결: 콘솔 오류 없음', errors.filter(e => !e.includes('401')).length === 0, errors.join(' | '));
    await ctx.close();
  }

  /* 3. 화면에서 편집(가짜 GitHub API, 메모리 파일 저장소) */
  {
    const { ctx, page, errors } = await newPage(browser, base);
    const files = new Map();      // 경로 → { text, sha }
    const load = (p, rel) => files.set(p, { text: readSample(rel).toString('utf8'), sha: 'v0' });
    load('data/latest.json', 'latest.json');
    for (const f of fs.readdirSync(path.join(ROOT, 'sample/summary'))) load('data/summary/' + f, 'summary/' + f);
    for (const f of fs.readdirSync(path.join(ROOT, 'sample/notes'))) load('data/notes/' + f, 'notes/' + f);
    for (const f of fs.readdirSync(path.join(ROOT, 'sample/config'))) load('config/' + f, 'config/' + f);
    load('data/nps_candidates.json', 'nps_candidates.json');
    const puts = [];
    let conflictOnce = false, forbid = false, ver = 0;
    await page.route('https://api.github.com/**', async route => {
      const req = route.request();
      const u = new URL(req.url());
      const headers = { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'github-authentication-token-expiration': '2099-01-01 00:00:00 UTC', 'access-control-expose-headers': 'github-authentication-token-expiration' };
      const m = u.pathname.match(/^\/repos\/fake-owner\/fake-data\/contents\/?(.*)$/);
      if (!m) return route.fulfill({ status: 404, headers, body: '{}' });
      const p = decodeURIComponent(m[1]);
      if (req.method() === 'PUT') {
        const body = JSON.parse(req.postData());
        if (forbid) return route.fulfill({ status: 403, headers, body: '{"message":"Resource not accessible"}' });
        const cur = files.get(p);
        if (conflictOnce) { conflictOnce = false; if (cur) cur.sha = 'other' + (++ver); return route.fulfill({ status: 409, headers, body: '{"message":"conflict"}' }); }
        if (cur && body.sha !== cur.sha) return route.fulfill({ status: 409, headers, body: '{"message":"sha mismatch"}' });
        if (!cur && body.sha) return route.fulfill({ status: 422, headers, body: '{}' });
        const text = Buffer.from(body.content, 'base64').toString('utf8');
        files.set(p, { text, sha: 'v' + (++ver) });
        puts.push({ path: p, message: body.message, branch: body.branch, data: JSON.parse(text) });
        return route.fulfill({ status: cur ? 200 : 201, headers, body: '{}' });
      }
      if (p === '') return route.fulfill({ status: 200, headers, body: '[]' });
      const f = files.get(p);
      if (!f) return route.fulfill({ status: 404, headers, body: '{}' });
      const buf = Buffer.from(f.text, 'utf8');
      return route.fulfill({ status: 200, headers, body: JSON.stringify({ type: 'file', encoding: 'base64', content: buf.toString('base64'), size: buf.length, sha: f.sha }) });
    });
    const cfgOf = name => JSON.parse(files.get('config/' + name).text);

    await page.fill('#f-owner', 'fake-owner');
    await page.fill('#f-repo', 'fake-data');
    await page.fill('#f-token', 'github_pat_FAKE');
    await page.getByRole('button', { name: '연결 테스트' }).click();
    await page.locator('#testMsg.ok').waitFor();
    await page.locator('#saveBtn').click();
    await page.getByText('채용 시즌 신호').waitFor();

    // 관심회사 추가
    await page.locator('.tab[data-tab="companies"]').click();
    const n0 = await page.locator('.crow').count();
    await page.locator('[data-act="addCompany"]').click();
    await page.locator('[data-efield="name"]').waitFor();
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('편집: 이름 없으면 저장 안 함', (await page.locator('.msg.err').innerText()).includes('회사 이름') && puts.length === 0);
    await page.fill('[data-efield="name"]', '테스트회사Z');
    await page.getByRole('button', { name: '2지망' }).click();
    await page.fill('[data-efield="commute"]', '4o');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('편집: 통근 숫자 검사', (await page.locator('.msg.err').innerText()).includes('숫자'));
    await page.fill('[data-efield="commute"]', '40');
    await page.fill('[data-efield="saramin_company_url"]', 'https://evil.example.com/x');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('편집: 사람인 주소만 허용', (await page.locator('.msg.err').innerText()).includes('saramin'));
    await page.fill('[data-efield="saramin_company_url"]', '');
    conflictOnce = true;   // 저장 도중 다른 곳에서 바뀐 상황 → 다시 읽고 재시도
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.getByText('비교 기준 · 현재 회사').waitFor();
    const wl1 = cfgOf('watchlist.json');
    const added = wl1.companies.find(c => c.name === '테스트회사Z');
    check('편집: 추가 → watchlist에 기록', !!added && added.tier === 2 && added.commute_minutes === 40, JSON.stringify(added));
    check('편집: 409 충돌 후 재시도로 저장', puts.length === 1);
    check('편집: 새 key는 겹치지 않음', added && /^[A-Za-z0-9_-]+$/.test(added.key) && wl1.companies.filter(c => c.key === added.key).length === 1);
    check('편집: 기존 회사 유지', wl1.companies.length === JSON.parse(readSample('config/watchlist.json')).companies.length + 1);
    check('편집: 화면에 바로 추가', (await page.locator('.crow').count()) === n0 + 1);
    check('편집: 커밋 메시지에 회사명 없음', puts.every(x => !x.message.includes('테스트회사Z') && x.message.startsWith('화면에서 편집')));
    check('편집: main 브랜치에 저장', puts.every(x => x.branch === 'main'));

    // 기존 회사 수정
    const firstKey = 's1';   // 샘플 노트가 있는 회사
    await page.locator('.crow[data-key="s1"]').click();
    await page.locator('.ctabs').waitFor();
    await page.getByRole('button', { name: '편집' }).first().click();
    await page.locator('[data-efield="region"]').waitFor();
    await page.fill('[data-efield="region"]', '테스트지역');
    await page.fill('[data-efield="aliases"]', '별칭1, 별칭2');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('.ctabs').waitFor();
    const edited = cfgOf('watchlist.json').companies.find(c => c.key === firstKey);
    check('편집: 수정 → 지역·다른 이름 기록', edited && edited.region === '테스트지역' && edited.aliases.join('|') === '별칭1|별칭2', JSON.stringify(edited));

    // 노트 저장
    await page.locator('[data-act="ctab"][data-tab="notes"]').click();
    await page.locator('[data-act="editNote"]').click();
    await page.locator('[data-efield="expected_questions"]').waitFor();
    await page.fill('[data-efield="expected_questions"]', '질문 하나\n\n질문 둘');
    await shot(page, '10-note-edit');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('[data-act="editNote"]').waitFor();
    check('편집: 저장한 노트가 카드에 바로 보임', await page.locator('li', { hasText: '질문 둘' }).count() > 0 || await page.getByText('질문 둘').isVisible());
    const note = JSON.parse(files.get(`data/notes/${firstKey}.json`).text);
    check('편집: 노트 저장(빈 줄 제외)', note.expected_questions.join('|') === '질문 하나|질문 둘' && note.business_summary === '샘플 사업 요약입니다.', JSON.stringify(note));
    await page.goBack();

    // 관심회사 빼기 + 되돌리기
    await page.getByText('비교 기준 · 현재 회사').waitFor();
    const n1 = await page.locator('.crow').count();
    await page.locator('.crow', { hasText: '테스트회사Z' }).click();
    await page.getByRole('button', { name: '편집' }).first().click();
    await page.getByRole('button', { name: '관심회사에서 빼기' }).click();
    await page.getByText('비교 기준 · 현재 회사').waitFor();
    check('편집: 빼기 → watchlist에서 삭제', !cfgOf('watchlist.json').companies.some(c => c.name === '테스트회사Z'));
    check('편집: 빼기 → 목록 화면으로', (await page.locator('.crow').count()) === n1 - 1);
    await page.locator('#toast button').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('되돌렸어요'));
    check('편집: 되돌리기 → 다시 기록', cfgOf('watchlist.json').companies.some(c => c.name === '테스트회사Z'));
    check('편집: 되돌리기 → 화면에도 복구', (await page.locator('.crow').count()) === n1);

    // 키워드
    await page.locator('.tab[data-tab="trends"]').click();
    await page.getByRole('button', { name: '키워드·내 역량 편집 →' }).click();
    await page.locator('#kw-in-skills').waitFor();
    await page.fill('#kw-in-skills', '새역량A, 새역량B');
    await page.keyboard.press('Enter');
    await page.fill('#kw-in-exclude', '제외말');
    await page.locator('[data-act="kwAdd"][data-list="exclude"]').click();
    await page.locator('[data-act="kwDel"][data-list="search"]').first().click();
    await shot(page, '11-keywords');
    const searchBefore = JSON.parse(readSample('config/keywords.json')).search_keywords;
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.getByRole('heading', { name: '시장 분석' }).waitFor();
    const kw = cfgOf('keywords.json');
    check('편집: 내 역량 추가', kw.my_skills.includes('새역량A') && kw.my_skills.includes('새역량B'));
    check('편집: 제외 키워드 추가', kw.exclude_keywords.includes('제외말'));
    check('편집: 검색어 빼기', kw.search_keywords.length === searchBefore.length - 1 && !kw.search_keywords.includes(searchBefore[0]));
    check('편집: 다른 설정은 유지', JSON.stringify(kw.saramin) === JSON.stringify(JSON.parse(readSample('config/keywords.json')).saramin));

    // 체크리스트 상태
    const chk = page.locator('.chkBtn').first();
    const chkName = await chk.getAttribute('data-name');
    await chk.click();
    check('편집: 체크리스트 누르면 바뀜', (await page.locator('.chkBtn').first().locator('em').innerText()) === '준비 중');
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('진행 상태'), null, { timeout: 5000 });
    check('편집: 체크리스트 상태 저장', cfgOf('keywords.json').checklist_status[chkName] === '준비 중');
    check('편집: 체크리스트 저장 때 역량 유지', cfgOf('keywords.json').my_skills.includes('새역량A'));

    // 가중치 기본값
    await page.locator('.tab[data-tab="companies"]').click();
    await page.getByRole('button', { name: '비교' }).click();
    await page.locator('input[data-axis="commute"]').fill('40');
    await page.getByRole('button', { name: '이 가중치를 기본값으로 저장' }).click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('기본 가중치'));
    const sc = cfgOf('scoring.json');
    check('편집: 가중치 저장', sc.weights.commute === 40 && sc.home_region === JSON.parse(readSample('config/scoring.json')).home_region);
    await page.goBack();

    // 외부 지표: 비상장사(s4)에 새 달 기록 추가 → 지우기
    await page.locator('.tab[data-tab="companies"]').click();
    await page.locator('.crow[data-key="s4"]').click();
    await page.locator('.ctabs').waitFor();
    await page.locator('[data-act="ctab"][data-tab="metrics"]').click();
    await page.locator('[data-act="editExt"]').click();
    await page.locator('[data-efield="as_of"]').waitFor();
    check('외부 지표: 지난 값 미리 채움', (await page.inputValue('[data-efield="employees"]')) === '140');
    check('외부 지표: 기록 표', await page.locator('table.dt tbody tr').count() === 2);
    await shot(page, '12-ext-edit');
    await page.fill('[data-efield="as_of"]', '2026-13');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('외부 지표: 연월 검사', (await page.locator('.msg.err').innerText()).includes('연월'));
    await page.fill('[data-efield="as_of"]', '2026-12');
    await page.fill('[data-efield="salary_man"]', '460000');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('외부 지표: 연봉 단위 검사', (await page.locator('.msg.err').innerText()).includes('만원'));
    await page.fill('[data-efield="salary_man"]', '4,600');
    await page.fill('[data-efield="leaves_12m"]', '28');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('table.mt').waitFor();
    const ex = cfgOf('external_metrics.json').companies.s4;
    const dec = ex.find(r => r.as_of === '2026-12');
    check('외부 지표: 새 달 기록 추가(기존 유지)', ex.length === 3 && dec && dec.avg_salary_won === 46000000 && dec.leaves_12m === 28 && dec.employees === 140, JSON.stringify(dec));
    check('외부 지표: 카드에 바로 반영', (await page.locator('table.mt').innerText()).includes('20%'));
    await page.locator('[data-act="editExt"]').click();
    await page.locator('table.dt').waitFor();
    page.once('dialog', d => d.accept());
    await page.locator('[data-act="delExt"][data-asof="2026-08"]').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('기록을 지웠어요'));
    check('외부 지표: 기록 지우기', cfgOf('external_metrics.json').companies.s4.length === 2 && await page.locator('table.dt tbody tr').count() === 2);
    await page.goBack();
    await page.locator('table.mt').waitFor();
    await page.locator('[data-act="ctab"][data-tab="overview"]').click();
    await page.locator('.links4').waitFor();

    // 잡플래닛 주소 등록
    await page.locator('.links4 button.linkBtn', { hasText: '잡플래닛' }).click();
    await page.locator('[data-efield="jobplanet_url"]').waitFor();
    await page.fill('[data-efield="jobplanet_url"]', 'https://jobplanet.evil.com/x');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('바로가기: 잡플래닛 주소 검사', (await page.locator('.msg.err').innerText()).includes('jobplanet'));
    await page.fill('[data-efield="jobplanet_url"]', 'https://www.jobplanet.co.kr/companies/0/info');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('.links4').waitFor();
    check('바로가기: 잡플래닛 주소 저장', cfgOf('watchlist.json').companies.find(c => c.key === 's4').jobplanet_url === 'https://www.jobplanet.co.kr/companies/0/info');
    check('바로가기: 저장 후 링크로 바뀜', await page.locator('.links4 a.linkBtn', { hasText: '잡플래닛' }).getAttribute('href') === 'https://www.jobplanet.co.kr/companies/0/info');
    await page.goBack();

    // 국민연금: 출처 표시·상한 경고 (s5 = 자동 수집 + 상한)
    await page.locator('.tab[data-tab="companies"]').click();
    await page.locator('.crow[data-key="s5"]').click();
    await page.locator('.facts4').waitFor();
    const f4 = await page.locator('.facts4').innerText();
    check('국민연금: 개요에 "국민연금 추정" 출처', f4.includes('국민연금 추정'));
    check('국민연금: 상한이면 "실제보다 낮을 수 있음"', f4.includes('실제보다 낮을 수 있음'));
    await page.locator('[data-act="ctab"][data-tab="metrics"]').click();
    await page.locator('table.mt').waitFor();
    const mtx = await page.locator('table.mt').innerText();
    check('국민연금: 지표 탭 자동 수집·상한 안내', mtx.includes('자동 수집') && mtx.includes('기준소득월액 상한') && mtx.includes('샘플사업장E'));
    await shot(page, '13-nps-metrics');
    await page.goBack();
    check('국민연금: 관심회사 표 상한 표시(↓)', await page.locator('tr.crow[data-key="s5"] .ceilMk').count() === 1);

    // 국민연금: 애매한 사업장 후보에서 고르기 (s4)
    await page.locator('.crow[data-key="s4"]').click();
    await page.locator('.ctabs').waitFor();
    await page.locator('[data-act="ctab"][data-tab="metrics"]').click();
    await page.locator('[data-act="npsPick"]').click();
    await page.locator('.li.npsC').first().waitFor();
    check('사업장 선택: 후보 3곳(탈퇴 표시)', await page.locator('.li.npsC').count() === 3 && (await page.locator('.li.npsC').nth(2).innerText()).includes('탈퇴'));
    await shot(page, '14-nps-pick');
    const nBefore = cfgOf('watchlist.json').companies.length;
    await page.locator('.li.npsC').nth(1).getByRole('button', { name: '이 사업장으로' }).click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('사업장을 골랐어요'));
    const s4nps = cfgOf('watchlist.json').companies.find(c => c.key === 's4').nps;
    check('사업장 선택: watchlist의 nps 칸에 저장', s4nps && s4nps.wkpl_nm === '샘플사업장D 2공장' && s4nps.bzowr_rgst_no === '999997', JSON.stringify(s4nps));
    check('사업장 선택: 다른 회사 유지', cfgOf('watchlist.json').companies.length === nBefore);
    check('사업장 선택: 선택됨 표시', await page.locator('.li.npsC').nth(1).getByRole('button', { name: '선택됨' }).isDisabled());
    await page.goBack();
    await page.locator('table.mt').waitFor();
    await page.goBack();

    // 사업자등록번호 검사·저장
    await page.locator('.crow[data-key="s4"]').click();
    await page.locator('[data-act="editCompany"][data-key="s4"]').first().click();
    await page.locator('[data-efield="business_no"]').waitFor();
    await page.fill('[data-efield="business_no"]', '12-34');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('사업자번호: 자릿수 검사', (await page.locator('.msg.err').innerText()).includes('10자리'));
    await page.fill('[data-efield="business_no"]', '999-99-00001');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('.ctabs').waitFor();
    check('사업자번호: 숫자만 저장', cfgOf('watchlist.json').companies.find(c => c.key === 's4').business_no === '9999900001');
    check('사업자번호: 고른 사업장 유지', !!cfgOf('watchlist.json').companies.find(c => c.key === 's4').nps);
    await page.goBack();

    // 공고 자격요건 붙여넣기
    await page.locator('.tab[data-tab="postings"]').click();
    await page.locator('#plist .pcard').first().waitFor();
    check('자격요건: 샘플 저장분 ✓ 표시', await page.locator('#plist [data-act="detailEdit"].on').count() >= 1);
    const target = page.locator('#plist [data-act="detailEdit"]:not(.on)').first();
    const pid = await target.getAttribute('data-id');
    await target.click();
    await page.locator('[data-efield="requirements"]').waitFor();
    await page.getByRole('button', { name: '저장', exact: true }).click();
    check('자격요건: 빈 값은 저장 안 함', (await page.locator('.msg.err').innerText()).includes('하나는'));
    await page.fill('[data-efield="requirements"]', '가짜자격 3년 이상');
    await page.fill('[data-efield="skills"]', '가짜태그A, 가짜태그B');
    await shot(page, '15-detail-edit');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('#plist').waitFor();
    const det = JSON.parse(files.get('data/notes/postings_detail.json').text).postings;
    check('자격요건: postings_detail.json에 저장', det[pid] && det[pid].requirements === '가짜자격 3년 이상' && det[pid].skills.join('|') === '가짜태그A|가짜태그B', JSON.stringify(det[pid]));
    check('자격요건: 기존 기록 유지', Object.keys(det).length === Object.keys(JSON.parse(readSample('notes/postings_detail.json')).postings).length + 1);
    check('자격요건: 저장 후 ✓ 표시', await page.locator(`#plist [data-act="detailEdit"][data-id="${pid}"]`).first().evaluate(el => el.classList.contains('on')));
    await page.locator(`#plist [data-act="detailEdit"][data-id="${pid}"]`).first().click();
    await page.locator('[data-act="delDetail"]').waitFor();
    check('자격요건: 다시 열면 저장 내용', (await page.inputValue('[data-efield="requirements"]')) === '가짜자격 3년 이상');
    page.once('dialog', d => d.accept());
    await page.locator('[data-act="delDetail"]').click();
    await page.locator('#plist').waitFor();
    check('자격요건: 지우기', !JSON.parse(files.get('data/notes/postings_detail.json').text).postings[pid]);

    // 시장 분석 학력·설정 수집 상태
    await page.locator('.tab[data-tab="trends"]').click();
    check('시장: 요구 학력 분포', await page.getByRole('heading', { name: '요구 학력 분포' }).isVisible());
    await page.locator('.tab[data-tab="home"]').click();
    await page.locator('.iconBtn[data-view="settings"]').click();
    await page.getByText('국민연금 사업장').waitFor();
    check('설정: 국민연금 수집 상태·사업장 선택 안내', (await page.locator('.srow', { hasText: '국민연금 사업장' }).innerText()).includes('사업장 선택 1곳'));
    await page.goBack();
    await page.locator('.tab[data-tab="companies"]').click();

    // 권한 없는 토큰
    forbid = true;
    await page.locator('[data-act="editCompany"][data-current="1"]').click();
    await page.locator('[data-efield="name"]').waitFor();
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.locator('.msg.err').waitFor();
    check('편집: 쓰기 권한 없으면 안내', (await page.locator('.msg.err').innerText()).includes('Read and write'));
    forbid = false;

    check('편집: 허용된 파일에만 PUT', puts.every(x => /^config\/(watchlist|keywords|scoring|external_metrics)\.json$|^data\/notes\/[A-Za-z0-9_-]+\.json$/.test(x.path)));
    check('편집: 콘솔 오류 없음', errors.filter(e => !/status of 40[349]/.test(e)).length === 0, errors.join(' | '));
    await ctx.close();
  }

  /* 4. 다른 앱 데이터는 지우지 않음 */
  {
    const { ctx, page } = await newPage(browser, base);
    await page.evaluate(() => { localStorage.setItem('other-app-key', 'keep'); localStorage.setItem('radar.conn.v1', JSON.stringify({ owner: 'a', repo: 'b', token: 'c' })); });
    await page.reload();
    await page.route('https://api.github.com/**', r => r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    await page.locator('.iconBtn[aria-label="설정"]').click();
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: '연결 해제 + 이 기기 데이터 지우기' }).click();
    check('연결 해제: 같은 출처 다른 앱 키는 유지', (await page.evaluate(() => localStorage.getItem('other-app-key'))) === 'keep');
    await ctx.close();
  }

  await browser.close();
  srv.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

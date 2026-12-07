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
    check('홈: 숫자 3칸', await page.locator('.stat').count() === 3);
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
    const w = await page.locator('.bar > i').first().evaluate(el => el.style.width);
    check('회사: 점수 막대 너비 적용(CSP 안전 방식)', /%$/.test(w) && w !== '0%', w);
    await shot(page, '3-companies');

    await page.locator('.crow').first().click();
    await page.getByText('공고 이력 · 최근 24개월').waitFor();
    check('회사 카드: 24칸', await page.locator('.months i').count() === 24);
    check('회사 카드: 내 경험 n/m', await page.getByText(/내 경험 \d+\/\d+/).isVisible());
    check('회사 카드: 노트 표시', await page.getByText('샘플 사업 요약입니다.').isVisible());
    check('회사 카드: 주소에 회사 정보 없음', !page.url().includes('?') && !page.url().includes('#'), page.url());
    await shot(page, '4-company');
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
    await shot(page, '6-trends');
    await page.getByRole('button', { name: '3개월' }).click();
    check('분석: 3개월 = 3칸', await page.locator('.cols .col').count() === 3);
    await page.getByRole('button', { name: '1년' }).click();

    await page.locator('.tab[data-tab="home"]').click();
    await page.locator('.iconBtn[aria-label="설정"]').click();
    await page.getByText('수집 상태').waitFor();
    check('설정: 수집 상태·뉴스 준비 중', await page.getByText('준비 중').isVisible());
    await shot(page, '7-settings');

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

  /* 3. 다른 앱 데이터는 지우지 않음 */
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

# 오늘의 레이더

개인용 이직 대시보드(모바일 웹앱). 데이터는 이 저장소에 없고, 사용자가 설정 화면에서 입력한
비공개 저장소의 JSON을 GitHub Contents API로 읽습니다. 관심회사·키워드·가중치·면접 노트는 화면에서
고치면 그 저장소의 설정 파일에 바로 저장됩니다.

## 구성
- `index.html`, `app.js`, `app.css`: 화면 (빌드 없음, 외부 스크립트·폰트 없음)
- `fonts/`: Noto Sans KR 가변 폰트 (SIL OFL 1.1, `fonts/OFL.txt`)
- `sample/`: 화면 확인용 가짜 데이터 (회사·수치 모두 가짜)
- `tests/`: 브라우저 회귀 테스트 (가짜 데이터, GitHub API는 흉내 냄)

## 보안
- CSP: 같은 출처 파일과 `https://api.github.com`만 허용
- 쓰기는 정해 둔 파일에만: `config/watchlist.json`, `config/keywords.json`, `config/scoring.json`, `data/notes/*.json`
  (저장 직전에 다시 읽고, 그사이 바뀌었으면 다시 읽어 재시도). 커밋 메시지에 회사명을 넣지 않음
- 데이터는 메모리에만 두고 기기에 캐시하지 않음(오프라인 쓰기 대기열 없음)
- 기기에 저장하는 것: 연결 정보(토큰 포함)와 토큰 만료일. [연결 해제]로 모두 삭제
- 토큰: 저장소 하나, Contents: Read and write, 만료일 지정한 fine-grained 토큰 사용

## 테스트
```bash
NODE_PATH=$(npm root -g) node tests/run.js
```
(Playwright가 설치된 환경. `--shots 폴더`를 붙이면 화면 캡처 저장)

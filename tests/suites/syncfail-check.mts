import { describeFailure, GitHubRequestError, hintFor } from '../../src/lib/github/failure'
import { conflictPath, isBehind, isConflictCopy, STALE_WAITS } from '../../src/lib/github/sync'

/*
 * 멈춘 까닭을 추리는 셈만 따로 잽니다.
 *
 * 화면을 띄우지 않고도 "무엇이 던져졌을 때 무엇을 적는지" 를 가장자리까지 훑을 수 있습니다.
 */

let problems = 0
const ok = (name: string) => console.log('  ok  ' + name)
const fail = (name: string, detail: string) => {
  problems++
  console.log('FAIL  ' + name + '\n      ' + detail)
}
const expect = (name: string, condition: boolean, detail = '') => (condition ? ok(name) : fail(name, detail))
const same = (name: string, got: unknown, want: unknown) =>
  (JSON.stringify(got) === JSON.stringify(want) ? ok(name) : fail(name, `${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`))

console.log('\n>>> 1. 답이 온 실패는 숫자와 자리를 그대로 남긴다')
const refused = describeFailure(new GitHubRequestError('GitHub: Not Found', {
  status: 404, statusText: 'Not Found', request: 'GET /repos/a/b/git/ref/heads/main', requestId: 'A1:B2',
}))
same('적는 글은 그대로', refused.message, 'GitHub: Not Found')
same('응답 코드', refused.status, 404)
same('요청한 자리', refused.request, 'GET /repos/a/b/git/ref/heads/main')
same('요청 번호', refused.requestId, 'A1:B2')
expect('무엇을 보라는 말이 붙음', (refused.hint ?? '').includes('저장소 이름'), String(refused.hint))

console.log('\n>>> 2. 답이 오지 않은 실패는 코드 없이 까닭만 짚는다')
// 상태 0 은 "답이 아예 없었다" 는 뜻이라 화면에 코드로 적지 않습니다.
const offline = describeFailure(new GitHubRequestError('Failed to fetch', {
  status: 0, statusText: '', request: 'GET /repos/a/b', requestId: null,
}))
same('코드는 적지 않음', offline.status, undefined)
same('요청한 자리는 남김', offline.request, 'GET /repos/a/b')
expect('끊긴 쪽을 짚음', (offline.hint ?? '').includes('인터넷'), String(offline.hint))

console.log('\n>>> 3. 우리 것이 아닌 오류도 글은 잃지 않는다')
same('보통 오류', describeFailure(new Error('무언가 잘못됨')), { message: '무언가 잘못됨' })
// 브라우저가 던지는 말만은 끊긴 쪽으로 짚어 줍니다. 그 글에는 까닭이 담기지 않습니다.
expect('브라우저의 Failed to fetch', (describeFailure(new Error('Failed to fetch')).hint ?? '').includes('api.github.com'))
same('글자로 던져진 것', describeFailure('그냥 글'), { message: '그냥 글' })

console.log('\n>>> 4. 코드마다 할 일을 다르게 짚는다')
expect('401 은 토큰', (hintFor(401) ?? '').includes('토큰'), String(hintFor(401)))
expect('403 은 권한·한도', (hintFor(403) ?? '').includes('권한'), String(hintFor(403)))
expect('409 는 다시 돌리기', (hintFor(409) ?? '').includes('한 번 더'), String(hintFor(409)))
expect('500 대는 GitHub 쪽', (hintFor(503) ?? '').includes('GitHub 쪽'), String(hintFor(503)))
same('짚을 말이 없으면 비움', hintFor(418), undefined)


console.log('\n>>> 5. 가지 끝이 뒤처져 보이는지 가린다')
/*
 * GitHub 은 쓴 직후의 읽기가 뒤처질 수 있습니다. 방금 옮겨 놓은 가지를 읽었는데 그 앞
 * 커밋이 오고, 그 위에 쌓으면 `Update is not a fast forward` 로 거절당합니다.
 * 2026-11-18 에 커밋 두 회차가 잇달아 그렇게 깨졌습니다.
 */
const head = (sha: string) => ({ commitSha: sha, treeSha: 't' })
// 그 사이 남이 무엇을 올렸을지 몰라, "적어도 거기는 아니다" 만 말할 수 있습니다.
expect('이미 지나온 자리가 오면 뒤처진 것', isBehind(head('부모'), { passed: '부모' }))
expect('처음 보는 커밋이면 남이 올린 것으로 봄', !isBehind(head('남의것'), { passed: '부모' }))
expect('우리 커밋 그대로면 됨', !isBehind(head('우리것'), { passed: '부모' }))
// 견줄 것이 없으면 기다리지 않습니다. 빈 저장소도 마찬가지입니다.
expect('가릴 것이 없으면 기다리지 않음', !isBehind(head('아무것'), {}))
expect('지나온 자리를 모르면 기다리지 않음', !isBehind(head('아무것'), { passed: null }))
expect('가지가 없으면 기다리지 않음', !isBehind(null, { passed: '부모' }))

console.log('\n>>> 5-1. 기다리는 시간은 갑절로 늘되 끝이 있다')
// 1.2초(400·800)로 두었더니 저장소가 따라오기 전에 재시도를 다 써 버렸습니다.
expect('첫 기다림은 짧음', STALE_WAITS[0] <= 500, String(STALE_WAITS[0]))
expect('뒤로 갈수록 길어짐', STALE_WAITS.every((one, at) => at === 0 || one > STALE_WAITS[at - 1]),
  JSON.stringify(STALE_WAITS))
const budget = STALE_WAITS.reduce((sum, one) => sum + one, 0)
expect('다 합쳐 10초는 넘게 기다림', budget >= 10_000, String(budget))
// 영영 기다리는 것보다 한 번 거절당하고 다시 세우는 편이 낫습니다.
expect('그래도 30초 안에는 포기함', budget <= 30_000, String(budget))

console.log('\n>>> 6. 부딪힘 사본은 원래 확장자를 그대로 둔다')
/*
 * 예전에는 `.md` 를 떼고 `.md` 를 붙였습니다. 마크다운이 아닌 파일은 뗄 것이 없어
 * `CHART.html (저장소 사본 …).md` 가 되었고, 사본이 통째로 마크다운 문서로 취급되어
 * 문서 목록·검색·동기화에 끼어들었습니다(2026-12-07, 한 회차에 사본 셋이 저장소까지
 * 올라갔습니다).
 */
const WHEN = '2026-12-07 1214'
same('마크다운', conflictPath('회사/온보딩.md', WHEN), '회사/온보딩 (저장소 사본 2026-12-07 1214).md')
same('마크다운이 아닌 것', conflictPath('자료/CHART.html', WHEN), '자료/CHART (저장소 사본 2026-12-07 1214).html')
// 점이 여럿이면 **마지막** 것이 확장자입니다. 나눠 담은 압축 조각이 그래야 짝이 맞습니다.
same('나눠 담은 조각', conflictPath('자료.zip.001', WHEN), '자료.zip (저장소 사본 2026-12-07 1214).001')
// 앞 점을 확장자로 보면 이름이 통째로 날아갑니다.
same('숨김 파일', conflictPath('.gitignore', WHEN), '.gitignore (저장소 사본 2026-12-07 1214)')
same('확장자가 없는 것', conflictPath('메모', WHEN), '메모 (저장소 사본 2026-12-07 1214)')

console.log('\n>>> 6-1. 사본은 동기화 대상에서 가려낸다')
/*
 * 사본을 올리면 다음 회차에 다른 기기로 내려가고, 그 기기에서 또 부딪혀 사본의 사본이
 * 생깁니다. 로컬에만 두고 사람이 견주어 보고 지우는 흔적이어야 합니다.
 */
expect('방금 지은 이름을 알아봄', isConflictCopy(conflictPath('자료/CHART.html', WHEN)))
expect('마크다운 사본도', isConflictCopy(conflictPath('회사/온보딩.md', WHEN)))
// 이미 저장소에 올라간 옛 꼴도 걸러야 "로컬에서 삭제됨 → 복원" 으로 되살아나지 않습니다.
expect('옛 꼴(확장자를 버린 것)도', isConflictCopy('자료/CHART.html (저장소 사본 2026-12-07 1214).md'))
expect('여느 문서는 건드리지 않음', !isConflictCopy('회사/온보딩.md'))
// 사람이 손으로 비슷하게 적은 이름까지 집어삼키지 않습니다. 시각까지 들어맞아야 사본입니다.
expect('비슷하지만 시각이 없는 이름', !isConflictCopy('회사/온보딩 (저장소 사본).md'))
expect('사본이라는 말만 든 이름', !isConflictCopy('회사/저장소 사본 메모.md'))

console.log('\n' + (problems ? `FAIL ${problems}건` : '모두 통과'))
if (problems) process.exitCode = 1

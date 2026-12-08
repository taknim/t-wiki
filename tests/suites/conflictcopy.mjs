import { chromium } from 'playwright'
import { readFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGitHubMock } from '../github-mock.mjs'

/*
 * 부딪힘이 남기는 사본이 저절로 불어나지 않는지.
 *
 * 2026-12-07 에 겪은 고장입니다. 한 회차(12:14)가 사본 셋을 만들고, 그 다음 회차(12:15)가
 * 그 셋을 **저장소에 올렸습니다.** 사본이 올라가면 다른 기기로 내려가고 그 기기에서 또
 * 부딪혀 사본의 사본이 생깁니다. 게다가 이름이 `CHART.html (저장소 사본 …).md` 였습니다 —
 * 확장자를 버리고 `.md` 를 붙여, 표도 로그도 통째로 마크다운 문서로 취급되었습니다.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
mkdirSync(join(HERE, '..', 'shots', 'conflictcopy'), { recursive: true })
const problems = []
const step = (n) => console.log('\n>>> ' + n)
const ok = (n) => console.log('  ok  ' + n)
const fail = (n, d) => { problems.push(n); console.log('FAIL  ' + n + '\n      ' + d) }
const expect = (n, c, d = '') => (c ? ok(n) : fail(n, d))

// 저장소 쪽 내용. 로컬과 **다르게** 두어 양쪽이 함께 바뀐 자리를 만듭니다.
const REPO_CSV = '지역,값\n서울,1\n'
const LOCAL_CSV = '지역,값\n부산,2\n'
const REPO_DOC = '# 온보딩\n\n저장소에서 고친 줄입니다.\n'
/*
 * 저장소에 **이미 올라가 있는 옛 꼴 사본.** 삭제 전파가 꺼진 폴더에서 이것이
 * "로컬에서 삭제됨 → 복원" 으로 되살아나면, 사람이 지워도 지워지지 않습니다.
 */
const OLD_COPY = '자료/CHART.html (저장소 사본 2026-12-07 1214).md'

const github = createGitHubMock()
github.seed({
  '자료/표.csv': REPO_CSV,
  '회사/온보딩.md': REPO_DOC,
  [OLD_COPY]: '되살아나면 안 되는 글\n',
})

const browser = await chromium.launch({ channel: 'chrome' })
const page = await browser.newPage({ viewport: { width: 1400, height: 920 } })
const errors = []
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
await page.route('https://api.github.com/**', github.handler)
await page.addInitScript(readFileSync(join(HERE, '..', 'mock-fs.js'), 'utf8'))
await page.addInitScript(`
  window.__installMockFs()
  window.__vaultSeed('자료/표.csv', ${JSON.stringify(LOCAL_CSV)})
`)

const openSync = async () => {
  for (let at = 0; at < 4 && (await page.locator('.overlay').count()) > 0; at += 1) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  await page.click('button[aria-label="설정"]')
  await page.waitForSelector('.settings-nav')
  await page.click('.settings-nav button:has-text("GitHub 동기화")')
  await page.waitForTimeout(300)
}
const syncNow = async () => {
  await page.click('button:has-text("지금 동기화")')
  await page.waitForFunction(() => {
    const one = [...document.querySelectorAll('button')]
      .find((node) => /지금 동기화|동기화 중/.test(node.textContent))
    return one && !one.disabled && one.textContent.includes('지금 동기화')
  }, undefined, { timeout: 40000 })
  await page.waitForTimeout(600)
}
const lastRun = async () => {
  await openSync()
  await page.click('button:has-text("지난 결과 보기")')
  await page.waitForSelector('[aria-label="지난 동기화 결과"]', { timeout: 8000 })
  await page.waitForTimeout(300)
  await page.click('.run:first-child .run-open')
  await page.waitForTimeout(300)
  const out = await page.evaluate(() => {
    const run = document.querySelector('.run')
    return {
      sum: run.querySelector('.run-sum')?.textContent ?? '',
      까닭: [...run.querySelectorAll('.plan li')].map((li) => li.textContent.replace(/\s+/g, ' ')),
    }
  })
  await page.click('[aria-label="지난 동기화 결과"] .sheet-close')
  await page.waitForTimeout(300)
  return out
}
/** 볼트의 한 폴더에 든 이름들. 사본 이름에는 시각이 박혀 미리 알 수 없습니다. */
const namesIn = (folder) => page.evaluate((name) => {
  const dir = name ? window.__mockRoot._children.get(name) : window.__mockRoot
  return dir ? [...dir._children.keys()].sort() : null
}, folder)
const repoPaths = () => Object.keys(github.currentFiles()).sort()

try {
  await page.goto(process.env.APP_URL ?? 'http://localhost:5173', { waitUntil: 'domcontentloaded' })
  await page.click('button:has-text("폴더 열기")')
  await page.waitForSelector('.tree', { timeout: 10000 })
  await page.waitForTimeout(500)

  step('1. 사본은 원래 확장자를 그대로 두고 로컬에만 남는다')
  await openSync()
  await page.fill('#gh-token', 'pat')
  await page.fill('#gh-owner', 'tester')
  await page.fill('.row input[placeholder="저장소 이름"]', 'wiki')
  await page.waitForTimeout(400)
  await syncNow()

  const made = await lastRun()
  const inData = await namesIn('자료')
  const inCompany = await namesIn('회사')
  console.log('  ' + JSON.stringify(made))
  console.log('  자료: ' + JSON.stringify(inData) + '\n  회사: ' + JSON.stringify(inCompany))

  const csvCopy = inData.find((one) => one.includes('저장소 사본'))
  const docCopy = inCompany.find((one) => one.includes('저장소 사본'))
  expect('표는 사본이 .csv 로 남음',
    /^표 \(저장소 사본 \d{4}-\d{2}-\d{2} \d{4}\)\.csv$/.test(csvCopy ?? ''), String(csvCopy))
  // 예전에는 확장자를 버리고 `.md` 를 붙여, 표가 통째로 마크다운 문서로 취급되었습니다.
  expect('확장자를 .md 로 바꾸지 않음', !csvCopy?.endsWith('.md'), String(csvCopy))
  expect('마크다운 사본은 .md 그대로',
    /^온보딩 \(저장소 사본 \d{4}-\d{2}-\d{2} \d{4}\)\.md$/.test(docCopy ?? ''), String(docCopy))
  // 사본에는 **저장소 쪽** 내용이 들어가야 합니다. 바이트로 받아 쓰지 않으면 깨집니다.
  const copied = await page.evaluate((path) => window.__vaultText(path), `자료/${csvCopy}`)
  expect('사본 안에 저장소 쪽 내용', copied === REPO_CSV, JSON.stringify(copied))
  // 원래 자리에는 내 것이 남고, 저장소에도 내 것이 올라갑니다.
  const mine = await page.evaluate(() => window.__vaultText('자료/표.csv'))
  expect('원래 자리는 내 것', mine === LOCAL_CSV, JSON.stringify(mine))
  expect('저장소에도 내 것이 올라감', github.currentFiles()['자료/표.csv'] === LOCAL_CSV,
    JSON.stringify(github.currentFiles()['자료/표.csv']))
  // 어디서 난 파일인지 모르면 지우지도 못합니다. 기록에 자리를 적어 둡니다.
  expect('기록에 사본 자리를 적음', made.까닭.some((one) => one.includes('저장소 사본을')),
    JSON.stringify(made.까닭))

  step('2. 사본은 저장소로 올라가지 않는다')
  /*
   * 예전에는 사본을 로컬에만 쓰고 기준점에 넣지 않아, 다음 회차가 "로컬에만 있음" 으로
   * 읽고 **새 파일로 올렸습니다.** 사본은 사람이 견주어 보고 지우는 흔적이므로
   * 양쪽 어디에 있어도 동기화가 건드리지 않습니다.
   */
  await openSync()
  await syncNow()
  const again = await lastRun()
  console.log('  ' + JSON.stringify(again) + '\n  저장소: ' + JSON.stringify(repoPaths()))
  expect('올릴 것이 없음', again.sum === '변화 없음' && again.까닭.length === 0, JSON.stringify(again))
  expect('저장소에 새 사본이 없음',
    repoPaths().filter((one) => one.includes('저장소 사본')).length === 1, JSON.stringify(repoPaths()))

  step('3. 저장소에 있던 옛 꼴 사본이 로컬로 되살아나지 않는다')
  const stillThere = await namesIn('자료')
  console.log('  자료: ' + JSON.stringify(stillThere))
  expect('CHART 사본이 내려오지 않음', !stillThere.some((one) => one.startsWith('CHART')),
    JSON.stringify(stillThere))
  expect('저장소에는 그대로 남아 있음', repoPaths().includes(OLD_COPY), JSON.stringify(repoPaths()))
  await page.screenshot({ path: join(HERE, '..', 'shots', 'conflictcopy', '01-copies.png') })
} catch (cause) {
  fail('묶음이 도중에 멈춤', cause instanceof Error ? (cause.stack ?? cause.message) : String(cause))
} finally {
  const real = errors.filter((line) => !line.includes('404') && !line.includes('Failed to load resource'))
  if (real.length) fail('화면 오류', real.join(' / '))
  await browser.close()
}

console.log('\n' + (problems.length ? 'FAIL ' + problems.length + '건: ' + problems.join(', ') : '모두 통과'))
if (problems.length) process.exitCode = 1

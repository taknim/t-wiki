import { describeFailure } from './failure'
import type { AssetIndex, DocIndex, GitHubConfig, SyncLogLine, SyncPlanItem, SyncState } from '../../types'
import { isAttachment, isMarkdown } from '../attachments'
import * as fs from '../fsAccess'
import { loadAssetHashes, saveAssetHashes } from '../store'
import * as api from './api'
import { displayPath, FAVORITES_FILE } from '../paths'
import { mergeFavorites } from '../favorites'

/**
 * git 이 파일 내용에 매기는 것과 같은 해시를 계산합니다: sha1("blob <바이트수>\0" + 내용).
 * 이 값이 있으면 수정 시각을 견주지 않고 내용만으로 변경 여부를 판정할 수 있습니다.
 */
export async function gitBlobSha(content: string): Promise<string> {
  const body = new TextEncoder().encode(content)
  const header = new TextEncoder().encode(`blob ${body.length}\0`)
  const payload = new Uint8Array(header.length + body.length)
  payload.set(header)
  payload.set(body, header.length)

  const digest = await crypto.subtle.digest('SHA-1', payload)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 바이트 그대로의 git blob 해시. 첨부는 텍스트가 아니므로 이쪽을 씁니다. */
export async function gitBlobShaBytes(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`)
  const payload = new Uint8Array(header.length + bytes.length)
  payload.set(header)
  payload.set(bytes, header.length)

  const digest = await crypto.subtle.digest('SHA-1', payload)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export interface RemoteSnapshot {
  head: api.HeadInfo | null
  /** 볼트 기준 상대경로 → blob SHA. `.md` 파일만 담습니다. */
  files: Map<string, string>
  /** 저장소가 너무 커서 트리 응답이 잘렸는지. 잘렸다면 동기화하면 안 됩니다. */
  truncated: boolean
  /**
   * 기다릴 만큼 기다렸는데도 가지 끝이 **아직 뒤처진 채**였는지.
   *
   * 이 때의 `files` 는 옛 트리입니다. 그대로 견주면 우리가 지난 회차에 올린 글이
   * 저장소에 없는 것처럼 보여 "저장소에서 수정" 으로 읽히고, 멀쩡한 로컬 파일 위에
   * 옛 내용을 내려씁니다. 그러니 **가려내서 그 회차를 접어야** 합니다 —
   * 모르는 채로 미는 것이 거절당하는 것보다 나쁩니다.
   */
  stale: boolean
}

function toRepoPath(config: GitHubConfig, path: string): string {
  return config.basePath ? `${config.basePath}/${path}` : path
}

function toVaultPath(config: GitHubConfig, repoPath: string): string | null {
  if (!config.basePath) return repoPath
  const prefix = `${config.basePath}/`
  return repoPath.startsWith(prefix) ? repoPath.slice(prefix.length) : null
}

/**
 * 가지 끝이 아직 따라오지 못했을 때 다시 읽기까지 기다리는 시간(ms).
 *
 * GitHub 의 Git Database API 는 **쓴 직후의 읽기가 뒤처질 수 있습니다.** 방금 우리가
 * 옮겨 놓은 가지를 읽었는데 옛 커밋이 돌아오고, 그 위에 커밋을 쌓으면 우리 커밋이 빠져
 * 있으니 `Update is not a fast forward` 로 거절당합니다. 곧바로 다시 읽어도 같은 답이
 * 오므로 재시도까지 통째로 깨집니다.
 *
 * 그래서 **기다렸다 다시 읽습니다.** 점점 길게 기다리는 것은, 대개 첫 번째나 두 번째에
 * 따라오는데 그때마다 길게 쉬면 멀쩡한 회차까지 느려지기 때문입니다. 다 쓰면 그냥
 * 읽은 대로 갑니다 — 영영 기다리는 것보다 한 번 거절당하고 다시 세우는 편이 낫습니다.
 */
export const STALE_WAITS = [500, 1000, 2000, 4000, 8000]

/** 가지 끝이 "따라왔는지" 를 가리는 조건. 없으면 기다리지 않습니다. */
export interface FreshCheck {
  /** 가지 끝이 이 자리를 벗어날 때까지. 우리가 이미 지나온 자리(지난 커밋의 부모)입니다. */
  passed?: string | null
  /** 기다리기 시작할 때. 화면에 "아직 안 보인다" 고 적어 주는 데 씁니다. */
  onWait?: (ms: number) => void
}

/**
 * 읽어 온 가지 끝이 **우리가 이미 지나온 자리**인지.
 *
 * 말할 수 있는 것은 "적어도 거기는 아니다" 뿐입니다. 그 사이에 남이 무엇을 올렸을지는
 * 알 수 없으니, 처음 보는 커밋이면 뒤처진 것이 아니라 남이 올린 것으로 봅니다 — 그쪽은
 * 기다려도 풀리지 않고 계획을 다시 세워야 하는 일입니다.
 */
export function isBehind(head: api.HeadInfo | null, check: FreshCheck): boolean {
  if (!head) return false
  if (check.passed) return head.commitSha === check.passed
  return false
}

export async function scanRemote(
  config: GitHubConfig,
  check: FreshCheck = {},
): Promise<RemoteSnapshot> {
  let head = await api.getHead(config)

  for (const wait of STALE_WAITS) {
    if (!isBehind(head, check)) break
    check.onWait?.(wait)
    await new Promise((done) => setTimeout(done, wait))
    head = await api.getHead(config)
  }

  // 다 기다리고도 그 자리면 옛 트리를 받게 됩니다. 받아 온 것을 쓰지 말라고 일러둡니다.
  const stale = isBehind(head, check)

  if (!head) return { head: null, files: new Map(), truncated: false, stale: false }

  const { entries, truncated } = await api.getTree(config, head.treeSha)
  const files = new Map<string, string>()

  for (const entry of entries) {
    if (entry.type !== 'blob') continue

    const vaultPath = toVaultPath(config, entry.path)
    if (vaultPath === null) continue
    if (vaultPath.split('/').some((segment) => segment.startsWith('.'))) continue
    // 마크다운과 정해진 첨부 형식만 다룹니다. 저장소에 다른 파일이 있어도 건드리지 않습니다.
    if (!isMarkdown(vaultPath) && !isAttachment(vaultPath)) continue

    files.set(vaultPath, entry.sha)
  }

  return { head, files, truncated, stale }
}

/**
 * 로컬에 있는 동기화 대상 전체의 해시.
 *
 * 첨부는 본문을 메모리에 들고 있지 않아 매번 파일을 읽어야 합니다.
 * 이미지 수십 장을 회차마다 읽으면 느려지므로, 크기와 수정 시각이 그대로면
 * 지난번 해시를 그대로 씁니다.
 */
export async function localShas(
  root: FileSystemDirectoryHandle,
  index: DocIndex,
  assets: AssetIndex,
  /** 해시 캐시는 폴더마다 따로 둡니다. 같은 경로라도 폴더가 다르면 다른 파일입니다. */
  vaultKey: string,
): Promise<Map<string, string>> {
  const shas = new Map<string, string>()

  for (const entry of index.values()) {
    shas.set(entry.path, await gitBlobSha(entry.content))
  }

  const cache = await loadAssetHashes(vaultKey)
  const next: Record<string, { sha: string; size: number; lastModified: number }> = {}

  for (const asset of assets.values()) {
    if (!asset.syncable) continue

    const cached = cache[asset.path]
    if (cached && cached.size === asset.size && cached.lastModified === asset.lastModified) {
      shas.set(asset.path, cached.sha)
      next[asset.path] = cached
      continue
    }

    const bytes = new Uint8Array(await (await fs.readBinaryFile(root, asset.path)).arrayBuffer())
    const sha = await gitBlobShaBytes(bytes)
    shas.set(asset.path, sha)
    next[asset.path] = { sha, size: asset.size, lastModified: asset.lastModified }
  }

  await saveAssetHashes(vaultKey, next)
  return shas
}

/**
 * 로컬 해시 · 원격 해시 · 마지막으로 합의했던 해시를 3-way 로 비교합니다.
 * 세 값이 모두 내용에서 나온 것이라 시계나 수정 시각에 기대지 않습니다.
 */
/**
 * 이름을 바꾸면 한쪽에서는 사라지고 다른 쪽에서는 새로 생긴 것처럼 보입니다.
 * 그대로 두면 삭제 전파가 꺼져 있을 때 옛 이름이 되살아나 같은 문서가 둘이 됩니다.
 *
 * 내용 해시가 같으면 옮긴 것으로 봅니다. 다만 같은 내용의 파일이 여럿이면
 * 어느 것이 어디로 갔는지 알 수 없으므로, 짝이 하나뿐일 때만 이동으로 처리합니다.
 */
function detectRenames(
  local: Map<string, string>,
  remote: Map<string, string>,
  synced: SyncState,
): Map<string, string> {
  const goneFromLocal = new Map<string, string[]>()
  const newInLocal = new Map<string, string[]>()

  for (const [path, sha] of remote) {
    // 전에 맞춰 본 적 있는 파일만 이동 후보로 봅니다.
    if (!local.has(path) && synced[path]) push(goneFromLocal, sha, path)
  }
  for (const [path, sha] of local) {
    if (!remote.has(path) && !synced[path]) push(newInLocal, sha, path)
  }

  const renames = new Map<string, string>()
  for (const [sha, oldPaths] of goneFromLocal) {
    const newPaths = newInLocal.get(sha)
    if (oldPaths.length === 1 && newPaths?.length === 1) renames.set(oldPaths[0], newPaths[0])
  }
  return renames
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key) ?? []
  list.push(value)
  map.set(key, list)
}

export function buildPlan(
  local: Map<string, string>,
  remote: Map<string, string>,
  synced: SyncState,
  config: GitHubConfig,
): SyncPlanItem[] {
  const paths = new Set<string>([...local.keys(), ...remote.keys()])
  const plan: SyncPlanItem[] = []

  const renames = detectRenames(local, remote, synced)
  const movedTo = new Set(renames.values())

  for (const path of [...paths].sort()) {
    // 부딪힘이 남긴 사본은 양쪽 어디에 있어도 건드리지 않습니다.
    if (isConflictCopy(path)) continue

    const localSha = local.get(path)
    const remoteSha = remote.get(path)
    const base = synced[path]

    if (localSha !== undefined && remoteSha !== undefined) {
      if (localSha === remoteSha) {
        plan.push({ path, action: 'skip', reason: '내용이 같습니다' })
      } else if (base === remoteSha) {
        plan.push({ path, action: 'upload-update', reason: '로컬에서 수정' })
      } else if (base === localSha) {
        plan.push({ path, action: 'download-update', reason: '저장소에서 수정' })
      } else {
        plan.push({
          path,
          action: 'conflict',
          reason: base ? '양쪽 모두 수정되었습니다' : '양쪽 내용이 다르고 동기화 기록이 없습니다',
        })
      }
      continue
    }

    if (localSha !== undefined) {
      if (movedTo.has(path)) {
        plan.push({ path, action: 'upload-new', reason: '이름이 바뀜 → 새 경로로 올림' })
      } else if (base && config.propagateDeletes) {
        plan.push({ path, action: 'delete-local', reason: '저장소에서 삭제됨' })
      } else {
        plan.push({ path, action: 'upload-new', reason: base ? '저장소에서 삭제됨 → 복원' : '로컬에만 있음' })
      }
      continue
    }

    if (remoteSha !== undefined) {
      const movedFrom = renames.get(path)
      if (movedFrom) {
        // 지운 게 아니라 옮긴 것이므로 삭제 전파 설정과 무관하게 옛 경로를 치웁니다.
        plan.push({ path, action: 'delete-remote', reason: `이름이 바뀜 → ${movedFrom} 로 옮김` })
      } else if (base && config.propagateDeletes) {
        plan.push({ path, action: 'delete-remote', reason: '로컬에서 삭제됨' })
      } else {
        plan.push({ path, action: 'download-new', reason: base ? '로컬에서 삭제됨 → 복원' : '저장소에만 있음' })
      }
    }
  }

  return plan
}

function stamp(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}`
}

/**
 * 부딪힌 저장소 쪽 내용을 남겨 둘 자리.
 *
 * **확장자를 그대로 둡니다.** 예전에는 `.md` 를 떼고 `.md` 를 붙였는데, 마크다운이 아닌
 * 파일은 뗄 것이 없어 `CHART.html (저장소 사본 …).md` 가 되었습니다. 그러면 사본이
 * 통째로 마크다운 문서로 취급되어 문서 목록·검색·동기화에 끼어들고, 열어 봐도 원래
 * 프로그램으로 열리지 않습니다.
 */
export function conflictPath(path: string, when = stamp()): string {
  const slash = path.lastIndexOf('/')
  const name = path.slice(slash + 1)
  // 숨김 파일(`.gitignore`)은 앞 점을 확장자로 보면 이름이 통째로 날아갑니다.
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  return `${path.slice(0, slash + 1)}${stem} (저장소 사본 ${when})${extension}`
}

/**
 * 부딪힘이 남긴 사본인지.
 *
 * **사본은 동기화 대상이 아닙니다.** 로컬에만 두고 사람이 견주어 보고 지우는 흔적입니다.
 * 올려 버리면 다음 회차에 다른 기기로 내려가고, 그 기기에서 또 부딪혀 사본의 사본이
 * 생깁니다(실제로 그렇게 한 회차에 사본 셋이 저장소까지 올라갔습니다).
 *
 * 옛 이름(`… (저장소 사본 …).md`)도 같이 걸러 냅니다. 이미 저장소에 올라간 사본이
 * 삭제 전파가 꺼진 폴더에서 "로컬에서 삭제됨 → 복원" 으로 되살아나지 않게 합니다.
 */
export function isConflictCopy(path: string): boolean {
  return / \(저장소 사본 \d{4}-\d{2}-\d{2} \d{4}\)(\.[^./]+)?$/.test(path.split('/').pop() ?? path)
}

/** 무엇을 했는지 갈래. 커밋 글에서 이 차례대로 묶어 보여 줍니다. */
export type StagedKind = 'add' | 'update'

const SECTIONS = [
  { key: 'add', label: '추가', mark: '+' },
  { key: 'update', label: '수정', mark: '~' },
  { key: 'delete', label: '삭제', mark: '-' },
] as const

/**
 * 커밋 글. 첫 줄에 몇 건인지, 그 아래에 갈래별로 무엇인지 적습니다.
 *
 * 예전에는 마크다운만 세고 첨부는 빠뜨렸습니다. 그림 한 장만 올린 회차는
 * 셀 것이 없어 "t-WiKi:" 뒤가 텅 빈 채로 올라갔습니다.
 * 또 올린 것을 모두 "문서"로만 묶어, 새로 만든 것과 고친 것을 가릴 수 없었습니다.
 */
export function commitMessage(staged: Map<string, StagedKind>, deletions: Iterable<string>): string {
  const groups: Record<'add' | 'update' | 'delete', string[]> = {
    add: [],
    update: [],
    delete: [...deletions],
  }
  for (const [path, kind] of staged) groups[kind].push(path)
  for (const list of Object.values(groups)) list.sort()

  const filled = SECTIONS.filter((section) => groups[section.key].length > 0)
  const summary = filled.map((section) => `${section.label} ${groups[section.key].length}건`).join(', ')
  const body = filled
    .map((section) => [
      section.label,
      ...groups[section.key].map((path) => `${section.mark} ${displayPath(path)}`),
    ].join('\n'))
    .join('\n\n')

  return `t-WiKi: ${summary}\n\n${body}\n`
}

export interface ApplyOptions {
  root: FileSystemDirectoryHandle
  config: GitHubConfig
  plan: SyncPlanItem[]
  remote: RemoteSnapshot
  synced: SyncState
  onProgress?: (done: number, total: number, path: string) => void
}

export interface ApplyResult {
  log: SyncLogLine[]
  synced: SyncState
  localChanged: boolean
  commitSha: string | null
  /** 그 커밋의 부모. 다음 회차가 "이미 지나온 자리" 를 가리는 데 씁니다. */
  parentSha: string | null
  /**
   * 우리가 저장소를 읽은 뒤 다른 쪽이 먼저 올려서 커밋이 거부됐는지.
   * 잘못된 게 아니라 다시 읽고 다시 하면 되는 상황이라 따로 표시합니다.
   */
  staleRemote: boolean
}

export async function applyPlan(options: ApplyOptions): Promise<ApplyResult> {
  const { root, config, plan, remote, onProgress } = options
  const synced: SyncState = { ...options.synced }
  const log: SyncLogLine[] = []
  let localChanged = false

  // 원격 변경은 모아서 커밋 한 번으로 처리합니다.
  // 경로별로 올리면 커밋이 지저분해지고, 도중에 끊겼을 때 절반만 반영된 상태가 남습니다.
  const uploads = new Map<string, string>()
  const binaryUploads = new Map<string, Uint8Array>()
  const deletions = new Set<string>()
  // 올릴 것이 새로 만든 것인지 고친 것인지. 커밋 글을 갈래별로 묶는 데 씁니다.
  const staged = new Map<string, StagedKind>()

  const todo = plan.filter((item) => item.action !== 'skip')
  const totalSteps = todo.length + 1

  // 내용이 같은 짝은 기준점만 새로 기록해 둡니다. 다음 비교가 정확해집니다.
  for (const item of plan) {
    if (item.action !== 'skip') continue
    const sha = remote.files.get(item.path)
    if (sha) synced[item.path] = sha
  }

  const download = async (path: string) => {
    const sha = remote.files.get(path)
    if (!sha) throw new Error('저장소에서 파일 정보를 찾을 수 없습니다.')

    if (isMarkdown(path)) {
      await fs.writeFile(root, path, await api.getBlobText(config, sha))
    } else {
      // 첨부는 텍스트로 옮기면 내용이 깨집니다. 바이트 그대로 씁니다.
      await fs.writeBinaryFile(root, path, await api.getBlobBytes(config, sha))
    }

    synced[path] = sha
    localChanged = true
  }

  const stageUpload = async (path: string, kind: StagedKind) => {
    staged.set(path, kind)
    if (isMarkdown(path)) {
      uploads.set(path, await fs.readFile(root, path))
      return
    }
    const blob = await fs.readBinaryFile(root, path)
    binaryUploads.set(path, new Uint8Array(await blob.arrayBuffer()))
  }

  /** 남긴 사본의 경로. 기록에 적어 주려고 돌려줍니다 — 어디서 났는지 모를 파일이 가장 무섭습니다. */
  const resolveConflict = async (path: string): Promise<string | null> => {
    const sha = remote.files.get(path)
    // 저장소에 없으면 부딪힐 것도 없습니다. 새로 올리는 셈입니다.
    if (!sha) {
      await stageUpload(path, 'add')
      return null
    }

    /*
     * 즐겨찾기 파일은 어느 쪽을 고르지 않고 합칩니다.
     *
     * 두 기기가 저마다 담아 두면 늘 부딪힙니다. 여느 파일처럼 한쪽을 고르거나 사본을
     * 남기면, 한 기기에서 담은 것이 다른 기기에서는 사라진 것처럼 보였습니다.
     * 목록은 합쳐도 잃을 것이 없으므로, 설정한 부딪힘 처리와 상관없이 합쳐서 양쪽에 둡니다.
     */
    if (path === FAVORITES_FILE) {
      const merged = mergeFavorites(await fs.readFile(root, path), await api.getBlobText(config, sha))
      await fs.writeFile(root, path, merged)
      localChanged = true
      await stageUpload(path, 'update')
      return null
    }

    if (config.conflictPolicy === 'remote-wins') {
      await download(path)
      return null
    }
    if (config.conflictPolicy === 'local-wins') {
      await stageUpload(path, 'update')
      return null
    }

    // keep-both: 저장소 버전을 사본으로 남기고 원래 자리에는 로컬 버전을 올립니다.
    const copy = conflictPath(path)
    if (isMarkdown(path)) {
      await fs.writeFile(root, copy, await api.getBlobText(config, sha))
    } else {
      // 첨부를 글로 받아 쓰면 깨집니다. 그림·표·압축은 바이트 그대로여야 열립니다.
      await fs.writeBinaryFile(root, copy, await api.getBlobBytes(config, sha))
    }
    localChanged = true
    await stageUpload(path, 'update')
    return copy
  }

  let done = 0
  for (const item of todo) {
    onProgress?.(done, totalSteps, item.path)
    // 그 줄에 덧붙일 말(지금은 남긴 사본의 자리).
    let note: string | null = null
    try {
      switch (item.action) {
        case 'upload-new':
          await stageUpload(item.path, 'add')
          break
        case 'upload-update':
          await stageUpload(item.path, 'update')
          break
        case 'download-new':
        case 'download-update':
          await download(item.path)
          break
        case 'delete-local':
          await fs.removeEntry(root, item.path)
          delete synced[item.path]
          localChanged = true
          break
        case 'delete-remote':
          deletions.add(item.path)
          break
        case 'conflict': {
          const copy = await resolveConflict(item.path)
          if (copy) note = `저장소 사본을 ${displayPath(copy)} 로 남김`
          break
        }
      }
      log.push({
        path: item.path,
        action: item.action,
        status: 'ok',
        detail: note ? `${item.reason} · ${note}` : item.reason,
      })
    } catch (cause) {
      /*
       * 줄마다의 실패에도 받아 온 것을 함께 적습니다. 글만 남기면 "A requested file or
       * directory could not be found…" 처럼 긴 말만 남아, 그것이 404 인지 권한 문제인지
       * 가릴 수 없습니다. 숫자가 없는 때(답이 오지 않은 때)는 글만 남습니다.
       */
      const failure = describeFailure(cause)
      const facts = failure.status === undefined ? '' : ` (${failure.status}${failure.statusText ? ` ${failure.statusText}` : ''})`
      log.push({
        path: item.path,
        action: item.action,
        status: 'error',
        detail: `${failure.message}${facts}`,
      })
    }
    done += 1
  }

  let commitSha: string | null = null
  let staleRemote = false

  if (uploads.size > 0 || binaryUploads.size > 0 || deletions.size > 0) {
    onProgress?.(done, totalSteps, '커밋하는 중')
    try {
      /*
       * 기준점은 **올리면서 서버가 매겨 준 blob SHA** 를 그대로 씁니다.
       *
       * 예전에는 커밋한 뒤 트리를 **다시 읽어** 경로마다 SHA 를 찾았습니다. 그런데 GitHub
       * 은 쓴 직후의 읽기가 뒤처질 수 있어, 기다릴 만큼 기다려도 옛 트리가 오는 때가
       * 있었습니다. 그러면 옛 SHA 가 기준점으로 들어앉아 다음 회차에 기준점·저장소·로컬
       * 세 값이 모두 어긋나고, 멀쩡한 파일이 "양쪽 모두 수정" 으로 읽혀 사본이 생겼습니다.
       * 조용히 틀리는 길이라 알아차리기도 어려웠습니다.
       *
       * `POST /git/blobs` 가 돌려주는 SHA 도 서버가 매긴 값이고, 트리는 그 blob 을 바로
       * 가리키므로 트리에 적힐 값과 **같은 값**입니다. 되읽기를 걷어내니 뒤처진 읽기에
       * 기댈 일이 없어지고, 회차마다 트리 전체 훑기도 두 번에서 한 번으로 줄었습니다.
       */
      const commit = await commitChanges(config, remote.head, uploads, binaryUploads, deletions, staged)
      commitSha = commit.sha
      for (const [path, sha] of commit.blobs) synced[path] = sha
      for (const path of deletions) delete synced[path]

      const changed = [...uploads.keys(), ...binaryUploads.keys(), ...deletions]
      for (const path of changed) {
        const line = log.find((entry) => entry.path === path && entry.status === 'ok')
        if (line) line.detail = `${line.detail} · ${commit.sha.slice(0, 7)}`
      }
    } catch (cause) {
      /*
       * 여기 오는 것은 **커밋이 올라가지 못한 것뿐**입니다. `commitChanges` 가 돌아온 뒤에는
       * 더 이상 저장소에 묻지 않으므로(기준점을 서버가 준 blob SHA 로 바로 적습니다),
       * 커밋은 올라갔는데 뒤이은 되읽기가 깨져 "커밋 실패" 로 적히는 일이 없습니다.
       */
      const detail = cause instanceof Error ? cause.message : String(cause)
      staleRemote = /fast forward/i.test(detail)
      for (const line of log) {
        const isRemoteWrite =
          line.status === 'ok' &&
          (uploads.has(line.path) || binaryUploads.has(line.path) || deletions.has(line.path))
        if (isRemoteWrite) {
          line.status = 'error'
          line.detail = `커밋 실패: ${detail}`
        }
      }
    }
  }

  onProgress?.(totalSteps, totalSteps, '')
  return { log, synced, localChanged, commitSha, parentSha: remote.head?.commitSha ?? null, staleRemote }
}

interface Committed {
  sha: string
  /** 볼트 기준 경로 → 서버가 매긴 blob SHA. 그대로 기준점이 됩니다. */
  blobs: Map<string, string>
}

async function commitChanges(
  config: GitHubConfig,
  head: api.HeadInfo | null,
  uploads: Map<string, string>,
  binaryUploads: Map<string, Uint8Array>,
  deletions: Set<string>,
  staged: Map<string, StagedKind>,
): Promise<Committed> {
  const changes: api.TreeChange[] = []
  const blobs = new Map<string, string>()

  // 업로드는 blob 을 먼저 만들어 SHA 로 참조합니다.
  // 트리에 본문을 직접 넣을 수도 있지만, blob 을 거치면 서버가 매긴 SHA 를 바로 받을 수 있습니다.
  for (const [path, content] of uploads) {
    const sha = await api.createBlob(config, content)
    blobs.set(path, sha)
    changes.push({ path: toRepoPath(config, path), sha })
  }
  for (const [path, bytes] of binaryUploads) {
    const sha = await api.createBinaryBlob(config, bytes)
    blobs.set(path, sha)
    changes.push({ path: toRepoPath(config, path), sha })
  }
  for (const path of deletions) {
    changes.push({ path: toRepoPath(config, path), sha: null })
  }

  const treeSha = await api.createTree(config, changes, head?.treeSha ?? null)
  const commitSha = await api.createCommit(
    config,
    commitMessage(staged, deletions),
    treeSha,
    head?.commitSha ?? null,
  )

  if (head) await api.updateRef(config, commitSha)
  else await api.createRef(config, commitSha)

  return { sha: commitSha, blobs }
}

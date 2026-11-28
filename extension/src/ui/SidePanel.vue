<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { NAlert, NButton, NCheckbox, NConfigProvider, NInputNumber, NModal, NSelect, zhCN } from 'naive-ui'
import type { GlobalThemeOverrides } from 'naive-ui'
import IdleDialog from './IdleDialog.vue'
import RestoreButton from './RestoreButton.vue'
import TabRow from './TabRow.vue'
import SyncDialog from './SyncDialog.vue'
import type { DavResponse, DavView } from '../webdav-model'
import { needsCloseReview } from '../library-model'
import type {
  DeletePreview, DeletionSettings, IdleBatchView, IdleSettings, IdleThreshold, LibraryRequest, LibraryResponse,
  LibraryView, RecordTarget, SavedGroup, SavedTab,
} from '../library-model'

const theme: GlobalThemeOverrides = {
  common: {
    primaryColor: '#3946EC',
    primaryColorHover: '#4654EB',
    primaryColorPressed: '#2E39C7',
    primaryColorSuppl: '#3946EC',
    infoColor: '#3946EC',
    successColor: '#4558D6',
    textColorBase: '#1A2035',
    borderColor: '#DADEEB',
    borderRadius: '8px',
  },
}

const view = ref<LibraryView>()
const busy = ref(false)
const message = ref('')
const warning = ref('')
const filter = ref<'all' | 'open' | 'parked' | 'trash' | 'idle'>('all')
const groupCollapsePrefix = 'tabnest.sidePanel.collapsed.'
const collapsedGroups = ref(readCollapsedGroups())
const confirmation = ref<{ id: string; kind: 'group' | 'idle'; approved: string[] } | null>(null)
const idleOpen = ref(false)
const idleTarget = ref<RecordTarget>()
const idleThreshold = ref<IdleThreshold>(null)
const modalOpen = ref(false)
const syncOpen = ref(false)
const syncStatus = ref<DavView>()

async function readSyncStatus() {
  const result: DavResponse = await chrome.runtime.sendMessage({ type: 'dav.view' })
  if (result.ok) syncStatus.value = result.view
}

const deletion = ref<DeletePreview>()
const deleteOpen = ref(false)
const batchConfirmed = ref(false)
const settingsOpen = ref(false)
const settingsDraft = ref<DeletionSettings>({ retentionDays: 30, batchCount: 10, batchPercent: 30 })
const undo = ref<{ id: string; until: number }>()
let undoTimer: ReturnType<typeof setTimeout> | undefined
let refreshPending = false

const colors = {
  grey: '#737780', blue: '#316acc', red: '#c84542', yellow: '#a66c00', green: '#278251',
  pink: '#ba448a', purple: '#8152bc', cyan: '#087f8e', orange: '#b85c22',
}
const shows = (tab: SavedTab) => filter.value === 'all' || (filter.value === 'open') === (tab.status === 'OPEN')
const groups = computed(() => view.value?.groups.filter((group) => filter.value === 'all' || group.tabs.some(shows)) ?? [])
const ungrouped = computed(() => view.value?.ungrouped.filter(shows) ?? [])
const missing = (group: SavedGroup) => group.tabs.filter((tab) => tab.status !== 'OPEN').map((tab) => tab.id)

function readCollapsedGroups() {
  try {
    return new Set(Object.keys(localStorage)
      .filter((key) => key.startsWith(groupCollapsePrefix))
      .map((key) => key.slice(groupCollapsePrefix.length)))
  } catch {
    return new Set<string>()
  }
}

function toggleGroup(id: string) {
  const collapsed = !collapsedGroups.value.has(id)
  if (collapsed) collapsedGroups.value.add(id)
  else collapsedGroups.value.delete(id)

  try {
    const key = groupCollapsePrefix + id
    if (collapsed) localStorage.setItem(key, '1')
    else localStorage.removeItem(key)
  } catch {
    // Keep the current panel usable when local storage is unavailable.
  }
}

function onGroupCollapseChanged(event: StorageEvent) {
  if (event.storageArea === localStorage && (event.key === null || event.key.startsWith(groupCollapsePrefix))) {
    collapsedGroups.value = readCollapsedGroups()
  }
}

const savedTabs = computed(() => view.value
  ? [...view.value.groups.flatMap((group) => group.tabs), ...view.value.ungrouped]
  : [])
const reviews = computed(() => savedTabs.value.filter(needsCloseReview))

async function run(request: LibraryRequest) {
  if (busy.value) {
    if (request.type === 'library.view') refreshPending = true
    return
  }
  busy.value = true
  if (request.type !== 'library.view') {
    message.value = ''
    warning.value = ''
  }
  try {
    const result: LibraryResponse = await chrome.runtime.sendMessage(request)
    if (!result.ok) throw new Error(result.error)
    view.value = result.view
    if (result.deletion) {
      deletion.value = result.deletion
      batchConfirmed.value = false
      deleteOpen.value = true
    }
    if (result.undo) {
      if (undoTimer) clearTimeout(undoTimer)
      undo.value = result.undo
      const id = result.undo.id
      undoTimer = setTimeout(() => { if (undo.value?.id === id) undo.value = undefined }, Math.max(0, result.undo.until - Date.now()))
    }
    if (request.type === 'library.trashRestore' && request.id === undo.value?.id) undo.value = undefined
    if (result.warning) warning.value = result.warning
    else if (request.type === 'library.restore' || request.type === 'library.idleRestore') message.value = '恢复完成。'
    else if (request.type === 'library.import') message.value = '已保存当前可导入的标签。'
    else if (request.type === 'library.archive') message.value = '已收纳。保存记录仍可恢复。'
    else if (result.undo) message.value = '已移入回收站。'
    else if (request.type === 'library.trashRestore') message.value = '保存记录已恢复。'
    else if (request.type === 'library.deletionSettings') message.value = '删除设置已保存。'
    else if (request.type === 'library.idleSettings' || request.type === 'library.idleRule') message.value = '闲置设置已保存。'
  } catch (error) {
    warning.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
    if (refreshPending) {
      refreshPending = false
      void run({ type: 'library.view' })
    }
  }
}

async function restore(id: string, kind: 'group' | 'tab', approved: string[]) {
  const { id: windowId } = await chrome.windows.getCurrent().catch(() => ({} as chrome.windows.Window))
  await run({ type: 'library.restore', id, kind, approved, windowId })
}

function tabAction(tab: SavedTab, action: 'open' | 'archive' | 'delete') {
  if (action === 'archive') return run({ type: 'library.archive', target: { kind: 'tab', id: tab.id } })
  if (action === 'delete') return run({ type: 'library.trashTab', id: tab.id })
  if (tab.status === 'OPEN') return run({ type: 'library.focus', id: tab.id })
  return restore(tab.id, 'tab', [tab.id])
}

function confirmDelete() {
  const current = deletion.value
  deleteOpen.value = false
  if (current) void run({ type: 'library.delete', target: current.target, signature: current.signature, batchConfirmed: batchConfirmed.value })
}

function editSettings() {
  if (!view.value) return
  settingsDraft.value = { ...view.value.settings }
  settingsOpen.value = true
}

function saveSettings() {
  settingsOpen.value = false
  void run({ type: 'library.deletionSettings', settings: settingsDraft.value })
}

function editIdle(target?: RecordTarget, threshold: IdleThreshold = null) {
  idleTarget.value = target
  idleThreshold.value = threshold
  idleOpen.value = true
}

function updateIdle(settings: IdleSettings, acknowledged: boolean) {
  void run({ type: 'library.idleSettings', settings, acknowledged })
}

function updateIdleRule(target: RecordTarget, threshold: IdleThreshold) {
  void run({ type: 'library.idleRule', target, threshold })
}

function undoDeletion() {
  if (undo.value && Date.now() <= undo.value.until) void run({ type: 'library.trashRestore', id: undo.value.id })
}

const formatDate = (time: number) => new Date(time).toLocaleDateString('zh-CN')
const formatClock = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

function previewRestore(group: SavedGroup) {
  confirmation.value = { id: group.id, kind: 'group', approved: missing(group) }
  modalOpen.value = true
}

function previewIdleRestore(batch: IdleBatchView) {
  confirmation.value = { id: batch.id, kind: 'idle', approved: batch.tabs.filter((tab) => tab.restorable).map((tab) => tab.id) }
  modalOpen.value = true
}

async function confirmRestore() {
  const choice = confirmation.value
  modalOpen.value = false
  if (!choice) return
  if (choice.kind === 'group') await restore(choice.id, 'group', choice.approved)
  else {
    const window = await chrome.windows.getCurrent().catch(() => undefined)
    await run({ type: 'library.idleRestore', batchId: choice.id, approved: choice.approved, windowId: window?.id })
  }
}

function onChanged(event: { type?: string }) {
  if (event.type === 'library.changed') {
    void run({ type: 'library.view' })
    void readSyncStatus().catch(() => {})
  }
}

onMounted(() => {
  chrome.runtime.onMessage.addListener(onChanged)
  window.addEventListener('storage', onGroupCollapseChanged)
  void run({ type: 'library.view' })
  void readSyncStatus().catch(() => {})
})
onUnmounted(() => {
  chrome.runtime.onMessage.removeListener(onChanged)
  window.removeEventListener('storage', onGroupCollapseChanged)
  if (undoTimer) clearTimeout(undoTimer)
})
</script>

<template>
  <NConfigProvider :locale="zhCN" :theme-overrides="theme">
    <main>
      <header>
        <h1><img src="/icons/tabnest-32.png" alt="" width="24" height="24">TabNest</h1>
        <div class="actions header-actions">
          <NButton v-if="view && !view.preview" size="small" secondary @click="syncOpen = true">数据同步{{ syncStatus?.conflicts.length ? `（${syncStatus.conflicts.length}）` : '' }}</NButton>
          <NButton v-if="view && !view.preview" size="small" secondary :disabled="busy" @click="editIdle()">闲置设置</NButton>
          <NButton v-if="view && !view.preview" size="small" secondary :disabled="busy" @click="editSettings">删除设置</NButton>
          <NButton size="small" secondary :disabled="busy" @click="run({ type: 'library.view' })">刷新</NButton>
        </div>
      </header>

      <NAlert v-if="warning" class="notice" type="warning" closable @close="warning = ''">{{ warning }}</NAlert>
      <NAlert v-if="undo" class="notice" type="info">
        已移入回收站。
        <NButton size="tiny" :disabled="busy" @click="undoDeletion">撤销</NButton>
      </NAlert>
      <p v-else-if="message" class="notice status" role="status">{{ message }}</p>
      <p v-if="!view && !warning" role="status">正在读取本机记录…</p>

      <section v-if="view?.preview" class="card import">
        <h2>导入当前标签</h2>
        <p>同意导入后，TabNest 会持续保存普通窗口中网页的标题、网址、分组和最近活动，用于恢复和判断闲置。资料默认加密保存在本机。</p>
        <p>无痕、浏览器内置页面和未打开的原生保存组不导入。</p>
        <NButton type="primary" :disabled="busy" @click="run({ type: 'library.import' })">同意并导入</NButton>
      </section>

      <template v-if="view && (!view.preview || syncStatus?.provider)">
        <section v-if="filter !== 'trash' && filter !== 'idle' && view.candidates.length" class="card candidates">
          <h2>待关联 {{ view.candidates.length }} 项</h2>
          <p>这些原生标签组的名称与保存记录不同，部分网址相同。请选择关联的记录，或独立导入。</p>
          <div v-for="candidate in view.candidates" :key="candidate.kind + candidate.nativeId" class="candidate">
            <strong :title="candidate.title">{{ candidate.title }}</strong>
            <small>窗口 {{ candidate.windowId }} · {{ candidate.kind === 'group' ? '标签组' : '标签页' }}</small>
            <div class="actions">
              <NButton v-for="match in candidate.matches" :key="match.id" size="tiny" tertiary :disabled="busy"
                @click="run({ type: 'library.resolve', kind: candidate.kind, nativeId: candidate.nativeId, id: match.id })">
                关联到 {{ match.title }}{{ match.tabCount === undefined ? '' : `（${match.tabCount} 页）` }}
              </NButton>
              <NButton size="tiny" secondary :disabled="busy"
                @click="run({ type: 'library.resolve', kind: candidate.kind, nativeId: candidate.nativeId })">独立导入</NButton>
            </div>
          </div>
        </section>

        <nav aria-label="标签状态">
          <NButton v-for="item in [{id: 'all', label: '全部'}, {id: 'open', label: '已打开'}, {id: 'parked', label: '已收纳'}, {id: 'idle', label: '收纳记录'}, {id: 'trash', label: '回收站'}] as const"
            :key="item.id" size="small" :type="filter === item.id ? 'primary' : 'default'" :aria-pressed="filter === item.id"
            @click="filter = item.id">{{ item.label }}</NButton>
        </nav>

        <section v-if="filter === 'trash'" class="card">
          <h2>回收站</h2>
          <p v-if="!view.trash.length" class="empty">回收站为空。</p>
          <ul v-else>
            <li v-for="entry in view.trash" :key="entry.id" class="trash-row">
              <div>
                <strong>{{ entry.title }}</strong>
                <small>{{ entry.kind === 'group' ? '标签组' : '标签页' }} · {{ entry.count }} 页 · {{ formatDate(entry.expiresAt) }} 到期</small>
                <small v-if="entry.openCount">{{ entry.openCount }} 页仍在浏览器中打开</small>
              </div>
              <div class="actions">
                <NButton size="tiny" :disabled="busy" @click="run({ type: 'library.trashRestore', id: entry.id })">恢复记录</NButton>
                <NButton v-if="entry.canRetryClose" size="tiny" secondary :disabled="busy"
                  @click="run({ type: 'library.trashRetry', id: entry.id })">重试关闭</NButton>
              </div>
            </li>
          </ul>
        </section>

        <section v-else-if="filter === 'idle'" class="card">
          <h2>今日自动收纳</h2>
          <p>{{ view.idle.settings.enabled ? '自动收纳已启用' : '自动收纳已关闭' }}</p>
          <p v-if="view.idle.settings.enabled && view.idle.graceUntil > Date.now()">宽限期至 {{ formatClock(view.idle.graceUntil) }}</p>
          <p v-if="!view.idle.batches.length" class="empty">今日暂无自动收纳。</p>
          <div v-for="batch in view.idle.batches" :key="batch.id" class="trash-row">
            <div class="group-header">
              <strong>{{ formatClock(batch.at) }} · {{ batch.tabs.length }} 页</strong>
              <NButton v-if="batch.tabs.some((tab) => tab.restorable)" size="tiny" secondary :disabled="busy"
                @click="previewIdleRestore(batch)">恢复此批</NButton>
            </div>
            <ul>
              <li v-for="tab in batch.tabs" :key="tab.id" class="history-tab">
                <span>{{ tab.title }}</span>
                <RestoreButton v-if="tab.restorable" :tab-title="tab.title" :disabled="busy"
                  @click="restore(tab.id, 'tab', [tab.id])" />
              </li>
            </ul>
          </div>
        </section>

        <template v-else>
          <NAlert v-if="reviews.length && filter !== 'open'" type="warning" class="notice">
            {{ reviews.length }} 条记录关闭来源待核对。
            <div class="actions">
              <NButton size="tiny" secondary type="error" :disabled="busy"
                @click="run({ type: 'library.trashReviews', ids: reviews.map((tab) => tab.id) })">全部移入回收站</NButton>
            </div>
          </NAlert>
          <p v-if="!groups.length && !ungrouped.length" class="empty">当前没有符合筛选条件的标签。</p>

          <section v-for="group in groups" :key="group.id" class="card">
            <div class="group-header">
              <div class="group-title">
                <NButton class="group-toggle" size="tiny" circle quaternary
                  :aria-expanded="!collapsedGroups.has(group.id)" :aria-controls="`group-content-${group.id}`"
                  :title="collapsedGroups.has(group.id) ? '展开分组' : '折叠分组'"
                  :aria-label="`${collapsedGroups.has(group.id) ? '展开分组' : '折叠分组'}：${group.title || '未命名组'}`"
                  @click="toggleGroup(group.id)">
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m9 6 6 6-6 6" />
                  </svg>
                </NButton>
                <span class="dot" :style="{ backgroundColor: colors[group.color] }" aria-hidden="true" />
                <div>
                  <h2>{{ group.title || '未命名组' }}</h2>
                  <small>{{ group.tabs.length }} 页 · {{ group.tabs.length && group.tabs.every((tab) => tab.status === 'PARKED')
                    ? '已收纳' : `已打开 ${group.tabs.length - missing(group).length} 页` }}</small>
                </div>
              </div>
              <NButton v-if="!collapsedGroups.has(group.id)" size="tiny" secondary
                :disabled="busy || !group.tabs.some((tab) => tab.status === 'OPEN')"
                title="关闭此分组的本机标签并保留记录"
                @click="run({ type: 'library.archive', target: { kind: 'group', id: group.id } })">全部休眠</NButton>
            </div>
            <div v-show="!collapsedGroups.has(group.id)" :id="`group-content-${group.id}`">
              <div class="actions group-actions">
                <NButton v-if="missing(group).length" size="tiny" secondary :disabled="busy"
                  @click="previewRestore(group)">{{ group.nativeId === undefined ? '恢复整组' : '恢复缺失页' }}</NButton>
                <NButton size="tiny" :disabled="busy"
                  @click="editIdle({ kind: 'group', id: group.id }, group.idleThreshold)">组闲置规则</NButton>
                <NButton size="tiny" type="error" quaternary :disabled="busy"
                  @click="run({ type: 'library.deletePreview', target: { kind: 'group', id: group.id } })">删除标签组</NButton>
              </div>
              <ul>
                <TabRow v-for="tab in group.tabs.filter(shows)" :key="tab.id" :tab="tab" :busy="busy"
                  @action="(action) => tabAction(tab, action)" />
              </ul>
            </div>
          </section>

          <section v-if="ungrouped.length" class="card">
            <h2>未分组页面</h2>
            <ul>
              <TabRow v-for="tab in ungrouped" :key="tab.id" :tab="tab" :busy="busy"
                @action="(action) => tabAction(tab, action)" />
            </ul>
          </section>
        </template>
      </template>

      <SyncDialog v-model:show="syncOpen" />
      <IdleDialog v-if="view" v-model:show="idleOpen" :settings="view.idle.settings" :acknowledged="view.idle.acknowledged"
        :target="idleTarget" :threshold="idleThreshold" @settings="updateIdle" @rule="updateIdleRule" />
      <NModal v-model:show="modalOpen" preset="dialog" :title="confirmation?.kind === 'idle' ? '恢复自动收纳批次' : '恢复标签组'" positive-text="确认恢复"
        negative-text="取消" :show-icon="false" @positive-click="confirmRestore">
        将在后台打开 {{ confirmation?.approved.length ?? 0 }} 个标签。
      </NModal>
      <NModal v-model:show="deleteOpen" preset="dialog" :title="deletion?.target.kind === 'group' ? '删除标签组' : '删除保存记录'"
        positive-text="移入回收站" negative-text="取消" :show-icon="false"
        :positive-button-props="{ type: 'error', disabled: busy || (deletion?.requiresBatchConfirmation && !batchConfirmed) }"
        @positive-click="confirmDelete">
        <p>「{{ deletion?.title }}」的 {{ deletion?.count ?? 0 }} 页保存记录将移入回收站，包含 {{ deletion?.openCount ?? 0 }} 个将关闭的本机页。{{ syncStatus?.provider ? '共享记录的删除会同步到 WebDAV。' : '' }}</p>
        <NCheckbox v-if="deletion?.requiresBatchConfirmation" v-model:checked="batchConfirmed">我确认批量删除这些记录</NCheckbox>
      </NModal>
      <NModal v-model:show="settingsOpen" preset="dialog" title="删除设置" positive-text="保存"
        negative-text="取消" :show-icon="false" @positive-click="saveSettings">
        <label class="setting">新删除记录保留期
          <NSelect v-model:value="settingsDraft.retentionDays" :options="[7, 30, 90].map(days => ({ label: `${days} 天`, value: days }))" />
        </label>
        <label class="setting">批量确认页数
          <NInputNumber v-model:value="settingsDraft.batchCount" :min="2" :precision="0" />
        </label>
        <label class="setting">批量确认比例（%）
          <NInputNumber v-model:value="settingsDraft.batchPercent" :min="1" :max="100" :precision="0" />
        </label>
        <p>删除标签组涉及至少两页时，达到任一阈值便会触发额外确认。</p>
      </NModal>
    </main>
  </NConfigProvider>
</template>

<style scoped>
:global(body) {
  --tn-text-muted: #535D76;
  --tn-divider: #EAEDF5;
  margin: 0;
  background: #F5F6FB;
  color: #1A2035;
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
main { padding: 18px 14px 24px; }
header, .group-header, .group-title, .actions, nav { display: flex; align-items: center; gap: 8px; }
header, .group-header { justify-content: space-between; }
header { flex-wrap: wrap; margin-bottom: 16px; }
h1 { display: flex; align-items: center; gap: 5px; margin: 0; font-size: 23px; letter-spacing: -.5px; }
.header-actions { margin-top: 0; }
h2 { margin: 0; font-size: 15px; overflow-wrap: anywhere; }
small { color: var(--tn-text-muted); }
nav { margin: 0 0 12px; flex-wrap: wrap; }
.card { margin: 0 0 12px; padding: 12px; background: #fff; border: 1px solid #E0E4F0; border-radius: 12px; }
.notice { margin: 0 0 12px; }
.status, .empty { color: var(--tn-text-muted); }
.group-toggle { flex: 0 0 auto; }
.group-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.dot { width: 9px; height: 9px; flex: 0 0 auto; border-radius: 50%; }
ul { margin: 7px 0 0; padding: 0; list-style: none; }
.candidate strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.trash-row { padding: 7px 0; border-top: 1px solid var(--tn-divider); }
.trash-row small { display: block; }
.group-actions { margin-top: 7px; }
.history-tab { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 0; }
.setting { display: block; margin: 9px 0; }
.setting > * { margin-top: 4px; }
.candidate + .candidate { margin-top: 9px; padding-top: 8px; border-top: 1px solid var(--tn-divider); }
.candidate small { display: block; }
.actions { flex-wrap: wrap; margin-top: 5px; }
</style>

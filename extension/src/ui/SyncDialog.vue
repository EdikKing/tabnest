<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal, NPopconfirm, NSelect, NSwitch } from 'naive-ui'
import { davPermission, davSyncIntervals, defaultDavPreferences, normalizeConfig, providers } from '../webdav-model'
import type { DavConflict, DavPreferences, DavPreview, DavRequest, DavResponse, DavView, Provider } from '../webdav-model'

const show = defineModel<boolean>('show', { required: true })
const state = ref<DavView>({ status: 'local', pending: false, conflicts: [] })
const preview = ref<DavPreview>()
const provider = ref<Provider | null>(null)
const drafts = reactive({ jianguoyun: blank(), koofr: blank(), nextcloud: blank(), custom: blank() })
const selected = computed(() => providers[provider.value ?? 'custom'])
const draft = computed(() => drafts[provider.value ?? 'custom'])
const busy = ref(false)
const error = ref('')
const upgradePassphrase = ref('')
const options = Object.entries(providers).map(([value, item]) => ({ value, label: item.label }))
const intervals = davSyncIntervals.map(value => ({ value, label: `${value} 分钟` }))
const preferences = computed(() => state.value.preferences ?? defaultDavPreferences)
const statuses: Record<DavView['status'], string> = {
  local: '使用本机资料库', ready: 'WebDAV 已启用', offline: '离线，修改保留在本机',
  paused: '同步已暂停', conflict: '需要核对同步冲突',
}
const fieldLabels: Record<string, string> = {
  title: '标题', color: '颜色', order: '顺序', url: '网址', groupId: '所属标签组', record: '记录内容',
  members: '删除与另一端的标签成员变化冲突',
  merged: '合并前的本机记录有新改动',
}

const statusLabel = computed(() => statuses[state.value.status])
const providerLabel = computed(() => state.value.provider ? providers[state.value.provider].label : '')
const fieldLabel = (conflict: DavConflict) => fieldLabels[conflict.field] ?? '记录'

function blank() { return { url: '', username: '', password: '', passphrase: '' } }

function clearTest() {
  preview.value = undefined
  error.value = ''
}
watch([provider, () => draft.value.url, () => draft.value.username,
  () => draft.value.password, () => draft.value.passphrase], clearTest)

function config() {
  if (!provider.value) throw new Error('请选择同步服务。')
  return normalizeConfig({ provider: provider.value, ...draft.value })
}

async function send(request: DavRequest) {
  const result: DavResponse = await chrome.runtime.sendMessage(request)
  if (!result.ok) throw new Error(result.error)
  if (result.view) state.value = result.view
  return result
}

async function run<T>(work: () => Promise<T>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    return await work()
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '同步请求失败。'
  } finally {
    busy.value = false
  }
}

async function test() {
  void run(async () => {
    preview.value = undefined
    const target = config()
    if (!await chrome.permissions.request({ origins: [davPermission(target)] })) {
      throw new Error('需要授权访问选定主机，才能测试连接。')
    }
    preview.value = (await send({ type: 'dav.test', config: target })).preview
  })
}

async function enable() {
  void run(async () => {
    if (!preview.value) return
    const ticket = preview.value.ticket
    preview.value = undefined
    await send({ type: 'dav.enable', config: config(), ticket })
    draft.value.password = ''
    draft.value.passphrase = ''
  })
}

async function protect() {
  void run(async () => {
    await send({ type: 'dav.protect', passphrase: upgradePassphrase.value })
    upgradePassphrase.value = ''
  })
}

function choose(conflict: DavConflict, use: 'local' | 'cloud') {
  void run(() => send({ type: 'dav.choose', key: conflict.key, choice: { signature: conflict.signature, use } }))
}

function setPreferences(preferences: Partial<DavPreferences>) {
  void run(() => send({ type: 'dav.preferences', preferences }))
}

function describe(value: unknown) {
  if (value === null || value === undefined || value === '') return '无'
  if (typeof value !== 'object') return String(value)
  const record = value as { removed?: unknown; fields?: { title?: string; url?: string; order?: number; color?: string; groupId?: string } }
  const details = record.fields
  return [record.removed ? '已删除' : '保留记录', details?.title, details?.url, details?.color,
    details?.order === undefined ? undefined : `顺序 ${details.order + 1}`,
    details?.groupId ? `组 ${details.groupId}` : undefined].filter(Boolean).join(' · ')
}

function update(event: { type?: string }) {
  if (show.value && event.type === 'library.changed') void send({ type: 'dav.view' }).catch(() => {})
}
watch(show, (open) => {
  if (open) void send({ type: 'dav.view' }).catch(() => {})
  else {
    clearTest()
    for (const item of Object.values(drafts)) {
      item.password = ''
      item.passphrase = ''
    }
    upgradePassphrase.value = ''
  }
})
onMounted(() => chrome.runtime.onMessage.addListener(update))
onUnmounted(() => chrome.runtime.onMessage.removeListener(update))
</script>

<template>
  <NModal v-model:show="show" preset="card" title="数据同步" style="width: min(440px, 94vw)">
    <NAlert v-if="error || state?.error" type="warning" role="alert">{{ error || state?.error }}</NAlert>
    <form v-if="!state?.provider" class="sync-form" @submit.prevent="test">
      <p>默认使用本机资料库。你可以连接自己的 WebDAV，在多台设备间同步保存的标签。</p>
      <label>同步服务
        <NSelect v-model:value="provider" :disabled="busy" :options="options" placeholder="选择 WebDAV 服务" />
      </label>
      <template v-if="provider">
        <label v-if="!selected.url">WebDAV 地址
          <NInput v-model:value="draft.url" :disabled="busy" :input-props="{ name: 'dav-url' }"
            placeholder="https://example.com/webdav/" />
          <small>{{ selected.addressHelp }}</small>
        </label>
        <label>{{ selected.account }}
          <NInput v-model:value="draft.username" :disabled="busy" :input-props="{ name: 'dav-user', autocomplete: 'username' }" />
        </label>
        <label>{{ provider === 'custom' ? 'WebDAV 密码' : '应用密码' }}
          <NInput v-model:value="draft.password" type="password" :disabled="busy"
            :input-props="{ name: 'dav-password', autocomplete: 'current-password' }" />
          <small>{{ selected.passwordHelp }}</small>
        </label>
        <label>同步口令
          <NInput v-model:value="draft.passphrase" type="password" show-password-on="click" :disabled="busy"
            :input-props="{ name: 'dav-passphrase', autocomplete: 'off', maxlength: 256 }" />
          <small>用至少 16 个字符设置专用口令。同一资料库的设备须使用同一口令，请自行妥善保存。</small>
        </label>
        <a v-if="selected.guide" :href="selected.guide" target="_blank" rel="noopener noreferrer">查看{{ selected.label }}官方配置说明</a>
        <small>测试会通过 HTTPS 向选定服务发送 WebDAV 登录凭据，并读取现有资料和创建临时测试文件。启用后，保存的标题、网址和分组会加密同步到测试通过的目录。</small>
        <div class="actions">
          <NButton attr-type="submit" :loading="busy" :disabled="busy">同意并测试连接</NButton>
          <NButton v-if="preview" type="primary" :disabled="busy" @click="enable">{{ preview.cloud ? '确认合并并启用' : '同意并启用同步' }}</NButton>
        </div>
        <NAlert v-if="preview" type="info" role="status">
          连接测试通过。
          <small>同步目录 · {{ preview.url }}</small>
          <div>本机将同步 {{ preview.local.groups }} 组、{{ preview.local.tabs }} 页。</div>
          <div v-if="preview.cloud">云端有 {{ preview.cloud.groups }} 组、{{ preview.cloud.tabs }} 页。确认后会合并现有资料。</div>
          <div v-else>此目录还没有 TabNest 资料。启用后会创建同步文件。</div>
          <div v-if="preview.legacy">当前云端文件将升级为加密格式。其他设备需要更新 TabNest 并输入相同口令。</div>
        </NAlert>
      </template>
    </form>
    <section v-else class="sync-form">
      <div>
        <strong>{{ statusLabel }}</strong>
        <small>{{ providerLabel }} · {{ state.url }}</small>
        <small v-if="state.pending">有本机改动待同步</small>
        <small v-if="state.lastSyncAt">最近同步 {{ new Date(state.lastSyncAt).toLocaleString('zh-CN') }}</small>
      </div>
      <form v-if="state.needsPassphrase" class="sync-form" @submit.prevent="protect">
        <p>旧连接已暂停。设置同步口令后，TabNest 会读取原目录，合并资料并将云端当前文件升级为加密格式。其他设备需要更新 TabNest 并输入相同口令。</p>
        <label>同步口令
          <NInput v-model:value="upgradePassphrase" type="password" show-password-on="click" :disabled="busy"
            :input-props="{ name: 'dav-upgrade-passphrase', autocomplete: 'off', maxlength: 256 }" />
          <small>使用至少 16 个字符，请自行妥善保存口令。</small>
        </label>
        <div><NButton attr-type="submit" type="primary" :loading="busy" :disabled="busy">同意并升级同步</NButton></div>
      </form>
      <template v-else>
      <div class="sync-switch">
        <span id="dav-auto-label">自动同步</span>
        <NSwitch aria-labelledby="dav-auto-label" :value="preferences.automatic" :disabled="busy"
          @update:value="automatic => setPreferences({ automatic })" />
      </div>
      <label>同步间隔
        <NSelect :value="preferences.intervalMinutes" :options="intervals" :disabled="busy || !preferences.automatic"
          @update:value="intervalMinutes => setPreferences({ intervalMinutes })" />
        <small v-if="preferences.automatic">按此间隔检查云端。本机改动也会触发同步。</small>
        <small v-else>只在点击「立即同步」时同步。</small>
      </label>
      </template>
      <div class="actions">
        <NButton v-if="!state.needsPassphrase" size="small" :disabled="busy" @click="run(() => send({ type: 'dav.now' }))">立即同步</NButton>
        <NPopconfirm @positive-click="run(() => send({ type: 'dav.disconnect' }))">
          <template #trigger><NButton size="small" :disabled="busy">断开同步</NButton></template>
          本机保存记录将保留。再次连接时需要重新测试并合并。
        </NPopconfirm>
      </div>
      <section v-if="!state.needsPassphrase && state.conflicts.length">
        <h3>待核对的修改</h3>
        <small v-if="!preferences.automatic">选好版本后，点击「立即同步」应用选择。</small>
        <article v-for="conflict in state.conflicts" :key="conflict.key">
          <strong>{{ conflict.title }} · {{ fieldLabel(conflict) }}</strong>
          <small>本机 · {{ describe(conflict.local) }}</small>
          <small>云端 · {{ describe(conflict.cloud) }}</small>
          <div class="actions">
            <NButton size="tiny" :type="conflict.selected === 'local' ? 'primary' : 'default'" :disabled="busy"
              @click="choose(conflict, 'local')">保留本机版本</NButton>
            <NButton size="tiny" :type="conflict.selected === 'cloud' ? 'primary' : 'default'" :disabled="busy"
              @click="choose(conflict, 'cloud')">保留云端版本</NButton>
          </div>
        </article>
      </section>
    </section>
  </NModal>
</template>

<style scoped>
.sync-form { display: grid; gap: 12px; margin-top: 8px; }
.sync-form p { margin: 0; }
label { display: grid; gap: 4px; }
small { display: block; color: var(--tn-text-muted); overflow-wrap: anywhere; }
a { color: #3946ec; justify-self: start; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; }
.sync-switch { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
article { display: grid; gap: 4px; padding: 8px 0; border-top: 1px solid var(--tn-divider); }
</style>

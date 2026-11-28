<script setup lang="ts">
import { ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal } from 'naive-ui'
import type { SnapshotInfo, SnapshotPreview, SyncRequest, SyncResponse } from '../sync-model'

const show = defineModel<boolean>('show', { required: true })
const list = ref<SnapshotInfo[]>([])
const preview = ref<SnapshotPreview>()
const opId = ref('')
const label = ref('')
const busy = ref(false)
const message = ref('')
const error = ref('')
const hasMore = ref(false)
const reasons: Record<SnapshotInfo['reason'], string> = {
  manual: '手动创建', periodic: '定时快照', before_delete: '删除前', before_restore: '恢复前',
}
const reasonLabel = (item: SnapshotInfo) => reasons[item.reason]
const timeLabel = (item: SnapshotInfo) => new Date(item.createdAt).toLocaleString('zh-CN')

async function run(request: SyncRequest) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  message.value = ''
  try {
    const result: SyncResponse = await chrome.runtime.sendMessage(request)
    if (!result.ok) throw new Error(result.error)
    if (result.snapshots) {
      const more = request.type === 'sync.snapshots' && request.before
      list.value = more ? [...list.value, ...result.snapshots] : result.snapshots
      hasMore.value = result.snapshots.length === 50
    }
    if (result.snapshot) {
      preview.value = result.snapshot
      opId.value = crypto.randomUUID()
    }
    if (request.type === 'sync.snapshotCreate') {
      message.value = '快照已保存。'
      label.value = ''
    }
    if (request.type === 'sync.snapshotRestore') {
      message.value = '已提交恢复，两端将同步该版本。'
      preview.value = undefined
    }
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '操作失败。'
  } finally {
    busy.value = false
  }
}

function restore() {
  const target = preview.value
  if (!target) return
  void run({ type: 'sync.snapshotRestore', id: target.id, opId: opId.value,
    expectedSeq: target.expectedSeq, generation: target.generation })
}

watch(show, (open) => {
  if (open) {
    preview.value = undefined
    list.value = []
    void run({ type: 'sync.snapshots' })
  }
})
</script>

<template>
  <NModal v-model:show="show" preset="card" title="历史快照" style="width: min(440px, 94vw)">
    <NAlert v-if="error" type="warning">{{ error }}</NAlert>
    <p v-if="message" role="status">{{ message }}</p>
    <div v-if="preview">
      <p>{{ timeLabel(preview) }} · {{ reasonLabel(preview) }} · {{ preview.count }} 条保存记录</p>
      <p>恢复会将这些记录写为共享新版本。当前已打开的页面保留，快照之后新增的记录也会保留。</p>
      <ul class="items">
        <li v-for="record in preview.records" :key="record.kind + record.id">
          {{ record.kind === 'group' ? '标签组' : '标签页' }} · {{ record.fields.title || record.fields.url || '未命名' }}
        </li>
      </ul>
      <div class="actions">
        <NButton size="small" type="primary" :disabled="busy || !preview.count" @click="restore">确认恢复</NButton>
        <NButton size="small" :disabled="busy" @click="preview = undefined">返回</NButton>
      </div>
    </div>
    <template v-else>
      <div class="actions">
        <NInput v-model:value="label" size="small" :maxlength="60" placeholder="快照名称（可选）" />
        <NButton size="small" type="primary" :disabled="busy" @click="run({ type: 'sync.snapshotCreate', label })">创建快照</NButton>
      </div>
      <p v-if="!busy && !list.length">暂无历史快照。</p>
      <ul class="items">
        <li v-for="item in list" :key="item.id">
          <span>{{ item.label || reasonLabel(item) }} · {{ timeLabel(item) }} · {{ item.count }} 条</span>
          <NButton size="tiny" :disabled="busy" @click="run({ type: 'sync.snapshotPreview', id: item.id })">预览</NButton>
        </li>
      </ul>
      <NButton v-if="hasMore" size="small" :disabled="busy" @click="run({ type: 'sync.snapshots', before: list.at(-1)?.id })">查看更早记录</NButton>
    </template>
  </NModal>
</template>

<style scoped>
.actions, li { display: flex; align-items: center; gap: 8px; }
.actions { margin-top: 8px; }
li { justify-content: space-between; padding: 5px 0; overflow-wrap: anywhere; }
.items { max-height: 46vh; overflow: auto; padding-inline-start: 4px; }
</style>

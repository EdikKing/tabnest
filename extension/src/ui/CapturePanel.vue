<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NAlert, NButton, NInput, NTag } from 'naive-ui'
import type { CaptureRequest, CaptureResponse, ViewState } from '../model'

const current = ref<ViewState>()
const label = ref('')
const status = ref('')
const error = ref('')
const busy = ref(false)

const groupNames = computed(() => new Map(
  current.value?.snapshot.groups.map((group) => [group.id, group.title || '未命名组']),
))

async function run(request: CaptureRequest) {
  busy.value = true
  error.value = ''
  status.value = ''
  try {
    const response: CaptureResponse = await chrome.runtime.sendMessage(request)
    if (!response.ok) throw new Error(response.error)

    if (Array.isArray(response.data)) {
      const lines = response.data.map((event) => JSON.stringify(event)).join('\n')
      const url = URL.createObjectURL(new Blob([lines + '\n'], { type: 'application/x-ndjson' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'TabNest-M0-events.jsonl'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      status.value = `已导出 ${response.data.length} 条事件。`
    } else {
      current.value = response.data
      if (request.type === 'mark') {
        status.value = '用例已标记。'
        label.value = ''
      } else if (request.type === 'snapshot') {
        status.value = '快照已保存。'
      } else {
        status.value = '模拟收纳已执行。'
      }
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}

onMounted(() => run({ type: 'snapshot', label: '打开侧边栏' }))
</script>

<template>
  <main>
    <h1>TabNest M0</h1>
    <p>仅采集 <code>127.0.0.1:4178/m0/</code> 下的测试页。</p>

    <label for="case-label">用例标记</label>
    <NInput v-model:value="label" :input-props="{ id: 'case-label' }" :maxlength="120" />
    <div class="actions">
      <NButton type="primary" :disabled="busy" @click="run({ type: 'snapshot', label })">采集快照</NButton>
      <NButton :disabled="busy || !label.trim()" @click="run({ type: 'mark', label })">写入标记</NButton>
      <NButton :disabled="busy" @click="run({ type: 'export' })">导出 JSONL</NButton>
    </div>
    <NAlert v-if="error" type="error">{{ error }}</NAlert>
    <p v-if="status" role="status">{{ status }}</p>

    <template v-if="current">
      <h2>原生标签组</h2>
      <ul v-if="current.snapshot.groups.length" class="groups">
        <li v-for="group in current.snapshot.groups" :key="group.id">
          <strong>{{ group.title || '未命名组' }}</strong>
          <NTag size="small">{{ group.color }}</NTag>
          <span>组 {{ group.id }} · 窗口 {{ group.windowId }} · {{ group.collapsed ? '已折叠' : '已展开' }}</span>
        </li>
      </ul>
      <p v-else>当前没有包含测试页的标签组。</p>

      <h2>测试标签页</h2>
      <ul v-if="current.snapshot.tabs.length" class="tabs">
        <li v-for="tab in current.snapshot.tabs" :key="tab.id">
          <strong>{{ tab.page }}</strong>
          <NTag v-if="tab.active" size="small" type="success">活动</NTag>
          <span>{{ groupNames.get(tab.groupId) ?? '未分组' }} · 窗口 {{ tab.windowId }} · 标签 {{ tab.id }}</span>
          <span><code>lastAccessed</code> {{ tab.lastAccessed ?? '缺失' }}</span>
          <NButton size="tiny" :disabled="busy" @click="run({ type: 'archive', tabId: tab.id })">模拟收纳</NButton>
        </li>
      </ul>
      <p v-else>当前没有打开测试页。</p>

      <h2>近期事件</h2>
      <details v-for="event in [...current.events].reverse()" :key="event.seq">
        <summary>#{{ event.seq }} {{ event.type }}</summary>
        <pre>{{ JSON.stringify(event, null, 2) }}</pre>
      </details>
    </template>
  </main>
</template>

<style scoped>
:global(body) {
  margin: 0;
  background: #f7f8fa;
  color: #19212a;
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

main { padding: 16px; }
h1 { margin: 0 0 4px; font-size: 22px; }
h2 { margin: 22px 0 8px; font-size: 16px; }
p { margin: 6px 0 12px; }
label { display: block; margin-bottom: 4px; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 9px 0; }
ul { margin: 0; padding: 0; list-style: none; }
li { padding: 8px 0; border-bottom: 1px solid #e1e5e9; }
li span { display: block; }
li strong { margin-right: 8px; }
.tabs :deep(.n-button) { margin-top: 5px; }
details { padding: 3px 0; }
pre { overflow: auto; padding: 8px; background: #fff; }
</style>

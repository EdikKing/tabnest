<script setup lang="ts">
import { computed } from 'vue'
import { NButton, NTag } from 'naive-ui'
import RestoreButton from './RestoreButton.vue'
import type { SavedTab } from '../library-model'
import { needsCloseReview } from '../library-model'

const props = defineProps<{ tab: SavedTab; busy: boolean }>()
const emit = defineEmits<{ action: [key: 'open' | 'archive' | 'delete'] }>()
const inReview = computed(() => needsCloseReview(props.tab))
const status = computed(() => inReview.value ? '关闭来源待核对'
  : props.tab.closePending ? '关闭待核对' : props.tab.closeReason === 'AUTO_IDLE' ? '闲置收纳'
    : props.tab.status === 'OPEN' ? '已打开' : '已收纳')
const deleteLabel = computed(() => props.tab.status === 'OPEN' ? '移入回收站并关闭本机标签' : '移入回收站')
const formatTime = (time: number) => new Date(time).toLocaleString('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})
</script>

<template>
  <li>
    <div class="title">
      <strong :title="tab.title">{{ tab.title }}</strong>
      <small :title="tab.url">{{ tab.url }}</small>
      <small v-if="tab.syncedUrlPending">同步地址已更新，当前页面仍保持打开</small>
      <small v-if="tab.idle.lastUsedAt">最后使用 {{ formatTime(tab.idle.lastUsedAt) }}</small>
      <small v-if="tab.status === 'OPEN' && tab.idle.eligibleAt">预计 {{ formatTime(tab.idle.eligibleAt) }} 后收纳</small>
      <small v-else-if="tab.status === 'OPEN' && tab.idle.protection && tab.idle.protection !== '自动收纳已关闭'">{{ tab.idle.protection }}</small>
      <NTag size="small" :type="inReview || tab.closePending ? 'warning' : tab.status === 'OPEN' ? 'success' : 'default'">
        {{ status }}
      </NTag>
    </div>
    <NButton v-if="tab.status === 'OPEN'" size="tiny" circle quaternary :disabled="busy"
      title="定位" :aria-label="`定位：${tab.title}`" @click="emit('action', 'open')">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="7" />
        <circle cx="12" cy="12" r="2" />
        <path d="M12 2v3m0 14v3M2 12h3m14 0h3" />
      </svg>
    </NButton>
    <RestoreButton v-else :tab-title="tab.title" :disabled="busy" @click="emit('action', 'open')" />
    <NButton v-if="tab.status === 'OPEN'" size="tiny" circle quaternary
      :disabled="busy || tab.closePending" title="休眠（关闭并保留）" :aria-label="`休眠（关闭并保留）：${tab.title}`"
      @click="emit('action', 'archive')">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M20.2 15.3A8.7 8.7 0 0 1 8.7 3.8a8.7 8.7 0 1 0 11.5 11.5Z" />
      </svg>
    </NButton>
    <NButton size="tiny" circle quaternary type="error" :disabled="busy" :title="deleteLabel"
      :aria-label="`${deleteLabel}：${tab.title}`" @click="emit('action', 'delete')">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 3v7m4-7v7" />
      </svg>
    </NButton>
  </li>
</template>

<style scoped>
li { display: flex; align-items: center; gap: 6px; padding: 7px 0; border-top: 1px solid var(--tn-divider); }
li:last-child { padding-bottom: 0; }
.title { flex: 1; min-width: 0; }
.title strong, .title small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.title small { color: var(--tn-text-muted); }
.n-tag { margin-top: 3px; }
</style>

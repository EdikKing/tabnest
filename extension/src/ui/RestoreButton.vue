<script setup lang="ts">
import { NButton } from 'naive-ui'

defineProps<{ tabTitle: string; disabled: boolean }>()
const emit = defineEmits<{ click: [] }>()
</script>

<template>
  <NButton size="tiny" circle quaternary :disabled="disabled" title="恢复"
    :aria-label="`恢复：${tabTitle}`" @click="emit('click')">
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 11a9 9 0 1 1 2.6 7.4M3 5v6h6" />
    </svg>
  </NButton>
</template>

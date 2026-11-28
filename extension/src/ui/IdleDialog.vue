<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NCheckbox, NInput, NInputNumber, NModal, NSelect } from 'naive-ui'
import type { IdleSettings, IdleThreshold, RecordTarget } from '../library-model'

const props = defineProps<{
  settings: IdleSettings
  acknowledged: boolean
  target?: RecordTarget
  threshold: IdleThreshold
}>()
const show = defineModel<boolean>('show', { required: true })
const emit = defineEmits<{
  settings: [settings: IdleSettings, acknowledged: boolean]
  rule: [target: RecordTarget, threshold: IdleThreshold]
}>()

const presets = [
  { value: 60, label: '1 小时' }, { value: 360, label: '6 小时' }, { value: 1440, label: '1 天' },
  { value: 4320, label: '3 天' }, { value: 10080, label: '7 天' }, { value: 43200, label: '30 天' },
]
const suggested = ['docs.google.com', 'meet.google.com', 'zoom.us']
const draft = ref<IdleSettings>({ ...props.settings })
const domains = ref('')
const selection = ref<number | 'inherit' | 'never' | 'custom'>('inherit')
const custom = ref<number | null>(30)
const accepted = ref(false)
const thresholdOptions = computed(() => [
  ...(props.target ? [{ value: 'inherit', label: '继承上级阈值' }] : []),
  ...(props.target?.kind === 'tab' ? [{ value: 'never', label: '永不自动收纳' }] : []),
  ...presets,
  { value: 'custom', label: '自定义' },
])
const selectedThreshold = computed(() => selection.value === 'inherit' ? null
  : selection.value === 'custom' ? custom.value : selection.value)
const needsConsent = computed(() => !props.target && draft.value.enabled && !props.acknowledged)
const invalid = computed(() => (selection.value === 'custom' && !((custom.value ?? 0) >= 30))
  || (needsConsent.value && !accepted.value))

watch(show, (visible) => {
  if (!visible) return
  draft.value = { ...props.settings }
  domains.value = props.settings.excludedDomains.join('\n')
  accepted.value = false
  const value = props.target ? props.threshold : props.settings.thresholdMinutes
  if (value === null || value === 'never') selection.value = value ?? 'inherit'
  else if (presets.some((item) => item.value === value)) selection.value = value
  else {
    selection.value = 'custom'
    custom.value = value
  }
}, { immediate: true })

function addDomain(domain: string) {
  const items = domains.value.split(/[\s,，]+/).filter(Boolean)
  domains.value = [...new Set([...items, domain])].join('\n')
}

function save() {
  if (invalid.value) return false
  const value = selectedThreshold.value
  if (props.target) emit('rule', props.target, value)
  else if (typeof value === 'number') {
    emit('settings', { ...draft.value, thresholdMinutes: value, excludedDomains: domains.value.split(/[\s,，]+/).filter(Boolean) }, accepted.value)
  }
}
</script>

<template>
  <NModal v-model:show="show" preset="dialog" :title="target ? (target.kind === 'tab' ? '单页闲置规则' : '标签组闲置规则') : '闲置自动收纳'"
    positive-text="保存" negative-text="取消" :show-icon="false" :positive-button-props="{ disabled: invalid }" @positive-click="save">
    <NCheckbox v-if="!target" v-model:checked="draft.enabled">启用自动收纳</NCheckbox>
    <label class="setting">{{ target ? '收纳阈值' : '全局收纳阈值' }}
      <NSelect v-model:value="selection" :options="thresholdOptions" />
    </label>
    <label v-if="selection === 'custom'" class="setting">分钟（至少 30）
      <NInputNumber v-model:value="custom" :min="30" :precision="0" />
    </label>
    <template v-if="!target">
      <label class="setting">启动宽限期（分钟）
        <NInputNumber v-model:value="draft.graceMinutes" :min="1" :max="60" :precision="0" />
      </label>
      <label class="setting">每批最多收纳页数
        <NInputNumber v-model:value="draft.maxPerBatch" :min="1" :max="50" :precision="0" />
      </label>
      <NCheckbox v-model:checked="draft.includeUngrouped">纳入未分组页面</NCheckbox>
      <label class="setting">排除域名
        <NInput v-model:value="domains" type="textarea" placeholder="每行一个域名，包含其子域" :autosize="{ minRows: 2, maxRows: 4 }" />
      </label>
      <div class="suggestions">
        <NButton v-for="domain in suggested" :key="domain" size="tiny" @click="addDomain(domain)">添加 {{ domain }}</NButton>
      </div>
      <div v-if="needsConsent" class="consent">
        <p>自动收纳会关闭本机页面。重新打开时可能无法找回未提交的表单或文档，请为重要站点添加排除规则。</p>
        <NCheckbox v-model:checked="accepted">我了解自动收纳的影响</NCheckbox>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.setting { display: block; margin: 8px 0; }
.setting > * { margin-top: 3px; }
.suggestions { display: flex; flex-wrap: wrap; gap: 4px; }
.consent { margin-top: 10px; padding: 7px; background: #fff5df; border-radius: 5px; }
.consent p { margin: 0 0 5px; }
</style>

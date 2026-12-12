<script setup lang="ts">
defineProps<{
  label: string
  value: string
  unit?: string
  hint?: string
  tone?: 'accent' | 'amber' | 'red'
  compact?: boolean
}>()
</script>

<template>
  <div class="ui-stat" :class="[tone ? `ui-stat--${tone}` : '', { 'ui-stat--compact': compact }]">
    <span class="ui-stat__label">{{ label }}</span>
    <span class="ui-stat__value">
      {{ value }}<span v-if="unit" class="ui-stat__unit">{{ unit }}</span>
    </span>
    <span v-if="hint" class="ui-stat__hint">{{ hint }}</span>
  </div>
</template>

<script setup lang="ts">
defineProps<{ modelValue: boolean; disabled?: boolean; hint?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
</script>

<template>
  <button
    type="button"
    role="switch"
    class="ui-switch"
    :aria-checked="modelValue"
    :disabled="disabled"
    @click="emit('update:modelValue', !modelValue)"
  >
    <span class="ui-switch__text">
      <span><slot /></span>
      <span v-if="hint" class="ui-switch__hint">{{ hint }}</span>
    </span>
    <span class="ui-switch__track"><span class="ui-switch__thumb" /></span>
  </button>
</template>

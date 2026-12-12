<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    modelValue: number
    min: number
    max: number
    step?: number
    disabled?: boolean
    /** What the slider sets, for screen readers. */
    label?: string
    /** The value as text, for screen readers ("17:30", "45 %"). */
    valueText?: string
  }>(),
  { step: 1, disabled: false }
)
const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

const share = computed(() => {
  const span = props.max - props.min
  if (!(span > 0)) return 0
  return Math.min(Math.max((props.modelValue - props.min) / span, 0), 1)
})

function onInput(event: Event) {
  emit('update:modelValue', Number((event.target as HTMLInputElement).value))
}
</script>

<template>
  <input
    class="ui-slider"
    type="range"
    :min="min"
    :max="max"
    :step="step"
    :value="modelValue"
    :disabled="disabled"
    :aria-label="label"
    :aria-valuetext="valueText"
    :style="{ '--ui-p': share }"
    @input="onInput"
  />
</template>

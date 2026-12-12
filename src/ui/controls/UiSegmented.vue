<script setup lang="ts" generic="T extends string | number">
import UiIcon, { type UiIconName } from './UiIcon.vue'

/**
 * One choice out of a few: a joined bar (`segmented`) or loose pills (`chips`).
 * With `chips`, no option need be the current one (presets of a slider).
 */
withDefaults(
  defineProps<{
    modelValue: T | null
    options: ReadonlyArray<{ id: T; label: string; icon?: UiIconName; title?: string }>
    variant?: 'segmented' | 'chips'
    /** Icon above the label. */
    stack?: boolean
    disabled?: boolean
    label?: string
  }>(),
  { variant: 'segmented', stack: false, disabled: false }
)
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()
</script>

<template>
  <div
    role="radiogroup"
    :aria-label="label"
    :class="[
      variant === 'chips' ? 'ui-chips' : 'ui-seg',
      {
        'ui-seg--stack': stack,
        'ui-seg--disabled': disabled && variant !== 'chips',
        'ui-chips--disabled': disabled && variant === 'chips'
      }
    ]"
  >
    <button
      v-for="option in options"
      :key="option.id"
      type="button"
      role="radio"
      :class="variant === 'chips' ? 'ui-chip' : 'ui-seg__item'"
      :aria-checked="option.id === modelValue"
      :title="option.title"
      :disabled="disabled"
      @click="emit('update:modelValue', option.id)"
    >
      <UiIcon v-if="option.icon" :name="option.icon" :size="stack ? 20 : 16" />
      <span>{{ option.label }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import UiIcon, { type UiIconName } from './UiIcon.vue'

/**
 * The frame of a panel: a title bar with a close button over a body that
 * scrolls when the screen is too low for it. What is cut off fades out at the
 * edge, so it shows there is more.
 */
defineProps<{ title: string; icon?: UiIconName; note?: string }>()
defineEmits<{ close: [] }>()

const body = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const above = ref(false)
const below = ref(false)
let observer: ResizeObserver | null = null

function measure() {
  const el = body.value
  if (!el) return
  above.value = el.scrollTop > 1
  below.value = el.scrollTop + el.clientHeight < el.scrollHeight - 1
}

onMounted(() => {
  measure()
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(measure)
  if (body.value) observer.observe(body.value)
  if (content.value) observer.observe(content.value)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <section class="ui-panel ui-glass" :aria-label="title">
    <header class="ui-panel__head">
      <UiIcon v-if="icon" :name="icon" class="ui-panel__icon" />
      <h2 class="ui-panel__title">{{ title }}</h2>
      <span v-if="note" class="ui-panel__note">{{ note }}</span>
      <slot name="head" />
      <button type="button" class="ui-btn ui-btn--icon ui-panel__close" aria-label="关闭" title="关闭（Esc）" @click="$emit('close')">
        <UiIcon name="close" :size="18" />
      </button>
    </header>
    <div
      ref="body"
      class="ui-panel__body ui-scroll"
      :class="{ 'ui-panel__body--above': above, 'ui-panel__body--below': below }"
      @scroll.passive="measure"
    >
      <div ref="content"><slot /></div>
    </div>
  </section>
</template>

<style>
.ui-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.ui-panel__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 46px;
  padding: 0 8px 0 16px;
  border-bottom: 1px solid var(--ui-line);
}

.ui-panel__icon {
  color: var(--ui-accent);
}

.ui-panel__title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.ui-panel__note {
  font-size: 12px;
  color: var(--ui-text-3);
}

.ui-panel__close {
  margin-left: auto;
}

.ui-panel__body {
  flex: 1 1 auto;
  min-height: 0;
  --ui-fade-top: 0px;
  --ui-fade-bottom: 0px;
  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent 0,
    #000 var(--ui-fade-top),
    #000 calc(100% - var(--ui-fade-bottom)),
    transparent 100%
  );
  mask-image: linear-gradient(
    to bottom,
    transparent 0,
    #000 var(--ui-fade-top),
    #000 calc(100% - var(--ui-fade-bottom)),
    transparent 100%
  );
}

.ui-panel__body--above {
  --ui-fade-top: 18px;
}

.ui-panel__body--below {
  --ui-fade-bottom: 28px;
}
</style>

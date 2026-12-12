<script setup lang="ts">
import type { UiLegendClass } from '../SceneUi'

/** A colour legend of a few classes, as a ramp with the class under each step. */
defineProps<{ title: string; classes: UiLegendClass[] }>()
</script>

<template>
  <div class="ui-legend ui-glass" role="img" :aria-label="`${title}：${classes.map((item) => item.label).join('，')}`">
    <div class="ui-legend__title">{{ title }}</div>
    <div class="ui-legend__ramp">
      <div v-for="item in classes" :key="item.label" class="ui-legend__step">
        <i :style="{ background: item.color }" />
        <span>{{ item.label }}</span>
      </div>
    </div>
  </div>
</template>

<style>
.ui-legend {
  padding: 9px 12px 10px;
  border-radius: 11px;
}

.ui-legend__title {
  margin-bottom: 7px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ui-text);
}

.ui-legend__ramp {
  display: flex;
  gap: 2px;
}

.ui-legend__step {
  flex: 1 1 0;
  min-width: 62px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  letter-spacing: -0.01em;
  color: var(--ui-text-2);
  white-space: nowrap;
  text-align: center;
}

.ui-legend__step i {
  height: 8px;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
}

.ui-legend__step:first-child i {
  border-radius: 4px 0 0 4px;
}

.ui-legend__step:last-child i {
  border-radius: 0 4px 4px 0;
}
</style>

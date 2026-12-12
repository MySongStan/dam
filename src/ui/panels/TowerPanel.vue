<script setup lang="ts">
import { computed } from 'vue'
import type { SceneUi } from '../SceneUi'
import UiIcon from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const tower = computed(() => props.ui.state.tower)
const actions = props.ui.actions

/** Storeys from the top down, as the tower stands. */
const storeys = computed(() => Array.from({ length: tower.value.layerCount }, (_, i) => tower.value.layerCount - i))
</script>

<template>
  <UiPanel title="进水塔" icon="tower" @close="$emit('close')">
    <template #head>
      <span v-if="tower.playing" class="ui-tag ui-tag--live">累加中</span>
    </template>

    <div class="ui-section">
      <div class="ui-tower">
        <div class="ui-tower__stack" role="group" aria-label="进水塔分层">
          <button
            v-for="storey in storeys"
            :key="storey"
            type="button"
            class="ui-tower__cell"
            :class="{ 'ui-tower__cell--on': storey <= tower.shown, 'ui-tower__cell--top': storey === tower.shown }"
            :aria-label="`显示到第 ${storey} 层`"
            :title="`显示到第 ${storey} 层`"
            @click="actions.showTowerLayers(storey)"
          >
            <span>{{ storey }}</span>
          </button>
          <i class="ui-tower__base" />
        </div>
        <div class="ui-tower__read">
          <span class="ui-tower__label">已显示</span>
          <span class="ui-tower__value">
            {{ tower.shown }}<small>/ {{ tower.layerCount }} 层</small>
          </span>
          <span class="ui-tower__hint">点击楼层可直接显示到该层</span>
        </div>
      </div>
    </div>

    <div class="ui-section">
      <button type="button" class="ui-btn ui-btn--primary" :disabled="tower.playing" data-action="tower-play" @click="actions.playTower()">
        <UiIcon name="play" :size="16" />{{ tower.playing ? '逐层累加中…' : '逐层累加' }}
      </button>
      <div class="ui-btn-row">
        <button type="button" class="ui-btn ui-btn--block" :disabled="tower.shown <= 0" @click="actions.showTowerLayers(tower.shown - 1)">
          <UiIcon name="minus" :size="16" />收一层
        </button>
        <button
          type="button"
          class="ui-btn ui-btn--block"
          :disabled="tower.shown >= tower.layerCount"
          @click="actions.showTowerLayers(tower.shown + 1)"
        >
          <UiIcon name="plus" :size="16" />加一层
        </button>
        <button
          type="button"
          class="ui-btn ui-btn--block"
          :disabled="tower.shown >= tower.layerCount && !tower.playing"
          @click="actions.showTowerLayers(tower.layerCount)"
        >
          <UiIcon name="layers" :size="16" />全部显示
        </button>
      </div>
    </div>
  </UiPanel>
</template>

<style>
.ui-tower {
  display: flex;
  align-items: center;
  gap: 22px;
}

.ui-tower__stack {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  width: 124px;
}

.ui-tower__cell {
  flex: none;
  width: 100px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed rgba(255, 255, 255, 0.22);
  border-radius: 3px;
  background: transparent;
  color: var(--ui-text-3);
  font-size: 11px;
  line-height: 1;
  transition:
    background-color 180ms var(--ui-ease),
    border-color 180ms var(--ui-ease),
    color 180ms var(--ui-ease);
}

.ui-tower__cell:hover {
  border-color: var(--ui-accent-line);
  color: var(--ui-text);
}

.ui-tower__cell--on {
  border: 1px solid var(--ui-accent-line);
  background: rgba(60, 200, 232, 0.24);
  color: var(--ui-text);
}

.ui-tower__cell--on:hover {
  background: rgba(60, 200, 232, 0.34);
}

.ui-tower__cell--top {
  background: rgba(60, 200, 232, 0.5);
  border-color: var(--ui-accent);
  font-weight: 600;
}

.ui-tower__base {
  width: 124px;
  height: 4px;
  margin-top: 1px;
  border-radius: 2px;
  background: rgba(238, 243, 248, 0.35);
}

.ui-tower__read {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-bottom: 6px;
}

.ui-tower__label {
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-tower__value {
  font-size: 32px;
  font-weight: 600;
  line-height: 1.15;
}

.ui-tower__value small {
  margin-left: 6px;
  font-size: 14px;
  font-weight: 400;
  color: var(--ui-text-2);
}

.ui-tower__hint {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--ui-text-3);
}
</style>

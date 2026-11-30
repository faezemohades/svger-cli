<template>
  <svg
    :class="className"
    :style="style"
    :width="width"
    :height="height"
    :fill="fill"
    :stroke="stroke"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    v-bind="$attrs"
  >
    <path d="M0 0h24v24H0z"/>
  </svg>
</template>

<script setup>
const {
  className = '',
  style = '',
  width = 24,
  height = 24,
  fill = "currentColor",
  stroke = ''
} = defineProps({
  className: { type: String, default: '' },
  style: { type: [String, Object], default: '' },
  width: { type: [String, Number], default: 24 },
  height: { type: [String, Number], default: 24 },
  fill: { type: String, default: "currentColor" },
  stroke: { type: String, default: '' }
});
</script>

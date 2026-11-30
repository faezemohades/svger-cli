<script>
  export let className = '';
  export let style = '';
  export let width = 24;
  export let height = 24;
  export let fill = "currentColor";
  export let stroke = '';
</script>

<svg
  class={className}
  {style}
  {width}
  {height}
  {fill}
  {stroke}
  viewBox="0 0 24 24"
  xmlns="http://www.w3.org/2000/svg"
  {...$$restProps}
>
  <circle cx="12" cy="12" r="9" fill="#3b82f6"/>
</svg>

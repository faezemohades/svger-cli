export function Fallback(options = {}) {
  const {
    className = '',
    width = 24,
    height = 24,
    fill = "currentColor",
    stroke = '',
    ...attrs
  } = options;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', "0 0 24 24");
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('fill', fill);
  if (stroke) svg.setAttribute('stroke', stroke);
  Object.entries(attrs).forEach(([key, value]) => {
    svg.setAttribute(key, String(value));
  });
  svg.innerHTML = "<path d=\"M0 0h24v24H0z\"/>";
  return svg;
}

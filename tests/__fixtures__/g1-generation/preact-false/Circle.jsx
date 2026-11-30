import { h } from 'preact';

const Circle = ({
  className, style, width, height, fill, stroke, ...props
}) => (
  <svg
    class={className}
    style={style}
    width={width || 24}
    height={height || 24}
    fill={fill || "currentColor"}
    stroke={stroke}
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <circle cx="12" cy="12" r="9" fill="#3b82f6"/>
  </svg>
);

export default Circle;

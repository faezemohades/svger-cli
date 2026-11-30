import { Component, JSX } from 'solid-js';

export interface FallbackProps extends JSX.SvgSVGAttributes<SVGSVGElement> {
  className?: string;
  width?: string | number;
  height?: string | number;
  fill?: string;
  stroke?: string;
}

const Fallback: Component<FallbackProps> = (props) => (
  <svg
    class={props.className}
    style={props.style}
    width={props.width || 24}
    height={props.height || 24}
    fill={props.fill || "currentColor"}
    stroke={props.stroke}
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <path d="M0 0h24v24H0z"/>
  </svg>
);

export default Fallback;

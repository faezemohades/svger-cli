import { h, FunctionComponent } from 'preact';
import { JSX } from 'preact/jsx-runtime';

export interface FallbackProps extends JSX.SVGAttributes<SVGSVGElement> {
  className?: string;
  width?: string | number;
  height?: string | number;
  fill?: string;
  stroke?: string;
}

const Fallback: FunctionComponent<FallbackProps> = ({ 
  className, 
  style, 
  width, 
  height, 
  fill, 
  stroke, 
  ...props 
}) => {
  return (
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
      <path d="M0 0h24v24H0z"/>
    </svg>
  );
};

export default Fallback;

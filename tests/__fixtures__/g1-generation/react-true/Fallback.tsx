import React from "react";
import type { SVGProps } from "react";

export interface FallbackProps extends SVGProps<SVGSVGElement> {
  size?: number | string;
}

const Fallback = React.forwardRef<SVGSVGElement, FallbackProps>(
  ({ size, className, style, ...props }, ref) => {
    const dimensions = size ? { width: size, height: size } : {
      width: props.width || 24,
      height: props.height || 24
    };

    return (
      <svg
        ref={ref}
        viewBox="0 0 24 24"
        xmlns="http://www.w3.org/2000/svg"
        width={dimensions.width}
        height={dimensions.height}
        fill={props.fill || "currentColor"}
        className={className}
        style={style}
        {...props}
      >
        <path d="M0 0h24v24H0z"/>
      </svg>
    );
  }
);

Fallback.displayName = "Fallback";

export default Fallback;

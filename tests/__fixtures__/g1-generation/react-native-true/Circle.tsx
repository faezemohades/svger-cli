import React from "react";
import Svg, {
  Path,
  Circle,
  Rect,
  Line,
  Polygon,
  Polyline,
  Ellipse,
  G,
  Defs,
  ClipPath,
  LinearGradient,
  RadialGradient,
  Stop,
} from "react-native-svg";
import type { SvgProps } from "react-native-svg";

export interface CircleProps extends SvgProps {
  size?: number | string;
  color?: string;
}

const Circle = React.forwardRef<Svg, CircleProps>(
  ({ size, color, ...props }, ref) => {
    const dimensions = size ? { width: size, height: size } : {
      width: props.width || 24,
      height: props.height || 24
    };

    return (
      <Svg
        ref={ref}
        viewBox="0 0 24 24"
        width={dimensions.width}
        height={dimensions.height}
        fill={color || props.fill || "currentColor"}
        {...props}
      >
        <Circle cx="12" cy="12" r="9" fill="#3b82f6"/>
      </Svg>
    );
  }
);

Circle.displayName = "Circle";

export default Circle;

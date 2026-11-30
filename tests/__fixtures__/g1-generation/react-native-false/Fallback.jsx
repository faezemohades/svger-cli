import React from "react";
import Svg, {
  Path, Circle, Rect, Line, Polygon, Polyline, Ellipse, G, Defs,
  ClipPath, LinearGradient, RadialGradient, Stop,
} from "react-native-svg";

const Fallback = React.forwardRef(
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
        <Path d="M0 0h24v24H0z"/>
      </Svg>
    );
  }
);

Fallback.displayName = "Fallback";

export default Fallback;

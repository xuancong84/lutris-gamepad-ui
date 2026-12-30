import React, { useEffect, useRef } from "react";
import "../styles/FocusableRow.css";

const FocusableRow = React.forwardRef(
  ({ children, isFocused, onClick, onMouseEnter }, ref) => {
    const own = useRef(null);
    useEffect(() => {
      if (isFocused) own.current?.scrollIntoView({ block: "nearest" });
    }, [isFocused]);
    return (
      <div
        ref={(node) => {
          own.current = node;
          if (typeof ref === "function") ref(node);
          else if (ref) ref.current = node;
        }}
        className={`focusable-row ${isFocused ? "focused" : ""}`}
        onClick={onClick}
        onMouseEnter={onMouseEnter}
      >
        {children}
      </div>
    );
  },
);

FocusableRow.displayName = "FocusableRow";

export default React.memo(FocusableRow);

import { h } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

interface SearchBarProps {
  query: string;
  autoFocus: boolean;
  onQueryChange: (query: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  /** Id of the keyboard-highlighted result, announced while typing. */
  activeDescendant?: string;
}

export function SearchBar(props: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (props.autoFocus) inputRef.current?.focus();
  }, [props.autoFocus]);

  return (
    <div class="tooltip-search">
      <input
        ref={inputRef}
        type="text"
        aria-label="Cerca nella cronologia degli appunti"
        aria-activedescendant={props.activeDescendant}
        placeholder="Cerca..."
        value={props.query}
        onInput={(e) =>
          props.onQueryChange((e.target as HTMLInputElement).value)
        }
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        class="tooltip-search-input"
      />
    </div>
  );
}

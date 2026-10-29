import { useEffect, useState } from "preact/hooks";

/** View switches stay local to each HTML entry; native windows remain independent. */
export function navigate(path: string, { replace = false }: { replace?: boolean } = {}) {
  const hash = `#${path}`;
  if (replace) {
    window.history.replaceState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else window.location.hash = path;
}

export function useHashView(fallback = "/") {
  const [view, setView] = useState(() => window.location.hash.slice(1) || fallback);
  useEffect(() => {
    const changed = () => setView(window.location.hash.slice(1) || fallback);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, [fallback]);
  return view;
}

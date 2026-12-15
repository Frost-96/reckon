import { useState } from "react";
import { searchWithView, type View, viewOf } from "./view.ts";

export function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(() => viewOf(window.location.search));

  function switchTo(next: View) {
    const { pathname, search, hash } = window.location;
    window.history.replaceState(
      window.history.state,
      "",
      `${pathname}${searchWithView(search, next)}${hash}`,
    );
    setView(next);
  }

  return [view, switchTo];
}

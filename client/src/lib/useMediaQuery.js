import { useSyncExternalStore } from "react";
// Phone-sized screens: the menu becomes a drawer, the bottom tab bar
// appears and long filter bars fold away (styles/mobile.css uses the same
// width).
export const PHONE = "(max-width: 800px)";
function list(query) {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
    ? window.matchMedia(query)
    : null;
}
// True while the screen matches the query, updated when it changes (a
// phone turned sideways, a window resized). Browsers without matchMedia,
// and the page tests, get false: the desktop layout.
export function useMediaQuery(query) {
  return useSyncExternalStore(
    (notify) => {
      const media = list(query);
      if (!media?.addEventListener) return () => {};
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    () => Boolean(list(query)?.matches),
    () => false,
  );
}
export const usePhone = () => useMediaQuery(PHONE);

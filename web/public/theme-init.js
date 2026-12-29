// Theme set before the first render (no light flash in dark mode): the saved choice, otherwise the
// computer's. Same rule as useTheme (web/src/lib/session.tsx). Separate file: the CSP refuses inline
// scripts. The key comes from THEME_STORAGE_KEY (shared/config/interface.ts), injected by vite.config.ts.
(function () {
  var choice = null;
  try {
    choice = localStorage.getItem(document.currentScript.dataset.key);
  } catch (e) {}
  var dark = choice === "dark" || (choice !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();

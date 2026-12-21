import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./theme/tokens.css";
import { App } from "./App";
import { useLocale } from "./lib/locale";

// Switching language remounts the application: each screen rereads its texts (without reloading the page).
function Root() {
  const l = useLocale();
  return <App key={l} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);

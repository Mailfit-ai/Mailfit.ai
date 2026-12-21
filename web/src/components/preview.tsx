import * as React from "react";
import { Loader2 } from "lucide-react";
import { EMAIL_PREVIEW } from "../../../shared/config";
import { t } from "../i18n";
import { cn } from "../lib/utils";

// Email preview: isolated iframe, with no script at all (empty sandbox). While the HTML is not there or the iframe
// has not displayed it, a loading state replaces the white frame (at most EMAIL_PREVIEW.loaderMaxMs: a slow
// image must not hide text that is already readable).
// onBlockClick (choosing the passages of an email): the frame still runs no script of its own, but the page listens to
// clicks on the marked passages (data-mf-block), which needs the frame's document: same origin, scripts still off.
export function EmailPreview({
  html,
  device,
  className,
  title,
  onBlockClick,
}: {
  html: string;
  device: "desktop" | "mobile";
  className?: string;
  title: string;
  onBlockClick?: (index: number) => void;
}) {
  const [shown, setShown] = React.useState(false);
  const frame = React.useRef<HTMLIFrameElement>(null);
  const click = React.useRef(onBlockClick);
  click.current = onBlockClick;
  const listen = () => {
    const doc = frame.current?.contentDocument;
    if (!doc || !click.current) return;
    doc.addEventListener("click", (e) => {
      const el = (e.target as Element | null)?.closest?.("[data-mf-block]");
      e.preventDefault();
      if (el) click.current?.(Number(el.getAttribute("data-mf-block")));
    });
  };
  // First display only: an edit (brand, chat) replaces the preview without hiding it.
  const empty = !html;
  React.useEffect(() => {
    if (empty) return setShown(false);
    const timer = window.setTimeout(() => setShown(true), EMAIL_PREVIEW.loaderMaxMs);
    return () => window.clearTimeout(timer);
  }, [empty]);
  const loading = !html || !shown;
  return (
    <div className={cn("relative flex h-full justify-center overflow-hidden", className)}>
      <iframe
        ref={frame}
        title={title}
        sandbox={onBlockClick ? "allow-same-origin" : ""}
        srcDoc={html}
        onLoad={() => {
          if (html) setShown(true);
          listen();
        }}
        className={cn(
          "h-full rounded-lg border bg-paper shadow-sm transition-[width,opacity]",
          device === "mobile" ? "w-[375px]" : "w-full max-w-[720px]",
          loading && "opacity-0",
        )}
      />
      {loading && (
        <div
          className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-muted-foreground"
          role="status"
          data-testid="email-preview-loading"
        >
          <Loader2 className="size-4 animate-spin" />
          {t.editor.previewLoading}
        </div>
      )}
    </div>
  );
}

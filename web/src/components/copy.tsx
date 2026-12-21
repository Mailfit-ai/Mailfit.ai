import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button, type ButtonProps } from "./ui";
import { t } from "../i18n";
import { cn } from "../lib/utils";

// Copy to the clipboard, then "Copied". tolerant: a refused clipboard still says so (the text stays on screen to
// select by hand); otherwise the refusal stops there, without the message.
export async function copyWithToast(text: string, tolerant: boolean) {
  if (tolerant) await navigator.clipboard.writeText(text).catch(() => undefined);
  else await navigator.clipboard.writeText(text);
  toast.success(t.common.copied);
}

// Square button with the copy icon.
export function CopyIconButton({
  text,
  tolerant,
  type,
  variant,
  className,
}: {
  text: string;
  tolerant: boolean;
  type?: "button";
  variant: ButtonProps["variant"];
  className?: string;
}) {
  return (
    <Button
      type={type}
      variant={variant}
      size="icon"
      className={className}
      aria-label={t.common.copy}
      onClick={async () => await copyWithToast(text, tolerant)}
    >
      <Copy />
    </Button>
  );
}

// Code shown as is, with its copy button (API examples). wrap: long lines go to the line (an address in a narrow panel).
export function CodeBlock({ code, label, wrap }: { code: string; label?: string; wrap?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-1 rounded-md border bg-muted/50">
      <pre className={cn("min-w-0 flex-1 overflow-x-auto p-3 font-mono text-xs leading-relaxed", wrap && "whitespace-pre-wrap break-all")} aria-label={label}>
        {code}
      </pre>
      <CopyIconButton text={code} tolerant variant="ghost" className="m-1.5 shrink-0" />
    </div>
  );
}

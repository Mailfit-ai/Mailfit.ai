import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import {
  Checkbox as Cb,
  Collapsible as Co,
  Dialog as D,
  DropdownMenu as DM,
  Label as L,
  Popover as Po,
  RadioGroup as RG,
  Select as S,
  Separator as Sep,
  Slot,
  Switch as Sw,
  Tabs as T,
  Tooltip as Tt,
} from "radix-ui";
import { Check, ChevronDown, Eye, EyeOff, Loader2, X } from "lucide-react";
import { cn } from "../../lib/utils";
import { t } from "../../i18n";
import { MiniMark } from "../logo";

// Base components in the shadcn/ui style (Radix + Tailwind), reused by every screen.
// Colors, radii and shadows: only through the tokens (theme/tokens.css). Rules: DESIGN.md.

// ---------- Button ----------
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium tracking-[-0.005em] transition-[color,background-color,border-color,box-shadow,transform] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px disabled:pointer-events-none disabled:opacity-50 disabled:shadow-none aria-busy:opacity-80 [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-button hover:bg-primary/90",
        // Same blue as default: kept for the screens that already use it.
        brand: "bg-primary text-primary-foreground shadow-button hover:bg-primary/90",
        destructive: "bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90",
        outline: "border border-border bg-background shadow-xs hover:border-input/60 hover:bg-accent hover:text-accent-foreground",
        secondary: "bg-secondary text-secondary-foreground hover:bg-accent",
        ghost: "text-foreground hover:bg-accent hover:text-accent-foreground",
        link: "h-auto px-0 text-brand underline-offset-4 hover:underline active:translate-y-0",
      },
      size: { default: "h-9 px-4", sm: "h-8 px-3 text-[13px]", lg: "h-11 px-6 text-[15px]", icon: "size-9" },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(({ className, variant, size, asChild, loading, children, disabled, ...props }, ref) => {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} disabled={disabled || loading} aria-busy={loading || undefined} {...props}>
      {asChild ? (
        children
      ) : (
        <>
          {loading && <Loader2 className="animate-spin" />}
          {children}
        </>
      )}
    </Comp>
  );
});
Button.displayName = "Button";

// ---------- Inputs ----------
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      "flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs transition-[border-color,box-shadow] outline-none placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive/25 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 file:border-0 file:bg-transparent file:text-sm file:font-medium",
      className,
    )}
    {...props}
  />
));
Input.displayName = "Input";

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "flex min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs transition-[border-color,box-shadow] outline-none placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 aria-invalid:border-destructive disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60",
      className,
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";

export function Label({ className, ...props }: React.ComponentProps<typeof L.Root>) {
  return <L.Root className={cn("text-sm font-medium leading-none", className)} {...props} />;
}

// Password with a "show" button. Same props as an input.
export const PasswordInput = React.forwardRef<HTMLInputElement, Omit<React.InputHTMLAttributes<HTMLInputElement>, "type">>(({ className, ...props }, ref) => {
  const [visible, setVisible] = React.useState(false);
  return (
    <div className="relative">
      <Input ref={ref} type={visible ? "text" : "password"} className={cn("pr-10", className)} {...props} />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-pressed={visible}
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_svg]:size-4"
      >
        {visible ? <EyeOff /> : <Eye />}
        {/* Visually hidden text rather than aria-label: the input stays the only one carrying the "mot de passe" (password) label. */}
        <span className="sr-only">{visible ? t.common.hidePassword : t.common.showPassword}</span>
      </button>
    </div>
  );
});
PasswordInput.displayName = "PasswordInput";

// Label, input, then help or error under the input. The error is linked to the input (aria-describedby)
// and marks it invalid. `aside`: a link to the right of the label (e.g. forgotten password).
export function Field({
  label,
  hint,
  error,
  aside,
  children,
  htmlFor,
}: {
  label: string;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
  htmlFor?: string;
}) {
  const noteId = htmlFor ? `${htmlFor}-note` : undefined;
  const note = error || hint;
  const child =
    React.isValidElement<Record<string, unknown>>(children) && note
      ? React.cloneElement(children, { "aria-describedby": noteId, "aria-invalid": error ? true : undefined })
      : children;
  return (
    <div className="grid gap-1.5">
      <div className="flex min-h-4 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <Label htmlFor={htmlFor}>{label}</Label>
        {aside}
      </div>
      {child}
      {error ? (
        <p id={noteId} className="flex items-start gap-1.5 text-[13px] leading-snug text-destructive" aria-live="polite">
          {error}
        </p>
      ) : hint ? (
        <p id={noteId} className="text-xs leading-snug text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

// ---------- Card ----------
export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-xl border bg-card text-card-foreground shadow-sm", className)} {...props} />;
}
export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1.5 p-5", className)} {...props} />;
}
export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn("font-semibold leading-tight tracking-[-0.01em]", className)} {...props} />;
}
export function CardDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("text-sm text-muted-foreground", className)} {...props} />;
}
export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-5 pt-0", className)} {...props} />;
}
/** @public Standard shadcn set component, kept even when unused. */
export function CardFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex items-center gap-2 p-5 pt-0", className)} {...props} />;
}

// ---------- Badge ----------
export const badgeVariants = cva("inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap [&_svg]:size-3", {
  variants: {
    variant: {
      default: "border-transparent bg-primary text-primary-foreground",
      secondary: "border-transparent bg-secondary text-secondary-foreground",
      outline: "bg-background text-foreground",
      brand: "border-transparent bg-brand-soft text-brand",
      success: "border-transparent bg-success-soft text-success",
      warning: "border-transparent bg-warning-soft text-warning",
      destructive: "border-transparent bg-destructive-soft text-destructive",
    },
  },
  defaultVariants: { variant: "secondary" },
});
export function Badge({ className, variant, ...props }: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

// ---------- Alert ----------
const alertVariants = cva("relative w-full rounded-lg border px-4 py-3 text-sm [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-3.5 [&>svg]:size-4 [&>svg~*]:pl-7", {
  variants: {
    variant: {
      default: "bg-card text-foreground shadow-xs",
      warning: "border-warning/30 bg-warning-soft text-warning",
      destructive: "border-destructive/30 bg-destructive-soft text-destructive",
      success: "border-success/30 bg-success-soft text-success",
      brand: "border-brand/20 bg-brand-soft text-foreground [&>svg]:text-brand",
    },
  },
  defaultVariants: { variant: "default" },
});
export function Alert({ className, variant, ...props }: React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>) {
  return <div role="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
}
export function AlertTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h5 className={cn("mb-1 font-medium leading-none", className)} {...props} />;
}
export function AlertDescription({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("text-sm opacity-90 [&_p]:leading-relaxed", className)} {...props} />;
}

// ---------- Separator, skeleton ----------
/** @public Standard shadcn set component, kept even when unused. */
export function Separator({ className, orientation = "horizontal", ...props }: React.ComponentProps<typeof Sep.Root>) {
  return (
    <Sep.Root
      orientation={orientation}
      className={cn("shrink-0 bg-border", orientation === "horizontal" ? "h-px w-full" : "h-full w-px", className)}
      {...props}
    />
  );
}
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("animate-pulse rounded-md bg-muted", className)} {...props} />;
}

// ---------- Dialog ----------
export const Dialog = D.Root;
/** @public Standard shadcn set component, kept even when unused. */
export const DialogTrigger = D.Trigger;
/** @public Standard shadcn set component, kept even when unused. */
export const DialogClose = D.Close;
export function DialogContent({ className, children, ...props }: React.ComponentProps<typeof D.Content>) {
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
      <D.Content
        className={cn(
          "fixed left-1/2 top-1/2 z-50 grid max-h-[90vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-2xl border bg-card p-6 text-card-foreground shadow-lg",
          className,
        )}
        {...props}
      >
        {children}
        <D.Close className="absolute right-3.5 top-3.5 flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <X className="size-4" />
          <span className="sr-only">{t.common.close}</span>
        </D.Close>
      </D.Content>
    </D.Portal>
  );
}
export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1.5", className)} {...props} />;
}
export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)} {...props} />;
}
export function DialogTitle({ className, ...props }: React.ComponentProps<typeof D.Title>) {
  return <D.Title className={cn("pr-8 text-lg font-semibold leading-tight tracking-[-0.015em]", className)} {...props} />;
}
export function DialogDescription({ className, ...props }: React.ComponentProps<typeof D.Description>) {
  return <D.Description className={cn("text-sm text-muted-foreground", className)} {...props} />;
}

// ---------- Menu ----------
export const DropdownMenu = DM.Root;
export const DropdownMenuTrigger = DM.Trigger;
export function DropdownMenuContent({ className, sideOffset = 4, ...props }: React.ComponentProps<typeof DM.Content>) {
  return (
    <DM.Portal>
      <DM.Content
        sideOffset={sideOffset}
        className={cn("z-50 min-w-48 overflow-hidden rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg", className)}
        {...props}
      />
    </DM.Portal>
  );
}
export function DropdownMenuItem({ className, ...props }: React.ComponentProps<typeof DM.Item>) {
  return (
    <DM.Item
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none transition-colors focus:bg-accent data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
export function DropdownMenuLabel({ className, ...props }: React.ComponentProps<typeof DM.Label>) {
  return <DM.Label className={cn("px-2 py-1.5 text-xs font-medium text-muted-foreground", className)} {...props} />;
}
export function DropdownMenuSeparator({ className, ...props }: React.ComponentProps<typeof DM.Separator>) {
  return <DM.Separator className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
}

// ---------- Dropdown list ----------
export function Select({
  value,
  onValueChange,
  options,
  placeholder,
  className,
  id,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: string;
  onValueChange: (v: string) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
  className?: string;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <S.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <S.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          "flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none transition-[border-color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 data-[placeholder]:text-muted-foreground [&>span]:truncate",
          className,
        )}
      >
        <S.Value placeholder={placeholder} />
        <S.Icon>
          <ChevronDown className="size-4 opacity-50" />
        </S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content
          position="popper"
          sideOffset={4}
          className="z-50 max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg"
        >
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                value={o.value}
                className="relative flex cursor-default select-none items-center rounded-md py-1.5 pl-7 pr-2 text-sm outline-none focus:bg-accent data-[state=checked]:font-medium"
              >
                <S.ItemIndicator className="absolute left-2">
                  <Check className="size-4 text-brand" />
                </S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}

// ---------- Combobox: free text with suggestions ----------
// A text field (free typing kept) with a filterable list of suggestions, grouped when they carry a group. Keyboard:
// arrows move, Enter picks, Escape closes. The list is a popover anchored to the field: it never overflows a dialog.
export interface ComboboxOption {
  value: string;
  // Readable name shown next to the technical value, when there is one.
  label?: string;
  group?: string;
}

export function Combobox({
  value,
  onChange,
  options,
  id,
  placeholder,
  disabled,
  type = "text",
  className,
  emptyText,
  display,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  options: ComboboxOption[];
  // What the field shows while it is not being edited (a readable name instead of the technical value).
  display?: (v: string) => string;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  type?: "text" | "email";
  className?: string;
  // Shown when nothing matches; nothing shown (list closed) when absent.
  emptyText?: string;
  "aria-label"?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const [typed, setTyped] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listId = React.useId();
  // Filter on what was typed; just opened (or the value picked): every suggestion.
  const q = typed ? value.trim().toLowerCase() : "";
  const shown = options.filter((o) => !q || o.value.toLowerCase().includes(q) || (o.label ?? "").toLowerCase().includes(q));
  const groups: { name: string | undefined; items: { o: ComboboxOption; i: number }[] }[] = [];
  shown.forEach((o, i) => {
    const g = groups.find((x) => x.name === o.group) ?? (groups.push({ name: o.group, items: [] }), groups[groups.length - 1]);
    g.items.push({ o, i });
  });
  const visible = open && (shown.length > 0 || !!emptyText);
  const pick = (v: string) => {
    onChange(v);
    setTyped(false);
    setOpen(false);
    inputRef.current?.focus();
  };
  const optionId = (i: number) => `${listId}-${i}`;
  return (
    <Po.Root open={visible} onOpenChange={setOpen}>
      <Po.Anchor asChild>
        <div className={cn("relative", className)}>
          <Input
            ref={inputRef}
            id={id}
            type={type}
            role="combobox"
            aria-label={ariaLabel}
            aria-expanded={visible}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={visible && shown[active] ? optionId(active) : undefined}
            autoComplete="off"
            placeholder={placeholder}
            disabled={disabled}
            value={display && !focused ? display(value) : value}
            title={display && value && display(value) !== value ? value : undefined}
            className="pr-8"
            onFocus={() => {
              setFocused(true);
              setOpen(true);
            }}
            onBlur={() => setFocused(false)}
            onClick={() => setOpen(true)}
            onChange={(e) => {
              onChange(e.target.value);
              setTyped(true);
              setActive(0);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (!open) return setOpen(true);
                const n = shown.length;
                if (n) setActive((a) => (e.key === "ArrowDown" ? (a + 1) % n : (a - 1 + n) % n));
              } else if (e.key === "Enter" && visible && shown[active]) {
                e.preventDefault();
                pick(shown[active].value);
              } else if (e.key === "Escape" && visible) {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              } else if (e.key === "Tab") setOpen(false);
            }}
          />
          <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 opacity-50" />
        </div>
      </Po.Anchor>
      <Po.Portal>
        <Po.Content
          align="start"
          sideOffset={4}
          // The field keeps the focus: typing goes on while the list is open.
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (inputRef.current?.contains(e.target as Node)) e.preventDefault();
          }}
          className="z-50 max-h-72 w-[var(--radix-popover-trigger-width)] min-w-56 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          <div id={listId} role="listbox">
            {shown.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">{emptyText}</p>}
            {groups.map((g) => (
              <div key={g.name ?? ""} role="group" aria-label={g.name}>
                {g.name && <p className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">{g.name}</p>}
                {g.items.map(({ o, i }) => (
                  <div
                    key={o.value}
                    id={optionId(i)}
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === active}
                    onMouseEnter={() => setActive(i)}
                    // mousedown: picked before the field loses the focus.
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pick(o.value);
                    }}
                    className={cn(
                      "flex cursor-default select-none items-center gap-2 rounded-md py-1.5 pl-7 pr-2 text-sm outline-none",
                      i === active && "bg-accent text-accent-foreground",
                    )}
                  >
                    <span className="-ml-5 w-4">{o.value === value && <Check className="size-4 text-brand" />}</span>
                    {o.label && o.label !== o.value ? (
                      <span className="grid min-w-0">
                        <span className="truncate">{o.label}</span>
                        <span className="truncate font-mono text-[11px] text-muted-foreground">{o.value}</span>
                      </span>
                    ) : (
                      <span className="min-w-0 truncate">{o.value}</span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </Po.Content>
      </Po.Portal>
    </Po.Root>
  );
}

// ---------- Checkbox and radio group ----------
export function Checkbox({ className, ...props }: React.ComponentProps<typeof Cb.Root>) {
  return (
    <Cb.Root
      className={cn(
        "peer inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-background shadow-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground",
        className,
      )}
      {...props}
    >
      <Cb.Indicator>
        <Check className="size-3.5" />
      </Cb.Indicator>
    </Cb.Root>
  );
}

export function RadioGroup({ className, ...props }: React.ComponentProps<typeof RG.Root>) {
  return <RG.Root className={cn("grid gap-2", className)} {...props} />;
}
export function RadioGroupItem({ className, ...props }: React.ComponentProps<typeof RG.Item>) {
  return (
    <RG.Item
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-input bg-background shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary",
        className,
      )}
      {...props}
    >
      <RG.Indicator className="size-2 rounded-full bg-primary" />
    </RG.Item>
  );
}

// ---------- Collapsible ----------
export const Collapsible = Co.Root;
export const CollapsibleTrigger = Co.Trigger;
export const CollapsibleContent = Co.Content;

// ---------- Tabs ----------
export const Tabs = T.Root;
export function TabsList({ className, ...props }: React.ComponentProps<typeof T.List>) {
  return <T.List className={cn("inline-flex h-9 items-center justify-center rounded-lg bg-muted p-1 text-muted-foreground", className)} {...props} />;
}
export function TabsTrigger({ className, ...props }: React.ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      className={cn(
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1 text-sm font-medium transition-all outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm dark:data-[state=active]:bg-accent [&_svg]:size-4",
        className,
      )}
      {...props}
    />
  );
}
export function TabsContent({ className, ...props }: React.ComponentProps<typeof T.Content>) {
  return <T.Content className={cn("focus-visible:outline-none", className)} {...props} />;
}

// ---------- Switch ----------
export function Switch({ className, ...props }: React.ComponentProps<typeof Sw.Root>) {
  return (
    <Sw.Root
      className={cn(
        "peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=unchecked]:bg-input/70",
        className,
      )}
      {...props}
    >
      <Sw.Thumb className="pointer-events-none block size-4 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0" />
    </Sw.Root>
  );
}

// ---------- Tooltip ----------
export function Tip({ content, children }: { content: React.ReactNode; children: React.ReactNode }) {
  return (
    <Tt.Provider delayDuration={200}>
      <Tt.Root>
        <Tt.Trigger asChild>{children}</Tt.Trigger>
        <Tt.Portal>
          <Tt.Content sideOffset={4} className="z-50 max-w-xs rounded-md bg-foreground px-3 py-1.5 text-xs leading-snug text-background shadow-md">
            {content}
          </Tt.Content>
        </Tt.Portal>
      </Tt.Root>
    </Tt.Provider>
  );
}

// ---------- Table ----------
export function Table({ className, ...props }: React.HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="relative w-full overflow-auto">
      <table className={cn("w-full caption-bottom text-sm", className)} {...props} />
    </div>
  );
}
export const THead = (p: React.HTMLAttributes<HTMLTableSectionElement>) => <thead className={cn("[&_tr]:border-b", p.className)} {...p} />;
export const TBody = (p: React.HTMLAttributes<HTMLTableSectionElement>) => <tbody className={cn("[&_tr:last-child]:border-0", p.className)} {...p} />;
export const TR = ({ className, ...p }: React.HTMLAttributes<HTMLTableRowElement>) => (
  <tr className={cn("border-b transition-colors hover:bg-accent/50", className)} {...p} />
);
export const TH = ({ className, ...p }: React.ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn("h-10 bg-muted/50 px-3 text-left align-middle text-xs font-medium text-muted-foreground", className)} {...p} />
);
export const TD = ({ className, ...p }: React.TdHTMLAttributes<HTMLTableCellElement>) => <td className={cn("px-3 py-2.5 align-middle", className)} {...p} />;

// ---------- States ----------
export function EmptyState({ icon, title, description, action }: { icon?: React.ReactNode; title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed bg-canvas/60 px-6 py-14 text-center">
      {icon && (
        <div className="flex size-11 items-center justify-center rounded-xl border border-brand/15 bg-brand-soft text-brand shadow-xs [&_svg]:size-5">
          {icon}
        </div>
      )}
      <div className="grid gap-1">
        <p className="font-semibold tracking-[-0.01em]">{title}</p>
        {description && <p className="max-w-sm text-sm text-muted-foreground">{description}</p>}
      </div>
      {action}
    </div>
  );
}

export function ErrorState({ message, onRetry, retryLabel }: { message: string; onRetry?: () => void; retryLabel: string }) {
  return (
    <Alert variant="destructive">
      <AlertDescription className="flex items-center justify-between gap-4">
        <span>{message}</span>
        {onRetry && (
          <Button size="sm" variant="outline" onClick={onRetry}>
            {retryLabel}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function PageHeader({ title, description, actions, back }: { title: string; description?: string; actions?: React.ReactNode; back?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pb-6">
      <div className="grid min-w-0 max-w-2xl gap-1">
        {back}
        <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.03em] text-balance">{title}</h1>
        {description && <p className="text-sm text-pretty text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Progress({ value, className }: { value: number; className?: string }) {
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}>
      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

// Small badge above a title (pages outside the application, important empty states), like the landing.
export function Eyebrow({ children, className, tone = "light" }: { children: React.ReactNode; className?: string; tone?: "light" | "night" }) {
  return (
    <p
      className={cn(
        "inline-flex w-fit items-center gap-2 rounded-full px-3 py-1.5 text-[13px] font-semibold leading-none",
        tone === "night" ? "border border-white/25 bg-white/5 text-brand-sky backdrop-blur" : "bg-brand-soft text-brand",
        className,
      )}
    >
      <MiniMark />
      {children}
    </p>
  );
}

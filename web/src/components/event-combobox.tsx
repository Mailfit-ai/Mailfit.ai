import * as React from "react";
import { toast } from "sonner";
import { Combobox, Input, type ComboboxOption } from "./ui";
import { eventsApi, namedEvents as named, setEventLabels } from "../lib/automation";
import { t } from "../i18n";
import { AUTOMATION, PRODUCT } from "../../../shared/config";

// Field of an event name (workflow goal, wait, condition): free typing, with the names known to the workspace
// grouped by source and shown by their readable name. The source is read from the name's prefix (stripe., mailfit.,
// posthog.); any other name comes from the API.
const SOURCES = ["stripe", "internal", "posthog", "api"] as const;
const PREFIXES: Record<string, (typeof SOURCES)[number]> = { stripe: "stripe", mailfit: "internal", posthog: "posthog" };

// An event whose name comes from the catalog (Mailfit, Stripe, PostHog): it is never renamed.
export const catalogEvent = (name: string) => !!t.automation.wf.trigger.events[name] || /^(stripe|mailfit|posthog)\./.test(name);

// A readable name for a known event (Mailfit, Stripe), the name the workspace gave it, the raw name otherwise.
export function eventLabel(name: string): string {
  return t.automation.wf.trigger.events[name] ?? named[name] ?? (name.startsWith("posthog.") ? name.slice("posthog.".length) : name);
}

// The name shown for an event received through the API: typed once, saved when the field is left.
export function EventLabelField({ name, onSaved, className }: { name: string; onSaved?: () => void; className?: string }) {
  const T = t.automation.events;
  const [value, setValue] = React.useState(named[name] ?? "");
  React.useEffect(() => setValue(named[name] ?? ""), [name]);
  if (catalogEvent(name)) return null;
  const save = async () => {
    const label = value.trim();
    if (label === (named[name] ?? "")) return;
    try {
      setEventLabels((await eventsApi.setLabel(name, label)).labels);
      onSaved?.();
      toast.success(T.labelSaved);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <Input
      className={className}
      value={value}
      maxLength={AUTOMATION.events.labelChars}
      placeholder={T.labelPlaceholder}
      aria-label={`${T.label} ${name}`}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      onClick={(e) => e.stopPropagation()}
      data-testid="event-label"
    />
  );
}

export function eventOptions(names: readonly string[]): ComboboxOption[] {
  const V = t.automation.events;
  const sourceOf = (n: string) => PREFIXES[n.split(".")[0]] ?? "api";
  return [...new Set(names)]
    .map((n) => ({ value: n, source: sourceOf(n) }))
    .sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || a.value.localeCompare(b.value))
    .map((x) => ({ value: x.value, label: eventLabel(x.value), group: (V.sourceNames[x.source] ?? x.source).replace("{product}", PRODUCT.name) }));
}

export function EventCombobox({
  names,
  value,
  onChange,
  id,
  placeholder,
}: {
  names: readonly string[];
  value: string;
  onChange: (v: string) => void;
  id?: string;
  placeholder?: string;
}) {
  // Out of editing, the event shows under its readable name (the technical one on hover), as on the trigger.
  return <Combobox id={id} value={value} onChange={onChange} options={eventOptions(names)} placeholder={placeholder} display={eventLabel} />;
}

import { Send } from "lucide-react";
import { Field, Input, Select, Switch } from "../components/ui";
import type { EditorData, WorkflowSettings } from "../lib/automation";
import { Link, PATHS } from "../lib/router";
import { fmt, t } from "../i18n";
import { AUTOMATION } from "../../../shared/config";
import { ENTRY_MODES } from "../../../shared/workflow";
import { ParamInput } from "./workflow-steps";
import { EventCombobox } from "../components/event-combobox";
import { NotDirectAlert } from "./workflows";

// Workflow editor, panel on the right when no card is selected: name, sending tool, who enters and when they leave,
// sending window. The trigger has its own card on the canvas.

const W = () => t.automation.wf;

export function WorkflowSettingsPanel({
  name,
  setName,
  settings,
  setSettings,
  data,
}: {
  name: string;
  setName: (n: string) => void;
  settings: WorkflowSettings;
  setSettings: (s: WorkflowSettings) => void;
  data: EditorData;
}) {
  const S = W().settings;
  const win = settings.window;
  return (
    <div className="grid gap-5">
      <Field label={W().create.name} htmlFor="wf-set-name">
        <Input id="wf-set-name" value={name} maxLength={AUTOMATION.workflow.nameChars} onChange={(e) => setName(e.target.value)} data-testid="wf-name" />
      </Field>
      <div className="grid gap-2">
        <p className="text-sm font-medium">{S.sendingTool}</p>
        {data.direct ? (
          <div className="flex items-center gap-2 rounded-lg border bg-background px-3 py-2 text-sm">
            <Send className="size-4 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{data.provider}</span>
            <Link to={PATHS.settings("sending")} className="text-xs font-medium text-brand hover:underline">
              {S.sendingChange}
            </Link>
          </div>
        ) : (
          <NotDirectAlert data={data} />
        )}
      </div>
      <div className="grid gap-3">
        <Field label={S.entry} htmlFor="wf-entry" hint={S.entryHint}>
          <Select
            id="wf-entry"
            value={settings.entry.mode}
            onValueChange={(v) => setSettings({ ...settings, entry: { ...settings.entry, mode: v as never } })}
            options={ENTRY_MODES.map((m) => ({ value: m, label: S.entryModes[m] }))}
          />
        </Field>
        {settings.entry.mode === "everyDays" && (
          <Field label={S.entryDays} htmlFor="wf-entry-days">
            <Input
              id="wf-entry-days"
              type="number"
              min={1}
              value={settings.entry.days}
              onChange={(e) => setSettings({ ...settings, entry: { ...settings.entry, days: Number(e.target.value) } })}
            />
          </Field>
        )}
      </div>
      <Field label={S.goal} htmlFor="wf-goal" hint={S.goalHint}>
        <EventCombobox
          id="wf-goal"
          placeholder={S.goalNone}
          names={data.eventNames}
          value={settings.goal?.event ?? ""}
          onChange={(v) => setSettings({ ...settings, goal: v ? { event: v } : null })}
        />
      </Field>
      <div className="grid gap-3 rounded-md border p-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium">{S.window}</p>
            <p className="text-xs text-muted-foreground">{S.windowHint}</p>
          </div>
          <Switch checked={win.enabled} onCheckedChange={(on) => setSettings({ ...settings, window: { ...win, enabled: on } })} aria-label={S.window} />
        </div>
        {win.enabled && (
          <div className="grid grid-cols-2 gap-3">
            <Field label={S.windowStart} htmlFor="wf-win-start">
              <Input
                id="wf-win-start"
                type="number"
                min={0}
                max={23}
                value={win.startHour}
                onChange={(e) => setSettings({ ...settings, window: { ...win, startHour: Number(e.target.value) } })}
              />
            </Field>
            <Field label={S.windowEnd} htmlFor="wf-win-end">
              <Input
                id="wf-win-end"
                type="number"
                min={1}
                max={24}
                value={win.endHour}
                onChange={(e) => setSettings({ ...settings, window: { ...win, endHour: Number(e.target.value) } })}
              />
            </Field>
            <div className="col-span-2 grid gap-2">
              <p className="text-sm font-medium">{S.windowDays}</p>
              <ParamInput
                kind="weekdays"
                id="wf-win-days"
                label={S.windowDays}
                data={data}
                value={win.days}
                onChange={(v) => setSettings({ ...settings, window: { ...win, days: (v as number[]).map(Number) } })}
              />
            </div>
          </div>
        )}
      </div>
      <div className="grid gap-3">
        <Field label={S.maxPerHour} htmlFor="wf-max-hour">
          <Input
            id="wf-max-hour"
            type="number"
            min={1}
            className="max-w-40"
            value={settings.maxEntriesPerHour}
            onChange={(e) => setSettings({ ...settings, maxEntriesPerHour: Number(e.target.value) })}
          />
        </Field>
        <Field label={S.maxEventAge} htmlFor="wf-max-age" hint={fmt(S.maxEventAgeHint, { max: AUTOMATION.workflowDefaults.maxEventAgeCapMinutes })}>
          <Input
            id="wf-max-age"
            type="number"
            min={1}
            max={AUTOMATION.workflowDefaults.maxEventAgeCapMinutes}
            className="max-w-40"
            value={settings.maxEventAgeMinutes ?? AUTOMATION.workflowDefaults.maxEventAgeMinutes}
            onChange={(e) => setSettings({ ...settings, maxEventAgeMinutes: Number(e.target.value) })}
          />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-3 rounded-md border p-3">
        <div>
          <p className="text-sm font-medium">{S.consentOnEntry}</p>
          <p className="text-xs text-muted-foreground">{S.consentOnEntryHint}</p>
        </div>
        <Switch
          checked={settings.consentOnEntry === true}
          onCheckedChange={(on) => setSettings({ ...settings, consentOnEntry: on })}
          aria-label={S.consentOnEntry}
          data-testid="wf-consent-entry"
        />
      </div>
    </div>
  );
}

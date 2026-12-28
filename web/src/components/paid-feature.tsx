import { Mail } from "lucide-react";
import { Button, EmptyState } from "./ui";
import { navigate, PATHS } from "../lib/router";
import { t } from "../i18n";

// Shown in place of a screen the free plan does not have (workflows, transactional emails): what it is part of, and
// the way to the plans.
export function PaidFeature() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-8 sm:py-8" data-testid="paid-feature">
      <EmptyState
        icon={<Mail />}
        title={t.automation.paidOnly}
        action={<Button onClick={() => navigate(PATHS.settings("billing"))}>{t.editor.plans}</Button>}
      />
    </div>
  );
}

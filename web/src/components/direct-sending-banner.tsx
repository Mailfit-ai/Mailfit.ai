import { Alert, AlertDescription, Button } from "./ui";
import { navigate, PATHS } from "../lib/router";
import { t } from "../i18n";

// Transactional emails and workflows go out through a direct sending tool only: Amazon SES or Resend.
// Shown on both screens while none is connected.
export function DirectSendingBanner({ direct }: { direct: boolean }) {
  if (direct) return null;
  const A = t.automation;
  return (
    <Alert data-testid="wf-not-direct">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{A.sendingTool}</span>
        <Button size="sm" variant="outline" onClick={() => navigate(PATHS.settings("integrations"))}>
          {A.connectSending}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

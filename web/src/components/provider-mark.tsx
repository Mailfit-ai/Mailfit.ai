import { ProviderLogo } from "./provider-logo";
import { integrationSpec } from "../../../shared/integrations";

// Integration logo: the brand's official symbol (shared library), otherwise a neutral tile.
export function ProviderMark({ id, size, label, className }: { id: string; size?: number; label?: string; className?: string }) {
  return <ProviderLogo id={id} logo={integrationSpec(id)?.logo} size={size} label={label} className={className} />;
}

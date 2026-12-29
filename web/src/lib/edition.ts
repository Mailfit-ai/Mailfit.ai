import type { EditionCapability } from "../../../shared/config";
import { useSession } from "./session";

// What the server's edition allows (shared/config/editions.ts, EDITION_CAPABILITIES, sent by /api/meta). The only place the
// interface reads the edition: nothing is shown before the answer (false while loading).
export function useEditionAllows(): (capability: EditionCapability) => boolean {
  const { meta } = useSession();
  return (capability) => !!meta?.capabilities?.[capability];
}

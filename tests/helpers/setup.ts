import { setFallbackLocale } from "../../server/i18n.js";

// The tests are written in French: outside a request, the server speaks French. The language tests set
// their own with withLocale() or the request header.
setFallbackLocale("fr-FR");

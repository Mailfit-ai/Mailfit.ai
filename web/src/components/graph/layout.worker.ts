/// <reference lib="webworker" />
import { layout, type LayoutInput } from "./layout";

// Position computation off the main thread. The arrays go back by transfer (no copy).
self.onmessage = (e: MessageEvent<LayoutInput & { id: number }>) => {
  const t0 = performance.now();
  const out = layout(e.data);
  const ms = performance.now() - t0;
  (self as unknown as Worker).postMessage({ id: e.data.id, ms, ...out }, [out.positions.buffer, out.colors.buffer, out.cluster.buffer]);
};

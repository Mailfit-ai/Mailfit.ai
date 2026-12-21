// Number formatting shared by the server and the interface.

// A ratio (0.42) as whole percentage points (42).
export const percentPoints = (ratio: number): number => Math.round(ratio * 100);

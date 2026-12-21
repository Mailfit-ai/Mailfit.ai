// Word-by-word diff (longest common subsequence): only real differences are marked.
export interface Piece {
  text: string;
  changed: boolean;
}

function tokens(s: string): string[] {
  return s.match(/\s+|[^\s]+/g) ?? [];
}

export function diffWords(a: string, b: string): { left: Piece[]; right: Piece[] } {
  const x = tokens(a);
  const y = tokens(b);
  const n = x.length;
  const m = y.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const left: Piece[] = [];
  const right: Piece[] = [];
  let i = 0;
  let j = 0;
  const push = (arr: Piece[], text: string, changed: boolean) => {
    // A lone space is never a difference.
    const c = changed && text.trim() !== "";
    const last = arr[arr.length - 1];
    if (last && last.changed === c) last.text += text;
    else arr.push({ text, changed: c });
  };
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      push(left, x[i++], false);
      push(right, y[j++], false);
    } else if (dp[i + 1][j] >= dp[i][j + 1]) push(left, x[i++], true);
    else push(right, y[j++], true);
  }
  while (i < n) push(left, x[i++], true);
  while (j < m) push(right, y[j++], true);
  return { left: mergeGaps(left), right: mergeGaps(right) };
}

// A lone space between two changed passages is merged into the highlight (no word-by-word holes).
function mergeGaps(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k];
    const prev = out[out.length - 1];
    const next = pieces[k + 1];
    if (!p.changed && p.text.trim() === "" && prev?.changed && next?.changed) {
      prev.text += p.text + next.text;
      k++;
      continue;
    }
    if (prev && prev.changed === p.changed) prev.text += p.text;
    else out.push({ ...p });
  }
  return out;
}

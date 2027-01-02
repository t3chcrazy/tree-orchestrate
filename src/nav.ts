import { basename } from 'node:path';
import type { Worktree } from './core.ts';

const subsequence = (text: string, query: string) => {
  let at = 0;
  for (const char of text) if (char === query[at]) at++;
  return at === query.length;
};

/** Worktrees a query could mean: the closest kind of match wins, so `log` finds `fix-login`. */
export function match<T extends Worktree>(trees: T[], query: string): T[] {
  const q = query.toLowerCase();
  const names = (w: T) => [w.branch, basename(w.path)].filter(Boolean).map((n) => n!.toLowerCase());
  const tiers = [
    (n: string) => n === q,
    (n: string) => n.startsWith(q),
    (n: string) => n.includes(q),
    (n: string) => subsequence(n, q),
  ];
  for (const fits of tiers) {
    const found = trees.filter((w) => names(w).some(fits));
    if (found.length) return found;
  }
  return [];
}

const WRAPPER = {
  sh: `wtm() {
  if [ "$1" = go ]; then
    local out
    out="$(command wtm "$@")" || return
    if [ -d "$out" ]; then cd "$out"; else printf '%s\\n' "$out"; fi
  else
    command wtm "$@"
  fi
}`,
  fish: `function wtm
  if test "$argv[1]" = go
    set -l out (command wtm $argv); or return
    if test -d "$out[1]"; cd $out[1]; else; printf '%s\\n' $out; end
  else
    command wtm $argv
  end
end`,
};

/** A shell function, because a program cannot change its caller's folder. */
export function shellInit(shell: string): string {
  if (shell === 'zsh' || shell === 'bash') return WRAPPER.sh;
  if (shell === 'fish') return WRAPPER.fish;
  throw new Error('Give a shell: zsh, bash or fish.');
}

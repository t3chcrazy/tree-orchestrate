// All text goes in through textContent, so branch names and paths are never parsed as HTML.
const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
const SVG = 'http://www.w3.org/2000/svg';

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const svg = (tag, attrs, text) => {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
};

const DEPS = {
  shared: ['Shared with root'],
  'shared-outdated': ['Shared, lockfile differs', 'warn'],
  copy: ['Own copy'],
  'needs-install': ['Own copy, run install', 'warn'],
  own: ['Own folder'],
  missing: ['Not linked', 'warn'],
};

const name = (w) => w.branch ?? `detached ${w.head.slice(0, 7)}`;

/** One row per branch, indented under the branch it forked from. */
function forks(trees) {
  const nodes = new Map();
  const add = (id, parent, tree) => {
    const node = nodes.get(id) ?? { id, children: [] };
    Object.assign(node, parent && { parent }, tree && { tree, label: name(tree) });
    node.label ??= id;
    nodes.set(id, node);
  };
  for (const w of trees) {
    const id = w.branch ?? w.path;
    const parent = w.branch && w.branch !== w.base ? (w.stack?.parent ?? w.base) : undefined;
    add(id, parent, w);
    if (parent) add(parent);
  }
  for (const node of nodes.values()) if (node.parent) nodes.get(node.parent).children.push(node);

  const rows = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (seen.has(node)) return;
    seen.add(node);
    node.row = rows.length;
    node.depth = depth;
    rows.push(node);
    node.children.forEach((child) => visit(child, depth + 1));
  };
  [...nodes.values()].filter((n) => !n.parent).forEach((n) => visit(n, 0));
  nodes.forEach((n) => visit(n, 0));

  const x = (n) => 8 + n.depth * 16;
  const y = (n) => 11 + n.row * 22;
  const root = svg('svg', { height: rows.length * 22, role: 'img', 'aria-label': 'Branch fork graph' });
  for (const n of rows) {
    const parent = n.parent && nodes.get(n.parent);
    if (parent) root.append(svg('path', { d: `M${x(parent)} ${y(parent) + 5}V${y(n)}H${x(n) - 4}` }));
  }
  for (const n of rows) {
    const restack = n.tree?.stack?.needsRestack;
    root.append(svg('circle', { cx: x(n), cy: y(n), r: 4, class: n.tree ? '' : 'ghost' }));
    root.append(svg('text', { x: x(n) + 10, y: y(n) + 4, class: restack ? 'warn' : '' }, restack ? `⚠ ${n.label}` : n.label));
    if (restack) root.lastChild.append(svg('title', {}, 'Needs restack'));
  }
  return root;
}

function card(w, current) {
  const box = el('div', w.path === current ? 'card current' : 'card');
  box.append(el('div', 'title', name(w)), el('div', 'path', w.path));

  const meta = [
    w.stack ? `on ${w.stack.parent}` : w.base && w.branch !== w.base ? `from ${w.base}` : '',
    w.ahead || w.behind ? `↑${w.ahead} ↓${w.behind}` : '',
    w.stack?.pr ? `PR #${w.stack.pr.number} ${w.stack.pr.state.toLowerCase()}` : '',
  ].filter(Boolean).join(' · ');
  if (meta) box.append(el('div', 'meta', meta));

  const badges = el('div', 'badges');
  const badge = (text, kind) => badges.append(el('span', kind ? `badge ${kind}` : 'badge', text));
  if (w.isMain) badge('Root');
  if (w.path === current) badge('This window');
  if (DEPS[w.deps]) badge(...DEPS[w.deps]);
  if (w.changes) badge(`${w.changes} changed`);
  if (w.stack?.needsRestack) badge('Needs restack', 'warn');
  if (w.locked) badge('Locked');
  if (w.prunable) badge('Missing on disk', 'warn');
  box.append(badges);

  const actions = el('div', 'actions');
  const button = (label, command, className) => {
    const node = el('button', className, label);
    node.addEventListener('click', () => {
      if (command === 'changes') set({ open: state.open === w.path ? undefined : w.path, detail: undefined });
      vscode.postMessage({ command, path: w.path });
    });
    actions.append(node);
  };
  if (!w.prunable) {
    if (w.path !== current) {
      button('Open in new window', 'openNew', 'primary');
      button('Open here', 'openHere');
    }
    if (!w.isMain) {
      button('Link', 'link');
      if (['shared', 'shared-outdated', 'copy', 'needs-install'].includes(w.deps)) button('Unlink', 'unlink');
      if (w.stack?.needsRestack) button('Restack', 'restack');
      if (w.path !== current) button('Remove', 'remove');
    }
  }
  if (!w.prunable) {
    if (w.branch) button('Commits', 'commits');
    if (w.changes) button(`${w.changes} changed files`, 'changes');
  }
  if (!w.isMain) button(w.locked ? 'Unlock' : 'Lock', w.locked ? 'unlock' : 'lock');
  box.append(actions);
  if (state.open === w.path) box.append(code(state.detail));
  return box;
}

const TABS = [['worktrees', 'Worktrees'], ['launchpad', 'Launchpad'], ['graph', 'Graph'], ['history', 'File history']];
const LANES = ['#4ec07a', '#4aa8e8', '#e8a33d', '#b180e8', '#e86a66', '#d9bd3a'];
let state = { tab: 'worktrees', trees: [] };

const send = (command, extra) => vscode.postMessage({ command, ...extra });
const set = (change) => {
  state = { ...state, ...change };
  draw();
};
const action = (label, run, className) => {
  const node = el('button', className, label);
  node.addEventListener('click', run);
  return node;
};

/** A diff or file list, coloured by each line's first character. */
function code(text) {
  if (text === undefined) return el('div', 'meta', 'Reading…');
  const block = el('pre', 'code');
  for (const line of (text || 'Nothing to show.').split('\n')) {
    const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '';
    block.append(el('div', kind, line || ' '));
  }
  return block;
}

/** A pressable row that opens what `below` returns. */
function row(key, content, below, onOpen) {
  const open = state.open === key;
  const box = el('div', open ? 'item open' : 'item');
  const head = el('button', 'row');
  head.setAttribute('aria-expanded', open);
  head.append(...content);
  head.addEventListener('click', () => {
    set({ open: open ? undefined : key, detail: undefined });
    if (!open) onOpen?.();
  });
  box.append(head);
  if (open) box.append(below());
  return box;
}

function launchpad() {
  if (!state.prs) return [el('div', 'message', 'Reading pull requests…')];
  if (!state.prs.length) return [el('div', 'message', 'No open pull requests in this repository.')];
  return state.prs.flatMap((g) => [
    el('h3', '', `${g.title} · ${g.prs.length}`),
    ...g.prs.map((p) => {
      const note = p.conflicts ? 'Conflicts' : p.checks === 'fail' ? 'Checks failing'
        : p.review === 'CHANGES_REQUESTED' ? 'Changes asked' : p.review === 'APPROVED' ? 'Approved'
        : p.checks === 'pending' ? 'Checks running' : p.draft ? 'Draft' : '';
      const text = el('div', 'grow');
      text.append(el('div', 'title', p.title), el('div', 'meta', `#${p.number} · ${p.author} · +${p.added} −${p.removed} · ${p.branch}`));
      const content = [text];
      if (note) content.push(el('span', /Conflicts|failing|asked/.test(note) ? 'badge warn' : 'badge', note));
      return row(`pr:${p.number}`, content, () => {
        const actions = el('div', 'actions');
        actions.append(
          action('Open in worktree', () => send('openPr', { number: p.number }), 'primary'),
          action('View on GitHub', () => send('openUrl', { url: p.url })),
        );
        return actions;
      });
    }),
  ]);
}

/** One row's slice of the commit lines. Rows touch, so the slices join into whole lines. */
function lanes(r, width) {
  const height = 26;
  const mid = height / 2;
  const x = (lane) => 8 + lane * 12;
  const root = svg('svg', { class: 'lanes', width, height, 'aria-hidden': 'true' });
  const line = (d, lane) => root.append(svg('path', { d, stroke: LANES[lane % LANES.length], fill: 'none', 'stroke-width': 2 }));
  r.through.forEach((i) => line(`M${x(i)} 0V${height}`, i));
  r.from.forEach((i) => line(`M${x(i)} 0C${x(i)} ${mid / 2} ${x(r.lane)} ${mid / 2} ${x(r.lane)} ${mid}`, i));
  r.to.forEach((i) => line(`M${x(r.lane)} ${mid}C${x(r.lane)} ${mid * 1.5} ${x(i)} ${mid * 1.5} ${x(i)} ${height}`, i));
  root.append(svg('circle', { cx: x(r.lane), cy: mid, r: 4, fill: LANES[r.lane % LANES.length] }));
  return root;
}

function graph() {
  if (!state.graph) return [el('div', 'message', 'Reading commits…')];
  const { rows, ref } = state.graph;
  const widest = Math.max(0, ...rows.flatMap((r) => [r.lane, ...r.through, ...r.from, ...r.to]));
  const head = [];
  if (ref) {
    const bar = el('div', 'actions');
    bar.append(el('span', 'title', `Commits on ${ref}`), action('All branches', () => send('tab', { tab: 'graph' })));
    head.push(bar);
  }
  return [...head, ...rows.map((r) => {
    const subject = el('span', 'grow subject');
    // One name leaves room for the subject; the rest show on hover and when the row is open.
    if (r.refs.length) subject.append(el('span', 'badge', r.refs.length > 1 ? `${r.refs[0]} +${r.refs.length - 1}` : r.refs[0]));
    subject.append(r.subject);
    subject.title = `${r.subject}\n${r.author}, ${r.when}`;
    const key = `commit:${r.sha}`;
    return row(key, [lanes(r, 16 + widest * 12), subject, el('span', 'meta', r.author)], () => {
      const below = el('div', 'below');
      below.append(el('div', 'meta', [r.sha.slice(0, 10), r.author, r.when, ...r.refs].join(' · ')), code(state.detail));
      const actions = el('div', 'actions');
      actions.append(
        action('New worktree here', () => send('branchAt', { sha: r.sha }), 'primary'),
        action('Copy commit id', () => send('copy', { text: r.sha })),
      );
      (state.detail ?? '').split('\n').map((l) => l.split('\t')).filter((l) => l.length > 1).slice(0, 6).forEach((parts) => {
        const file = parts.at(-1);
        actions.append(action(`History of ${file}`, () => send('history', { file })));
      });
      below.append(actions);
      return below;
    }, () => send('detail', { key, sha: r.sha }));
  })];
}

/** Lines added above the middle and removed below it, oldest commit on the left. */
function churn(commits) {
  const most = Math.max(1, ...commits.map((c) => Math.max(c.added, c.removed)));
  const size = (n) => (n ? Math.max(2, Math.sqrt(n / most) * 30) : 0);
  const step = 100 / Math.max(commits.length, 10);
  const root = svg('svg', { class: 'churn', height: 64, role: 'img', 'aria-label': `Lines changed over ${commits.length} commits` });
  [...commits].reverse().forEach((c, i) => {
    const bar = (y, h, kind) => {
      const rect = svg('rect', { x: `${i * step}%`, width: `${step * 0.7}%`, y, height: h, class: kind });
      rect.append(svg('title', {}, `${c.subject}: +${c.added} −${c.removed}`));
      root.append(rect);
    };
    bar(32 - size(c.added), size(c.added), 'add');
    bar(33, size(c.removed), 'del');
  });
  return root;
}

function history() {
  const input = el('input');
  input.placeholder = 'Type a file name, then press Enter';
  input.value = state.history?.file ?? '';
  input.addEventListener('keydown', (e) => e.key === 'Enter' && send('history', { file: input.value }));
  const found = state.history;
  if (!found) return [input];
  if (!found.file) {
    if (!found.matches.length) return [input, el('div', 'message', 'No tracked file matches.')];
    return [input, ...found.matches.map((file) => action(file, () => send('history', { file }), 'link'))];
  }
  const people = [...new Set(found.commits.map((c) => c.author))];
  return [
    input,
    el('div', 'meta', `${found.commits.length} commits by ${people.join(', ')}`),
    churn(found.commits),
    ...found.commits.map((c) => {
      const key = `change:${c.sha}`;
      const text = el('div', 'grow');
      text.append(el('div', 'title', c.subject), el('div', 'meta', `${c.sha.slice(0, 7)} · ${c.author} · ${c.when}`));
      return row(key, [text, el('span', 'add', `+${c.added}`), el('span', 'del', `−${c.removed}`)],
        () => code(state.detail), () => send('detail', { key, sha: c.sha, paths: c.paths }));
    }),
  ];
}

function draw() {
  const tabs = el('nav');
  for (const [id, label] of TABS) {
    const tab = action(label, () => {
      set({ tab: id, open: undefined, detail: undefined, problem: undefined, ...(id === 'launchpad' && { prs: undefined }) });
      send('tab', { tab: id });
    }, id === state.tab ? 'primary' : '');
    tab.setAttribute('aria-current', id === state.tab);
    tabs.append(tab);
  }
  const body = state.problem ? [el('div', 'message', state.problem)]
    : state.tab === 'launchpad' ? launchpad()
    : state.tab === 'graph' ? graph()
    : state.tab === 'history' ? history()
    : [forks(state.trees), ...state.trees.map((w) => card(w, state.current))];
  app.className = '';
  app.replaceChildren(tabs, ...body);
}

window.addEventListener('message', ({ data }) => {
  if (data.error) return app.replaceChildren(el('div', 'message', data.error));
  // A reply for a row that has since been closed is dropped.
  if (data.detail) return data.detail.key === state.open && set({ detail: data.detail.text });
  if (data.trees) return set({ trees: data.trees, current: data.current });
  set({ problem: undefined, ...data });
});
vscode.postMessage({ command: 'ready' });

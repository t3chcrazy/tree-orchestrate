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
function graph(trees) {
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
    node.addEventListener('click', () => vscode.postMessage({ command, path: w.path }));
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
  box.append(actions);
  return box;
}

window.addEventListener('message', ({ data }) => {
  if (data.error) return app.replaceChildren(el('div', 'message', data.error));
  app.replaceChildren(graph(data.trees), ...data.trees.map((w) => card(w, data.current)));
});
vscode.postMessage({ command: 'ready' });

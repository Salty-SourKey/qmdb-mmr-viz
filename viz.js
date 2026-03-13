// ══════════════════════════════════════════
// QMDB vs MPT — Visualization Engine
// ══════════════════════════════════════════

// ── State ──
let animating = false;
let opCounter = 0;
let cachedTrie = null;
let _trieIdCounter = 0;
let pendingWrites = null;

// Slower timing to make I/O difference visceral
const QMDB_STEP_MS = 800;
const MPT_STEP_MS = 800;

// ── Init ──
seed();
renderAll();

// ══════════════════════════════════════════
// Compressed Patricia Trie
// ══════════════════════════════════════════

function buildCompressedTrie() {
  const keys = Object.keys(indexTable);
  if (keys.length === 0) return null;

  const pairs = keys.map(k => [k, indexTable[k].value]);
  const root = _buildTrieNode(pairs, 0);
  if (!root) return null;

  root.prefix = '';
  _assignTrieHashes(root);
  _trieIdCounter = 0;
  _assignTrieIds(root);
  return root;
}

function _buildTrieNode(pairs, depth) {
  if (pairs.length === 0) return null;

  // Single entry becomes a leaf
  if (pairs.length === 1) {
    const [key, value] = pairs[0];
    return { type: 'leaf', prefix: key.toLowerCase().slice(depth), key, value, children: {} };
  }

  // Group by character at depth
  const groups = {};
  pairs.forEach(([key, value]) => {
    const ch = key.toLowerCase()[depth];
    if (!groups[ch]) groups[ch] = [];
    groups[ch].push([key, value]);
  });

  const children = {};
  Object.keys(groups).sort().forEach(ch => {
    const group = groups[ch];

    // Find longest common prefix within this group
    const first = group[0][0].toLowerCase();
    let len = 1;
    while (depth + len < first.length) {
      const c = first[depth + len];
      let allMatch = true;
      for (const [k] of group) {
        const lk = k.toLowerCase();
        if (depth + len >= lk.length || lk[depth + len] !== c) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) break;
      len++;
    }

    const commonPrefix = first.slice(depth, depth + len);
    const child = _buildTrieNode(group, depth + len);
    if (child) {
      if (child.type === 'leaf') {
        // Merge remaining suffix into leaf prefix
        child.prefix = commonPrefix + child.prefix;
      } else {
        child.prefix = commonPrefix;
      }
      children[child.prefix] = child;
    }
  });

  return { type: 'branch', prefix: '', children, key: null, value: null };
}

function _assignTrieHashes(node) {
  if (node.type === 'leaf') {
    node.hash = simpleHash('leaf:' + node.key + ':' + node.value);
  } else {
    Object.values(node.children).forEach(_assignTrieHashes);
    const childHashes = Object.keys(node.children).sort()
      .map(k => node.children[k].hash).join('|');
    node.hash = simpleHash('branch:' + node.prefix + ':' + childHashes);
  }
}

function _assignTrieIds(node) {
  node.id = 'tn-' + (_trieIdCounter++);
  Object.values(node.children).forEach(_assignTrieIds);
}

function walkCompressedTrie(root, key) {
  const path = [root];
  const lower = key.toLowerCase();
  let depth = 0;
  let node = root;

  while (node.type === 'branch' && depth < lower.length) {
    let found = false;
    for (const child of Object.values(node.children)) {
      if (lower.slice(depth).startsWith(child.prefix)) {
        path.push(child);
        depth += child.prefix.length;
        node = child;
        found = true;
        break;
      }
    }
    if (!found) break;
  }

  return path;
}

function collectAllTrieNodes(node) {
  const result = [node];
  Object.values(node.children).forEach(child => {
    result.push(...collectAllTrieNodes(child));
  });
  return result;
}

// ══════════════════════════════════════════
// Block Step Builders
// ══════════════════════════════════════════

function buildQmdbBlockSteps(writes) {
  const oldSize = mmr.size;

  // Execute all writes (mutates state)
  doBatchWrite(writes);

  // Group new MMR nodes by height
  const heightGroups = new Map(); // height -> [pos, ...]
  for (let pos = oldSize; pos < mmr.size; pos++) {
    const node = mmr.nodes.get(pos);
    if (!node) continue;
    const h = mmr._subtreeHeight(pos);
    if (!heightGroups.has(h)) heightGroups.set(h, []);
    heightGroups.get(h).push(pos);
  }

  // Pre-existing positions (all nodes before this batch)
  const preExisting = new Set();
  for (let pos = 0; pos < oldSize; pos++) {
    if (mmr.nodes.has(pos)) preExisting.add(pos);
  }

  const steps = [];

  // Cumulative set starts with pre-existing nodes
  let cumulative = new Set(preExisting);

  // Step 1: Memory -- index updates (no new MMR nodes visible yet)
  const indexDetail = writes.map(w => `index[${w.key}]`).join(', ');
  steps.push({
    title: `Update ${writes.length} index entries`,
    detail: indexDetail,
    tag: 'memory',
    tagLabel: 'Memory',
    highlightIndexKeys: writes.map(w => w.key),
    cumulativePositions: new Set(cumulative),
  });

  // Step 2+: One disk write per height level
  const sortedHeights = [...heightGroups.keys()].sort((a, b) => a - b);
  for (const h of sortedHeights) {
    const positions = heightGroups.get(h);
    // Add this height's positions to the cumulative set
    for (const pos of positions) cumulative.add(pos);

    if (h === 0) {
      const leafDetail = writes.map(w => `${w.key}=${w.value}`).join(', ');
      steps.push({
        title: `Append ${positions.length} leaves`,
        detail: `mmr.append([${leafDetail}])`,
        tag: 'disk',
        tagLabel: '1 Seq Write',
        mmrNodePositions: positions,
        cumulativePositions: new Set(cumulative),
      });
    } else {
      steps.push({
        title: `Merge height ${h}`,
        detail: `hash(pairs) -> ${positions.length} internal node${positions.length > 1 ? 's' : ''} (concurrent)`,
        tag: 'disk',
        tagLabel: '1 Seq Write',
        mmrNodePositions: positions,
        cumulativePositions: new Set(cumulative),
      });
    }
  }

  return steps;
}

function buildMptBlockSteps(writes, trie) {
  if (!trie) {
    return [{ title: 'No trie data', detail: 'Empty', tag: 'memory', tagLabel: 'Miss', isMpt: true }];
  }

  // Walk trie for each key, collect nodes grouped by depth
  // depth 0 = root, depth N = leaf
  const depthNodes = new Map(); // depth -> Map<nodeId, node>
  const allPaths = [];

  for (const w of writes) {
    const path = walkCompressedTrie(trie, w.key);
    allPaths.push(path);
    path.forEach((node, depth) => {
      if (!depthNodes.has(depth)) depthNodes.set(depth, new Map());
      depthNodes.get(depth).set(node.id, node);
    });
  }

  const steps = [];

  // Step 1: Memory -- traverse (all cached)
  const maxDepth = Math.max(...[...depthNodes.keys()]);
  const totalNodes = [...depthNodes.values()].reduce((sum, m) => sum + m.size, 0);
  const allTraversalIds = [];
  depthNodes.forEach(nodeMap => {
    nodeMap.forEach((node, id) => allTraversalIds.push(id));
  });
  steps.push({
    title: `Traverse to ${writes.length} leaves`,
    detail: `cached: all ${totalNodes} path nodes in memory`,
    tag: 'memory',
    tagLabel: 'Memory (cached)',
    isMpt: true,
    nodeIds: allTraversalIds,
  });

  // Step 2: Write leaves (deepest depth level)
  const leafNodes = depthNodes.get(maxDepth);
  const leafDetail = writes.map(w => `put(${w.key}=${w.value})`).join(', ');
  steps.push({
    title: `Write ${writes.length} leaf nodes`,
    detail: leafDetail,
    tag: 'disk',
    tagLabel: '1 Disk Write',
    isMpt: true,
    nodeIds: leafNodes ? [...leafNodes.keys()] : [],
  });

  // Steps 3+: Update branch nodes depth by depth (deepest first, up to root)
  for (let d = maxDepth - 1; d >= 0; d--) {
    const nodesAtDepth = depthNodes.get(d);
    if (!nodesAtDepth) continue;
    const count = nodesAtDepth.size;
    const nodeIds = [...nodesAtDepth.keys()];

    let title, detail;
    if (d === 0) {
      title = 'Update root';
      detail = 'put(root) -- new root hash';
    } else {
      const prefixes = [...nodesAtDepth.values()].map(n => `"${n.prefix}"`).join(', ');
      title = `Update depth-${d} branch${count > 1 ? 'es' : ''}`;
      detail = `put(branch ${prefixes}) -- ${count} node${count > 1 ? 's' : ''}`;
    }

    steps.push({
      title,
      detail,
      tag: 'disk',
      tagLabel: '1 Disk Write',
      isMpt: true,
      nodeIds,
    });
  }

  return steps;
}

// ══════════════════════════════════════════
// Block Processor
// ══════════════════════════════════════════

async function processBlock() {
  if (animating) return;
  document.getElementById('btn-process').disabled = true;

  resetVizPanel('qmdb');
  resetVizPanel('mpt');

  const transactions = BLOCK_TRANSACTIONS;
  const writes = deriveBlockWrites(transactions);

  // Show derived writes in the block card
  const writesListEl = document.getElementById('writes-list');
  const writesItemsEl = document.getElementById('writes-list-items');
  writesItemsEl.innerHTML = '';
  writesListEl.style.display = '';
  for (let i = 0; i < writes.length; i++) {
    const chip = document.createElement('span');
    chip.className = 'write-chip';
    chip.textContent = `${writes[i].key}=${writes[i].value}`;
    writesItemsEl.appendChild(chip);
    // Stagger reveal
    setTimeout(() => chip.classList.add('visible'), i * 50);
  }

  // Store writes for the apply step
  pendingWrites = writes;

  // Show "Apply Operations" button
  document.getElementById('apply-ops-row').style.display = '';
}

async function applyOperations() {
  if (animating || !pendingWrites) return;
  animating = true;
  document.getElementById('apply-ops-row').style.display = 'none';

  const writes = pendingWrites;

  // Build pre-mutation trie for MPT traversal
  const preTrie = buildCompressedTrie();

  // Build MPT steps (uses pre-mutation trie for path walking)
  const mptSteps = buildMptBlockSteps(writes, preTrie);

  // Build QMDB steps (internally mutates mmr + index via doBatchWrite)
  const qmdbSteps = buildQmdbBlockSteps(writes);

  // Build post-mutation trie for MPT rendering
  const newTrie = buildCompressedTrie();

  // Build a mapping from old node IDs to new node IDs by walking paths in same order
  const oldIdToNewId = new Map();
  if (preTrie) {
    for (const w of writes) {
      const oldPath = walkCompressedTrie(preTrie, w.key);
      const newPath = walkCompressedTrie(newTrie, w.key);
      for (let i = 0; i < Math.min(oldPath.length, newPath.length); i++) {
        oldIdToNewId.set(oldPath[i].id, newPath[i].id);
      }
    }
  }

  // Remap all nodeIds in mptSteps
  for (const step of mptSteps) {
    if (step.nodeIds) {
      step.nodeIds = step.nodeIds.map(id => oldIdToNewId.get(id) || id);
    }
    if (step.nodeId) {
      step.nodeId = oldIdToNewId.get(step.nodeId) || step.nodeId;
    }
  }

  // QMDB onStepComplete: incrementally render index then MMR
  const qmdbOnStep = (step, i) => {
    if (i === 0) {
      renderQmdbState();
    }
    // Render MMR with only the positions visible up to this step
    renderInlineMMR(step.cumulativePositions);
    // Highlight newly written nodes
    if (step.mmrNodePositions) {
      step.mmrNodePositions.forEach(pos => {
        const el = document.getElementById('mmr-node-' + pos);
        if (el) el.classList.add('anim-write');
      });
    }
  };

  // MPT onStepComplete: swap trie at first write step
  const firstWriteIdx = mptSteps.findIndex(s => s.tag === 'disk');
  const mptOnStep = (_step, i) => {
    if (i === firstWriteIdx) {
      cachedTrie = newTrie;
      renderMptTrie();
    }
  };

  // Animate both sides in parallel
  await Promise.all([
    animateSteps('qmdb', qmdbSteps, QMDB_STEP_MS, qmdbOnStep),
    animateSteps('mpt', mptSteps, MPT_STEP_MS, mptOnStep),
  ]);

  // Final render
  cachedTrie = newTrie;
  renderAll();

  // Re-highlight MMR nodes after final render
  qmdbSteps.forEach(step => {
    if (step.mmrNodePositions) {
      step.mmrNodePositions.forEach(pos => {
        const el = document.getElementById('mmr-node-' + pos);
        if (el) el.classList.add('anim-write');
      });
    }
  });

  updateIOCounters(qmdbSteps, mptSteps);
  addHistoryEntry(writes, qmdbSteps, mptSteps);

  pendingWrites = null;
  animating = false;
  document.getElementById('btn-process').disabled = false;
}

function resetVizPanel(side) {
  document.getElementById(`${side}-timer`).textContent = '\u2014';
  document.getElementById(`${side}-timer`).classList.remove('done');
  const stepsEl = document.getElementById(`${side}-steps`);
  stepsEl.innerHTML = '';
  stepsEl.classList.remove('collapsed');
  // Remove toggle buttons
  const toggle = stepsEl.parentElement.querySelector('.viz-steps-toggle');
  if (toggle) toggle.remove();
  // Clear trie highlights
  document.querySelectorAll('.trie-node.visited, .trie-node.target, .trie-node.anim-read, .trie-node.anim-write').forEach(el => {
    el.classList.remove('visited', 'target', 'anim-read', 'anim-write');
  });
  // Clear MMR highlights
  document.querySelectorAll('.mmr-node.anim-read, .mmr-node.anim-write').forEach(el => {
    el.classList.remove('anim-read', 'anim-write');
  });
}

// ── Step Animator ──

function _createStepElement(side, i, step, totalSteps) {
  const el = document.createElement('div');
  el.className = `viz-step${step.isMpt ? ' mpt-step' : ''}`;
  el.id = `${side}-step-${i}`;
  el.innerHTML = `
    <div class="step-indicator">${i + 1}</div>
    <div class="step-content">
      <div class="step-title">${step.title}
        <span class="step-tag tag-${step.tag}">${step.tagLabel}</span>
      </div>
      <div class="step-detail">${step.detail}</div>
    </div>
    ${i < totalSteps - 1 ? '<div class="step-connector"></div>' : ''}
  `;
  return el;
}

function _highlightStep(step, animClass) {
  // Multi-node trie highlighting
  if (step.nodeIds) {
    step.nodeIds.forEach(nodeId => {
      const trieTreeNode = document.getElementById(nodeId);
      if (trieTreeNode) {
        const nodeEl = trieTreeNode.querySelector('.trie-node');
        if (nodeEl) {
          if (step.tagLabel.includes('Write')) {
            nodeEl.classList.add('visited', 'anim-write');
          } else {
            nodeEl.classList.add('visited', 'anim-read');
          }
        }
      }
    });
  }

  // Single trie node highlighting (backward compat)
  if (step.nodeId) {
    const trieTreeNode = document.getElementById(step.nodeId);
    if (trieTreeNode) {
      const nodeEl = trieTreeNode.querySelector('.trie-node');
      if (nodeEl) {
        if (step.tagLabel.includes('Write')) {
          nodeEl.classList.add('visited', 'anim-write');
        } else {
          nodeEl.classList.add('visited', 'anim-read');
        }
      }
    }
  }

  // Multi-node MMR highlighting
  if (step.mmrNodePositions) {
    step.mmrNodePositions.forEach(pos => {
      const mmrNode = document.getElementById('mmr-node-' + pos);
      if (mmrNode) mmrNode.classList.add(animClass);
    });
  }

  // Single MMR node highlighting (backward compat)
  if (step.mmrNodePos !== undefined && step.mmrNodePos !== null) {
    const mmrNode = document.getElementById('mmr-node-' + step.mmrNodePos);
    if (mmrNode) mmrNode.classList.add(animClass);
  }

  // Index row highlighting
  if (step.highlightIndex) {
    const row = document.getElementById('idx-row-' + step.highlightIndex);
    if (row) row.classList.add('flash');
  }
  if (step.highlightIndexKeys) {
    step.highlightIndexKeys.forEach(key => {
      const row = document.getElementById('idx-row-' + key);
      if (row) row.classList.add('flash');
    });
  }
}

async function animateSteps(side, steps, stepMs, onStepComplete) {
  const container = document.getElementById(`${side}-steps`);
  const timerEl = document.getElementById(`${side}-timer`);
  container.innerHTML = '';
  container.classList.remove('collapsed');

  // Remove any existing toggle
  const existingToggle = container.parentElement.querySelector('.viz-steps-toggle');
  if (existingToggle) existingToggle.remove();

  const animClass = 'anim-write';
  const totalSteps = steps.length;

  // Create toggle element (hidden initially) for progressive collapse
  const toggle = document.createElement('div');
  toggle.className = 'viz-steps-toggle';
  toggle.style.display = 'none';
  container.parentElement.insertBefore(toggle, container);

  // Animate each step progressively
  let elapsed = 0;
  for (let i = 0; i < totalSteps; i++) {
    const step = steps[i];

    // Create and show only the current step
    const el = _createStepElement(side, i, step, totalSteps);
    container.appendChild(el);
    el.classList.add('active');
    el.style.animation = 'fadeIn 0.3s ease forwards';

    // Highlight corresponding nodes
    _highlightStep(step, animClass);

    // Wait for step duration
    const isMemory = step.tag === 'memory';
    const baseDelay = isMemory ? 80 : stepMs;
    await sleep(baseDelay);
    elapsed += baseDelay;

    timerEl.textContent = elapsed + 'ms';
    el.classList.remove('active');
    el.classList.add('completed');

    // Incremental render callback
    if (onStepComplete) onStepComplete(step, i);

    // Progressive collapse: remove completed step and update toggle summary
    container.removeChild(el);
    toggle.style.display = '';
    toggle.innerHTML = `<span class="toggle-chevron">&#9654;</span> ${i + 1} of ${totalSteps}: ${step.title} &mdash; ${step.tagLabel}`;
  }

  timerEl.classList.add('done');

  // Final toggle state
  toggle.innerHTML = `<span class="toggle-chevron">&#9654;</span> ${totalSteps} steps completed`;
  toggle.addEventListener('click', () => {
    const isCollapsed = container.classList.contains('collapsed');
    if (isCollapsed) {
      container.innerHTML = '';
      steps.forEach((s, i) => {
        const el = _createStepElement(side, i, s, totalSteps);
        el.classList.add('completed');
        container.appendChild(el);
      });
      container.classList.remove('collapsed');
      toggle.classList.add('expanded');
      toggle.innerHTML = `<span class="toggle-chevron">&#9654;</span> ${totalSteps} steps &mdash; click to collapse`;
    } else {
      container.innerHTML = '';
      container.classList.add('collapsed');
      toggle.classList.remove('expanded');
      toggle.innerHTML = `<span class="toggle-chevron">&#9654;</span> ${totalSteps} steps completed`;
    }
  });
  container.classList.add('collapsed');

  return elapsed;
}


function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ══════════════════════════════════════════
// Renderers
// ══════════════════════════════════════════

function renderAll() {
  cachedTrie = buildCompressedTrie();
  renderQmdbState();
  renderMptTrie();
  renderMptCache();
  renderInlineMMR();
}

function renderQmdbState() {
  const tableEl = document.getElementById('qmdb-index-table');
  const keys = Object.keys(indexTable);
  if (keys.length === 0) {
    tableEl.innerHTML = '<div class="state-empty">No entries yet</div>';
  } else {
    tableEl.innerHTML = keys.map(k =>
      `<span class="memory-chip" id="idx-row-${escHtml(k)}"><span class="chip-key">${escHtml(k)}</span><span class="chip-val">\u2192 ${indexTable[k].location}</span></span>`
    ).join('');
  }
}

function renderMptTrie() {
  const el = document.getElementById('mpt-trie-viz');
  if (!cachedTrie) {
    el.innerHTML = '<div class="state-empty">No trie data</div>';
    return;
  }
  el.innerHTML = `<div class="trie-tree">${_renderTrieNode(cachedTrie, true)}</div>`;

  // Scale trie to fit container
  requestAnimationFrame(() => {
    const tree = el.querySelector('.trie-tree');
    if (!tree) return;
    const scaleX = el.clientWidth / tree.scrollWidth;
    const scaleY = 640 / tree.scrollHeight;
    const scale = Math.min(scaleX, scaleY, 1);
    tree.style.transform = `scale(${scale})`;
    el.style.height = (tree.scrollHeight * scale) + 'px';
  });
}

function _renderTrieNode(node, isRoot) {
  const typeClass = node.type === 'leaf' ? 'trie-node-leaf' : 'trie-node-branch';
  const typeLabel = node.type === 'leaf' ? 'L' : 'B';

  let html = `<div class="trie-tree-node" id="${node.id}">`;
  const displayPrefix = node.prefix.length > 5 ? node.prefix.slice(0, 4) + '\u2026' : node.prefix;
  html += `<div class="trie-node ${typeClass}" title="${node.type}: ${escHtml(node.prefix || 'root')} [${node.hash.slice(0,8)}]">`;
  html += `<span class="trie-type-badge">${typeLabel}</span>`;
  html += isRoot ? 'root' : escHtml(displayPrefix);
  html += '</div>';

  html += `<div class="trie-node-hash">${node.hash.slice(0, 6)}</div>`;

  if (node.type === 'leaf') {
    html += `<div class="trie-leaf-label">${escHtml(node.key)}=${escHtml(node.value)}</div>`;
  }

  const childKeys = Object.keys(node.children).sort();
  if (childKeys.length > 0) {
    html += '<div class="trie-children">';
    childKeys.forEach(k => {
      html += _renderTrieNode(node.children[k], false);
    });
    html += '</div>';
  }

  html += '</div>';
  return html;
}

function renderMptCache() {
  const cacheEl = document.getElementById('mpt-cache');
  cacheEl.innerHTML = '<div class="cache-status">All nodes cached</div>';
}

// ── I/O Counters ──

function updateIOCounters(qmdbSteps, mptSteps) {
  const qmdbDiskReads = qmdbSteps.filter(s => s.tag === 'disk' && s.tagLabel.includes('Read')).length;
  const qmdbDiskWrites = qmdbSteps.filter(s => s.tag === 'disk' && s.tagLabel.includes('Write')).length;

  const mptDiskReads = mptSteps.filter(s => s.tagLabel.includes('Read') && s.tag === 'disk').length;
  const mptDiskWrites = mptSteps.filter(s => s.tagLabel.includes('Write') && s.tag === 'disk').length;

  document.getElementById('qmdb-reads').textContent = qmdbDiskReads;
  document.getElementById('qmdb-writes').textContent = qmdbDiskWrites;
  document.getElementById('qmdb-seeks').textContent = 0;
  document.getElementById('mpt-reads').textContent = mptDiskReads;
  document.getElementById('mpt-writes').textContent = mptDiskWrites;
  document.getElementById('mpt-seeks').textContent = 0;
}

// ── History ──

function addHistoryEntry(writes, qmdbSteps, mptSteps) {
  const list = document.getElementById('history-list');
  const qmdbDisk = qmdbSteps.filter(s => s.tag === 'disk').length;
  const mptDisk = mptSteps.filter(s => s.tag === 'disk').length;
  const el = document.createElement('div');
  el.className = 'history-entry';
  el.style.animation = 'fadeIn 0.3s ease';
  el.innerHTML = `
    <span class="history-op write">block</span>
    <span class="history-key">Block #10: 3 txs, ${writes.length} writes</span>
    <span class="history-result">QMDB: ${qmdbDisk} disk writes &middot; MPT: ${mptDisk} disk writes</span>
    <span class="history-speedup">${(mptDisk / Math.max(qmdbDisk, 1)).toFixed(1)}x fewer I/O</span>
  `;
  list.prepend(el);
  opCounter++;
}

// ══════════════════════════════════════════
// MMR Renderer
// ══════════════════════════════════════════

function renderMMR(svgId, compact, visiblePositions) {
  const svg = document.getElementById(svgId);
  if (!svg) return;

  const nodes = mmr.nodes;
  if (nodes.size === 0) {
    svg.innerHTML = '';
    return;
  }

  const nodeW = compact ? 52 : 72;
  const nodeH = compact ? 34 : 32;
  const gapX = compact ? 2 : 8;
  const gapY = compact ? 20 : 48;

  const peaks = mmr._findPeaks();
  const peakSet = new Set(peaks.map(p => p.pos));

  const positions = new Map();
  let leafX = 0;

  function layoutNode(pos) {
    const node = nodes.get(pos);
    if (!node) return null;

    if (node.isLeaf) {
      const x = leafX * (nodeW + gapX);
      leafX++;
      positions.set(pos, { x, h: getHeight(pos) });
      return { x, w: nodeW };
    }

    const left = layoutNode(node.left);
    const right = layoutNode(node.right);
    if (!left || !right) return null;

    const x = (left.x + right.x + nodeW) / 2 - nodeW / 2;
    positions.set(pos, { x, h: getHeight(pos) });
    return { x, w: right.x + nodeW - left.x };
  }

  function getHeight(pos) {
    const node = nodes.get(pos);
    if (!node || node.isLeaf) return 0;
    return 1 + getHeight(node.left);
  }

  // Layout each peak tree
  let cursor = 0;
  while (cursor < mmr.size) {
    let h = 0;
    while (cursor + (1 << (h + 2)) - 2 < mmr.size) h++;
    const peakPos = cursor + (1 << (h + 1)) - 2;
    if (peakPos < mmr.size && nodes.has(peakPos)) {
      layoutNode(peakPos);
    }
    cursor = peakPos + 1;
  }

  let maxH = 0;
  positions.forEach(p => { if (p.h > maxH) maxH = p.h; });

  const totalW = leafX * (nodeW + gapX);
  const totalH = (maxH + 1) * (nodeH + gapY) + (compact ? 20 : 40);
  svg.setAttribute('viewBox', `0 0 ${totalW + 20} ${totalH}`);
  if (!compact) svg.style.height = totalH + 'px';

  let svgContent = '';

  // Edges (skip if parent or child not visible)
  nodes.forEach((node, pos) => {
    if (!node.isLeaf && positions.has(pos)) {
      if (visiblePositions && !visiblePositions.has(pos)) return;
      const p = positions.get(pos);
      const py = (maxH - p.h) * (nodeH + gapY) + 10;
      const px = p.x + nodeW / 2;

      [node.left, node.right].forEach(childPos => {
        if (positions.has(childPos) && (!visiblePositions || visiblePositions.has(childPos))) {
          const c = positions.get(childPos);
          const cy = (maxH - c.h) * (nodeH + gapY) + 10;
          const cx = c.x + nodeW / 2;
          svgContent += `<line class="mmr-edge" x1="${px}" y1="${py + nodeH}" x2="${cx}" y2="${cy}" />`;
        }
      });
    }
  });

  // Nodes (skip if not in visiblePositions when filtering)
  nodes.forEach((node, pos) => {
    if (!positions.has(pos)) return;
    if (visiblePositions && !visiblePositions.has(pos)) return;
    const p = positions.get(pos);
    const x = p.x;
    const y = (maxH - p.h) * (nodeH + gapY) + 10;
    const isPeak = peakSet.has(pos);
    const cls = node.isLeaf ? 'leaf' : 'internal';
    const peakCls = isPeak ? ' peak' : '';
    const flashCls = node.flash ? ' flash' : '';

    svgContent += `<g class="mmr-node ${cls}${peakCls}${flashCls}" id="mmr-node-${pos}" transform="translate(${x},${y})">`;
    svgContent += `<rect width="${nodeW}" height="${nodeH}" />`;

    if (node.isLeaf && node.label) {
      const labelFontSize = compact ? 8 : 10;
      if (compact && node.label.includes('=')) {
        const [name, val] = node.label.split('=');
        svgContent += `<text class="label-text" x="${nodeW/2}" y="${nodeH/2 - 5}" text-anchor="middle" dominant-baseline="middle" style="font-size:${labelFontSize}px">${escHtml(name)}</text>`;
        svgContent += `<text class="label-text" x="${nodeW/2}" y="${nodeH/2 + 7}" text-anchor="middle" dominant-baseline="middle" style="font-size:${labelFontSize}px">=${escHtml(val)}</text>`;
      } else {
        svgContent += `<text class="label-text" x="${nodeW/2}" y="${nodeH/2}" text-anchor="middle" dominant-baseline="middle" style="font-size:${labelFontSize}px">${escHtml(node.label)}</text>`;
      }
    }

    const fontSize = compact ? 7 : 9;
    svgContent += `<text class="hash-text" x="${nodeW/2}" y="${nodeH + (compact ? 10 : 12)}" text-anchor="middle" style="font-size:${fontSize}px">${node.hash.slice(0, compact ? 6 : 8)}</text>`;

    if (isPeak && !compact) {
      svgContent += `<text class="peak-label" x="${nodeW/2}" y="-6" text-anchor="middle">peak</text>`;
    }

    svgContent += '</g>';
  });

  svg.innerHTML = svgContent;

  // Clear flash flags
  nodes.forEach(n => { n.flash = false; });
}

function renderInlineMMR(visiblePositions) {
  renderMMR('qmdb-mmr-svg', true, visiblePositions);
}

// ── QMDB Data Model ──
// Shared namespace for cross-file communication
window.QMDB = {};

// Simple hash function (djb2 variant, returns 16 hex chars)
function simpleHash(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function escHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── MMR Logic ──
class MMR {
  constructor() {
    this.nodes = new Map();
    this.leafCount = 0;
    this.size = 0;
  }

  appendLeaf(label, opString) {
    const leafIdx = this.leafCount;
    let pos = this.size;
    const leafHash = simpleHash(pos + '|' + opString);
    this.nodes.set(pos, { hash: leafHash, label, isLeaf: true, leafIndex: leafIdx, left: null, right: null, flash: true });
    this.leafCount++;
    this.size++;

    let height = 0;
    while (true) {
      const rightPos = pos;
      const rightH = height;
      const rightSize = (1 << (rightH + 1)) - 1;
      const leftPos = pos - rightSize;
      if (leftPos < 0) break;
      const leftNode = this.nodes.get(leftPos);
      if (!leftNode) break;
      const leftH = this._subtreeHeight(leftPos);
      if (leftH !== rightH) break;

      const parentPos = this.size;
      const parentHash = simpleHash(parentPos + '|' + this.nodes.get(leftPos).hash + '|' + this.nodes.get(rightPos).hash);
      this.nodes.set(parentPos, { hash: parentHash, label: '', isLeaf: false, left: leftPos, right: rightPos, flash: true });
      pos = parentPos;
      height++;
      this.size++;
    }

    return leafIdx;
  }

  _subtreeHeight(pos) {
    const node = this.nodes.get(pos);
    if (!node) return -1;
    if (node.isLeaf) return 0;
    return 1 + this._subtreeHeight(node.left);
  }

  _findPeaks() {
    if (this.size === 0) return [];
    const peaks = [];
    let pos = 0;
    while (pos < this.size) {
      let h = 0;
      while (pos + (1 << (h + 2)) - 2 < this.size) {
        h++;
      }
      const peakPos = pos + (1 << (h + 1)) - 2;
      if (peakPos < this.size && this.nodes.has(peakPos)) {
        peaks.push({ pos: peakPos, height: h });
      }
      pos = peakPos + 1;
    }
    return peaks;
  }

  getBagOfPeaksHash() {
    const peaks = this._findPeaks();
    if (peaks.length === 0) return '--------';
    const concat = peaks.map(p => this.nodes.get(p.pos).hash).join('|');
    return simpleHash('root|' + concat);
  }
}

// ── State ──
const mmr = new MMR();
const operations = [];
const indexTable = {};

// ── Data Operations (return descriptors for animation) ──
function doWrite(key, value) {
  const opStr = `Update(${key}, ${value})`;
  const leafIdx = mmr.appendLeaf(`${key}=${value}`, opStr);

  let prevLocation = null;
  if (indexTable[key] !== undefined) {
    prevLocation = indexTable[key].location;
    operations[prevLocation].active = false;
  }

  operations.push({ type: 'Update', key, value, leafIndex: leafIdx, active: true });
  indexTable[key] = { location: leafIdx, value };

  return { key, value, leafIndex: leafIdx, prevLocation };
}

function doRead(key) {
  if (indexTable[key] === undefined) {
    return { key, found: false, location: null, value: null };
  }
  const entry = indexTable[key];
  return { key, found: true, location: entry.location, value: entry.value };
}

function seed() {
  const ops = [
    // A-subtree: just one shallow entry
    { key: 'Arthur', value: '70' },

    // B-subtree: just one shallow entry
    { key: 'Bob', value: '200' },

    // C-subtree: deep chain through christ→christi→christian→christiann
    { key: 'Carlos', value: '120' },
    { key: 'Christina', value: '250' },
    { key: 'Christiana', value: '235' },
    { key: 'Christianna', value: '237' },
    { key: 'Christianne', value: '238' },

    // E-subtree: deep chain through em→emili→emilia→emiliann
    { key: 'Emily', value: '335' },
    { key: 'Emilianna', value: '360' },
  ];

  ops.forEach(op => {
    doWrite(op.key, op.value);
  });
}

// ── Block Processing ──
const BLOCK_TRANSACTIONS = [
  { from: 'Christiana', to: 'Christianne', amount: 35 },
  { from: 'Emily', to: 'Emilianna', amount: 100 },
  { from: 'Arthur', to: 'Bob', amount: 30 },
];

function deriveBlockWrites(transactions) {
  const writes = [];
  for (const tx of transactions) {
    const fromEntry = indexTable[tx.from];
    const toEntry = indexTable[tx.to];
    const fromBal = fromEntry ? parseInt(fromEntry.value, 10) : 0;
    const toBal = toEntry ? parseInt(toEntry.value, 10) : 0;
    writes.push({ key: tx.from, value: String(fromBal - tx.amount) });
    writes.push({ key: tx.to, value: String(toBal + tx.amount) });
  }
  return writes;
}

function doBatchWrite(writes) {
  return writes.map(w => doWrite(w.key, w.value));
}

// ── Export ──
window.QMDB = {
  simpleHash,
  escHtml,
  MMR,
  mmr,
  operations,
  indexTable,
  doWrite,
  doRead,
  seed,
  BLOCK_TRANSACTIONS,
  deriveBlockWrites,
  doBatchWrite,
};

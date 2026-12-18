// Biological Neuron & Synapse Map for T3 Shared Second Brain
// Zero dependencies, flat solid brand colors (zero gradients), theme-aware, HiDPI Canvas, CSP-safe ES Module

const CATEGORY_COLORS = {
  decisions: '#6366f1',
  codebase_understanding: '#10a37f',
  agent_discoveries: '#0ea5e9',
  projects: '#a855f7',
  research: '#14b8a6',
  lessons_learned: '#f59e0b',
  execution_summaries: '#d97757',
  tasks: '#4285f4',
  user_preferences: '#ec4899',
  important_conversations: '#8b5cf6',
  global: '#71717a',
};

const SOURCE_COLORS = {
  codex: '#10a37f',
  claude: '#d97757',
  agy: '#4285f4',
  opencode: '#16a34a',
  clixad: '#a855f7',
  t3: '#a3e635',
  user: '#0ea5e9',
};

function sourceKey(mem) {
  const raw = String(mem.source_id || mem.source_type || 'user').toLowerCase();
  if (raw.startsWith('codex')) return 'codex';
  if (raw.startsWith('claude')) return 'claude';
  if (raw.startsWith('agy') || raw.startsWith('gemini')) return 'agy';
  if (raw.startsWith('opencode')) return 'opencode';
  if (raw.startsWith('clixad')) return 'clixad';
  if (raw === 't3' || raw === 'orchestrator' || raw === 'system') return 't3';
  return 'user';
}

function sourceLabel(key) {
  return {
    codex: 'Codex',
    claude: 'Claude Code',
    agy: 'Antigravity (Gemini)',
    opencode: 'OpenCode',
    clixad: 'Clixad Free',
    t3: 'CEO T3',
    user: 'User',
  }[key] || key;
}

function categoryLabel(cat) {
  return String(cat || 'global').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** Deterministic pseudo-random [0, 1) from string so neuron layout stays stable across redraws. */
function hash01(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function fitText(ctx, text, maxW) {
  const s = String(text || '');
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? s.slice(0, lo) + '…' : '';
}

function getThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fb) => cs.getPropertyValue(name).trim() || fb;
  return {
    bg: v('--bg', '#09090b'),
    surface: v('--surface', '#111114'),
    surface2: v('--surface-2', '#18181b'),
    border: v('--border', 'rgba(255,255,255,0.08)'),
    borderStrong: v('--border-strong', 'rgba(255,255,255,0.18)'),
    text: v('--text', '#fafafa'),
    text2: v('--text-2', '#d4d4d8'),
    muted: v('--muted', '#a1a1aa'),
  };
}

/** Evaluate a point on a quadratic Bézier curve at parameter t in [0, 1]. */
function quadPoint(p0, cp, p1, t) {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * cp.x + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * cp.y + t * t * p1.y,
  };
}

export function createBrainGraph({ canvas, onSelectMemory, onStats }) {
  const ctx = canvas.getContext('2d');
  let width = 640;
  let height = 460;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  let memories = [];
  let groupBy = 'category'; // 'category' | 'agent'
  let active = false;
  let rafId = null;
  let lastTick = 0;

  // World-space neural network graph
  let nodes = [];     // { id, kind: 'core'|'cluster'|'memory', x, y, r, color, ringColor, label, sublabel, memory?, groupKey?, dendrites: [...] }
  let nodeMap = new Map();
  let edges = [];     // { id, from, to, kind: 'core'|'dendrite'|'synapse', cpX, cpY, color, weight }
  let pulses = [];    // { edgeIdx, t, speed, color, size }
  let groupCount = 0;

  // Interactive camera & selection
  let cam = { x: 0, y: 0, scale: 1 };
  let dragging = false;
  let dragStart = { x: 0, y: 0, camX: 0, camY: 0 };
  let movedDuringDrag = false;
  let hoveredNode = null;
  let selectedId = null;
  let focusedClusterKey = null;

  function resize() {
    const rect = canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width < 10 || rect.height < 10) return;
    width = Math.floor(rect.width);
    height = Math.floor(rect.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    computeLayout();
    draw();
  }

  function makeDendrites(seed, count, baseR) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (hash01(`${seed}:a:${i}`) - 0.5) * 0.45;
      const len = baseR * (1.45 + hash01(`${seed}:l:${i}`) * 0.75);
      const forkAngle = (hash01(`${seed}:f:${i}`) - 0.5) * 0.7;
      out.push({ angle: a, len, forkAngle });
    }
    return out;
  }

  function computeLayout() {
    nodes = [];
    nodeMap = new Map();
    edges = [];
    pulses = [];
    groupCount = 0;

    if (!memories.length) {
      onStats?.({ nodes: 0, groups: 0, edges: 0 });
      return;
    }

    const groups = new Map();
    for (const m of memories) {
      const key = groupBy === 'agent' ? sourceKey(m) : (m.category || 'global');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }

    const groupList = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    groupCount = groupList.length;

    const minDim = Math.min(width, height);
    const clusterRingR = Math.max(105, Math.min(210, minDim * 0.31));

    // 1. Central Cortex Neuron (Shared Second Brain)
    const core = {
      id: '__core__',
      kind: 'core',
      x: 0,
      y: 0,
      r: 20,
      color: '#a3e635',
      ringColor: '#a3e635',
      label: 'T3 BRAIN',
      sublabel: `${memories.length} neurons`,
      dendrites: makeDendrites('__core__', 8, 20),
    };
    nodes.push(core);
    nodeMap.set(core.id, core);

    // 2. Cluster Soma Neurons + Branching Memory Neurons
    const memNodes = [];
    groupList.forEach(([key, list], gi) => {
      const baseAngle = (gi / Math.max(1, groupList.length)) * Math.PI * 2 - Math.PI / 2;
      const jitterA = (hash01(`ga:${key}`) - 0.5) * 0.22;
      const angle = baseAngle + jitterA;
      const radialFactor = groupList.length > 5 ? (gi % 2 === 0 ? 1.06 : 0.88) : 1.0;
      const cx = Math.cos(angle) * clusterRingR * radialFactor;
      const cy = Math.sin(angle) * clusterRingR * radialFactor;

      const color = groupBy === 'agent'
        ? (SOURCE_COLORS[key] || '#71717a')
        : (CATEGORY_COLORS[key] || '#71717a');
      const label = groupBy === 'agent' ? sourceLabel(key) : categoryLabel(key);
      const somaR = Math.max(12, Math.min(18, 11 + Math.sqrt(list.length) * 1.8));

      const clusterNode = {
        id: `cluster:${key}`,
        kind: 'cluster',
        groupKey: key,
        x: cx,
        y: cy,
        r: somaR,
        color,
        ringColor: color,
        label,
        sublabel: `${list.length}`,
        count: list.length,
        dendrites: makeDendrites(`cluster:${key}`, 6, somaR),
      };
      nodes.push(clusterNode);
      nodeMap.set(clusterNode.id, clusterNode);

      // Curved axon from Core -> Cluster Soma
      const midX = cx * 0.5;
      const midY = cy * 0.5;
      const perpX = -cy * 0.14 * (gi % 2 === 0 ? 1 : -1);
      const perpY = cx * 0.14 * (gi % 2 === 0 ? 1 : -1);
      edges.push({
        id: `e:core:${key}`,
        from: core.id,
        to: clusterNode.id,
        kind: 'core',
        cpX: midX + perpX,
        cpY: midY + perpY,
        color,
        weight: 2,
      });

      // Arrange memory neurons organically around their cluster soma (outward fan / golden spiral)
      const fanSpread = Math.min(Math.PI * 1.45, Math.max(Math.PI * 0.55, list.length * 0.34));
      list.forEach((m, mi) => {
        const ring = Math.floor(mi / 7);
        const posInRing = mi % 7;
        const countInRing = Math.min(7, list.length - ring * 7);
        const t = countInRing === 1 ? 0 : (posInRing / (countInRing - 1)) - 0.5;
        const memAngle = angle + t * fanSpread + (hash01(`ma:${m.id}`) - 0.5) * 0.24;
        const dist = 48 + ring * 36 + hash01(`md:${m.id}`) * 18;
        const mx = cx + Math.cos(memAngle) * dist;
        const my = cy + Math.sin(memAngle) * dist;

        const srcKey = sourceKey(m);
        const srcColor = SOURCE_COLORS[srcKey] || '#71717a';
        const r = Math.max(5.5, Math.min(10.5, 5.5 + Math.log2(1 + (m.content?.length || 60) / 90) * 1.3));

        const memNode = {
          id: m.id,
          kind: 'memory',
          groupKey: key,
          x: mx,
          y: my,
          r,
          color: srcColor,
          ringColor: color,
          label: m.title || 'Untitled memory',
          sublabel: sourceLabel(srcKey),
          memory: m,
          tags: Array.isArray(m.tags) ? m.tags.map(tg => String(tg).toLowerCase()) : [],
          dendrites: makeDendrites(m.id, 4, r),
        };
        nodes.push(memNode);
        nodeMap.set(memNode.id, memNode);
        memNodes.push(memNode);

        // Dendritic axon from Cluster Soma -> Memory Neuron
        const dx = mx - cx;
        const dy = my - cy;
        const bend = (hash01(`eb:${m.id}`) - 0.5) * 0.32;
        edges.push({
          id: `e:${key}:${m.id}`,
          from: clusterNode.id,
          to: memNode.id,
          kind: 'dendrite',
          cpX: cx + dx * 0.5 - dy * bend,
          cpY: cy + dy * 0.5 + dx * bend,
          color,
          weight: 1.25,
        });
      });
    });

    // 3. Cross-Cluster Synapses (memories sharing a meaningful tag)
    const tagBuckets = new Map();
    const skipTags = new Set(['auto', 'command', 'global', 'session', 'chat', 'team']);
    for (const mn of memNodes) {
      for (const tg of mn.tags) {
        if (!tg || tg.length < 3 || skipTags.has(tg)) continue;
        if (!tagBuckets.has(tg)) tagBuckets.set(tg, []);
        tagBuckets.get(tg).push(mn);
      }
    }

    const seenPairs = new Set();
    let crossCount = 0;
    const MAX_CROSS = 48;
    for (const [tag, list] of tagBuckets.entries()) {
      if (list.length < 2 || crossCount >= MAX_CROSS) continue;
      // Chain up to 5 neurons per shared tag so synapses stay clean and legible
      const capped = list.slice(0, 6);
      for (let i = 0; i < capped.length - 1 && crossCount < MAX_CROSS; i++) {
        const a = capped[i];
        const b = capped[i + 1];
        if (a.groupKey === b.groupKey) continue;
        const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        const midX = (a.x + b.x) * 0.5;
        const midY = (a.y + b.y) * 0.5;
        // Pull cross-synapse gently toward center so it curves organically
        edges.push({
          id: `syn:${pairKey}`,
          from: a.id,
          to: b.id,
          kind: 'synapse',
          tag,
          cpX: midX * 0.82,
          cpY: midY * 0.82,
          color: a.color,
          weight: 0.9,
        });
        crossCount++;
      }
    }

    // 4. Seed live action-potential pulses traveling along axons & synapses
    const pulseCount = Math.min(28, Math.max(8, Math.floor(edges.length * 0.35)));
    for (let i = 0; i < pulseCount && edges.length > 0; i++) {
      const edgeIdx = Math.floor(hash01(`pulse:${i}:${edges.length}`) * edges.length);
      const e = edges[edgeIdx];
      pulses.push({
        edgeIdx,
        t: hash01(`pt:${i}`),
        speed: e.kind === 'core' ? 0.32 + hash01(`ps:${i}`) * 0.22 : 0.24 + hash01(`ps:${i}`) * 0.26,
        color: e.color,
        size: e.kind === 'core' ? 3.2 : 2.3,
      });
    }

    onStats?.({ nodes: memories.length, groups: groupCount, edges: edges.length });
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - width / 2 - cam.x) / cam.scale,
      y: (sy - height / 2 - cam.y) / cam.scale,
    };
  }

  function getConnectedSet(node) {
    if (!node) return null;
    const set = new Set([node.id]);
    if (node.kind === 'cluster') {
      set.add('__core__');
      for (const n of nodes) {
        if (n.groupKey === node.groupKey) set.add(n.id);
      }
    }
    for (const e of edges) {
      if (e.from === node.id) set.add(e.to);
      if (e.to === node.id) set.add(e.from);
    }
    return set;
  }

  function drawNeuronSoma(n, theme, isHot, isDim) {
    ctx.save();
    ctx.globalAlpha = isDim ? 0.22 : 1;

    // 1. Short organic dendritic spines around the soma
    ctx.strokeStyle = n.ringColor;
    ctx.lineWidth = n.kind === 'core' ? 1.4 : n.kind === 'cluster' ? 1.15 : 0.85;
    ctx.globalAlpha = isDim ? 0.1 : (isHot ? 0.85 : 0.38);
    for (const d of n.dendrites) {
      const x1 = n.x + Math.cos(d.angle) * (n.r * 0.9);
      const y1 = n.y + Math.sin(d.angle) * (n.r * 0.9);
      const x2 = n.x + Math.cos(d.angle) * d.len;
      const y2 = n.y + Math.sin(d.angle) * d.len;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      // Tiny dendritic fork tip for core & cluster neurons
      if (n.kind !== 'memory') {
        const fx = x2 + Math.cos(d.angle + d.forkAngle) * (n.r * 0.45);
        const fy = y2 + Math.sin(d.angle + d.forkAngle) * (n.r * 0.45);
        ctx.lineTo(fx, fy);
      }
      ctx.stroke();
    }

    // 2. Outer cell membrane ring (flat solid, zero gradient)
    ctx.globalAlpha = isDim ? 0.2 : 1;
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r + (isHot ? 3.5 : 2), 0, Math.PI * 2);
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.lineWidth = isHot ? 2 : 1.25;
    ctx.strokeStyle = isHot ? n.color : n.ringColor;
    ctx.stroke();

    // 3. Solid neuron soma body
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fillStyle = n.kind === 'memory' ? n.color : theme.surface2;
    ctx.fill();

    // 4. Inner nucleus (for core & cluster somas, or bright center dot for selected memory)
    if (n.kind === 'core' || n.kind === 'cluster') {
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r * 0.52, 0, Math.PI * 2);
      ctx.fillStyle = n.color;
      ctx.fill();
    } else if (isHot) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, Math.max(2, n.r * 0.35), 0, Math.PI * 2);
      ctx.fillStyle = theme.text;
      ctx.fill();
    }

    ctx.restore();
  }

  function draw() {
    const theme = getThemeColors();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, width, height);

    if (!memories.length) {
      ctx.fillStyle = theme.muted;
      ctx.font = '13px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No memories to map yet. Add a memory or run an agent mission.', width / 2, height / 2);
      ctx.restore();
      return;
    }

    // Subtle neural tissue dot grid in background
    ctx.fillStyle = theme.border;
    const gridStep = 28;
    const offX = ((cam.x % gridStep) + gridStep) % gridStep;
    const offY = ((cam.y % gridStep) + gridStep) % gridStep;
    for (let gx = offX; gx < width; gx += gridStep) {
      for (let gy = offY; gy < height; gy += gridStep) {
        ctx.fillRect(gx, gy, 1, 1);
      }
    }

    // Active highlight set (hover takes priority, else focused cluster, else selected memory)
    const activeNode = hoveredNode
      || (focusedClusterKey ? nodeMap.get(`cluster:${focusedClusterKey}`) : null)
      || (selectedId ? nodeMap.get(selectedId) : null);
    const connected = getConnectedSet(activeNode);

    ctx.save();
    ctx.translate(width / 2 + cam.x, height / 2 + cam.y);
    ctx.scale(cam.scale, cam.scale);

    // 1. Axons & Synapses (curved organic Bézier fibers)
    for (const e of edges) {
      const a = nodeMap.get(e.from);
      const b = nodeMap.get(e.to);
      if (!a || !b) continue;
      const isHot = connected ? (connected.has(e.from) && connected.has(e.to)) : false;
      const isDim = connected && !isHot;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(e.cpX, e.cpY, b.x, b.y);
      ctx.strokeStyle = isHot ? e.color : (e.kind === 'synapse' ? theme.borderStrong : e.color);
      ctx.lineWidth = isHot ? e.weight + 0.9 : e.weight;
      ctx.globalAlpha = isDim
        ? 0.08
        : isHot
          ? 0.9
          : (e.kind === 'core' ? 0.42 : e.kind === 'dendrite' ? 0.34 : 0.22);
      if (e.kind === 'synapse') ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.restore();
    }

    // 2. Action-Potential Pulses (traveling neural signals)
    for (const p of pulses) {
      const e = edges[p.edgeIdx];
      if (!e) continue;
      const a = nodeMap.get(e.from);
      const b = nodeMap.get(e.to);
      if (!a || !b) continue;
      const isHot = connected ? (connected.has(e.from) && connected.has(e.to)) : true;
      if (connected && !isHot) continue;

      const pt = quadPoint(a, { x: e.cpX, y: e.cpY }, b, p.t);
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, p.size + 1.8, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.25;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, p.size, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.95;
      ctx.fill();
      ctx.restore();
    }

    // 3. Draw Neurons (memories first, then clusters, then central cortex on top)
    for (const kind of ['memory', 'cluster', 'core']) {
      for (const n of nodes) {
        if (n.kind !== kind) continue;
        const isHot = hoveredNode?.id === n.id || selectedId === n.id || (focusedClusterKey && n.id === `cluster:${focusedClusterKey}`);
        const isDim = connected && !connected.has(n.id);
        drawNeuronSoma(n, theme, isHot, isDim);
      }
    }

    // 4. Crisp Labels (core + clusters always, memory labels when zoomed in or hovered/selected)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const n of nodes) {
      const isHot = hoveredNode?.id === n.id || selectedId === n.id;
      const isDim = connected && !connected.has(n.id);

      if (n.kind === 'core') {
        ctx.save();
        ctx.globalAlpha = isDim ? 0.35 : 1;
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.fillStyle = theme.text;
        ctx.fillText(n.label, n.x, n.y + n.r + 7);
        ctx.restore();
      } else if (n.kind === 'cluster') {
        ctx.save();
        ctx.globalAlpha = isDim ? 0.25 : 0.95;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        const txt = `${n.label.toUpperCase()} · ${n.count}`;
        const tw = ctx.measureText(txt).width + 10;
        const ty = n.y + n.r + 6;
        ctx.fillStyle = theme.surface;
        ctx.strokeStyle = isHot ? n.color : theme.border;
        ctx.lineWidth = 1;
        ctx.fillRect(n.x - tw / 2, ty - 2, tw, 16);
        ctx.strokeRect(n.x - tw / 2, ty - 2, tw, 16);
        ctx.fillStyle = theme.text;
        ctx.fillText(txt, n.x, ty + 1);
        ctx.restore();
      } else if (isHot || cam.scale >= 1.25) {
        ctx.save();
        ctx.globalAlpha = isDim ? 0.15 : 0.95;
        ctx.font = '500 10px Inter, system-ui, sans-serif';
        const txt = fitText(ctx, n.label, 120);
        ctx.fillStyle = isHot ? theme.text : theme.text2;
        ctx.fillText(txt, n.x, n.y + n.r + 5);
        ctx.restore();
      }
    }

    ctx.restore();

    // 5. Floating HUD Tooltip for hovered memory neuron
    if (hoveredNode?.kind === 'memory') {
      const m = hoveredNode.memory;
      const pad = 10;
      const boxW = Math.min(280, width - 24);
      const boxH = 68;
      const bx = 12;
      const by = height - boxH - 12;
      ctx.fillStyle = theme.surface;
      ctx.strokeStyle = hoveredNode.color;
      ctx.lineWidth = 1.5;
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeRect(bx, by, boxW, boxH);

      // Left solid brand stripe
      ctx.fillStyle = hoveredNode.color;
      ctx.fillRect(bx, by, 3, boxH);

      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.font = '600 11.5px Inter, system-ui, sans-serif';
      ctx.fillStyle = theme.text;
      ctx.fillText(fitText(ctx, m.title || 'Untitled', boxW - 22), bx + pad + 2, by + 9);

      ctx.font = '500 10px "JetBrains Mono", monospace';
      ctx.fillStyle = theme.muted;
      ctx.fillText(fitText(ctx, `${hoveredNode.sublabel} · ${categoryLabel(m.category)}`, boxW - 22), bx + pad + 2, by + 26);

      ctx.font = '11px Inter, system-ui, sans-serif';
      ctx.fillStyle = theme.text2;
      ctx.fillText(fitText(ctx, String(m.content || '').replace(/\s+/g, ' '), boxW - 22), bx + pad + 2, by + 44);
    }

    // Subtle pan/zoom hint in bottom-right
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.fillStyle = theme.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Drag to pan · Scroll to zoom · Double-click to reset', width - 12, height - 10);

    ctx.restore();
  }

  function step(ts) {
    if (!active || document.hidden) {
      rafId = null;
      return;
    }
    const dt = lastTick ? Math.min(0.05, (ts - lastTick) / 1000) : 0.016;
    lastTick = ts;

    for (const p of pulses) {
      p.t += p.speed * dt;
      if (p.t >= 1) {
        p.t = 0;
        // Hop occasionally to another random axon so activity looks organic
        if (edges.length > 0 && Math.random() < 0.35) {
          p.edgeIdx = Math.floor(Math.random() * edges.length);
          const e = edges[p.edgeIdx];
          p.color = e.color;
          p.size = e.kind === 'core' ? 3.2 : 2.3;
        }
      }
    }

    draw();
    rafId = requestAnimationFrame(step);
  }

  function startLoop() {
    if (rafId || !active || document.hidden) return;
    lastTick = 0;
    rafId = requestAnimationFrame(step);
  }

  function stopLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function hitTest(sx, sy) {
    const w = screenToWorld(sx, sy);
    // Check memory neurons and clusters (top-most first)
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const hitR = n.r + 6 / cam.scale;
      const dx = w.x - n.x;
      const dy = w.y - n.y;
      if (dx * dx + dy * dy <= hitR * hitR) return n;
    }
    return null;
  }

  function getPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  canvas.addEventListener('pointerdown', (e) => {
    const p = getPos(e);
    dragging = true;
    movedDuringDrag = false;
    dragStart = { x: p.x, y: p.y, camX: cam.x, camY: cam.y };
    canvas.setPointerCapture?.(e.pointerId);
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = getPos(e);
    if (dragging) {
      const dx = p.x - dragStart.x;
      const dy = p.y - dragStart.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedDuringDrag = true;
      cam.x = dragStart.camX + dx;
      cam.y = dragStart.camY + dy;
      canvas.style.cursor = 'grabbing';
      if (!rafId) draw();
      return;
    }
    const hit = hitTest(p.x, p.y);
    if (hit !== hoveredNode) {
      hoveredNode = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      if (!rafId) draw();
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    canvas.releasePointerCapture?.(e.pointerId);
    canvas.style.cursor = hoveredNode ? 'pointer' : 'grab';

    if (!movedDuringDrag) {
      const p = getPos(e);
      const hit = hitTest(p.x, p.y);
      if (hit?.kind === 'memory') {
        selectedId = hit.id;
        focusedClusterKey = null;
        onSelectMemory?.(hit.memory);
      } else if (hit?.kind === 'cluster') {
        focusedClusterKey = focusedClusterKey === hit.groupKey ? null : hit.groupKey;
        selectedId = null;
      } else {
        focusedClusterKey = null;
      }
      if (!rafId) draw();
    }
  });

  canvas.addEventListener('pointerleave', () => {
    dragging = false;
    if (hoveredNode) {
      hoveredNode = null;
      canvas.style.cursor = 'default';
      if (!rafId) draw();
    }
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = getPos(e);
    const before = screenToWorld(p.x, p.y);
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    cam.scale = Math.max(0.45, Math.min(2.6, cam.scale * factor));
    // Zoom toward cursor
    cam.x = p.x - width / 2 - before.x * cam.scale;
    cam.y = p.y - height / 2 - before.y * cam.scale;
    if (!rafId) draw();
  }, { passive: false });

  canvas.addEventListener('dblclick', () => {
    cam = { x: 0, y: 0, scale: 1 };
    focusedClusterKey = null;
    if (!rafId) draw();
  });

  window.addEventListener('resize', () => { if (active) resize(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLoop();
    else if (active) startLoop();
  });

  return {
    setActive(isActive) {
      active = !!isActive;
      if (active) {
        resize();
        startLoop();
      } else {
        stopLoop();
      }
    },
    setData(list) {
      memories = Array.isArray(list) ? list : [];
      computeLayout();
      if (active) draw();
    },
    setGroupBy(mode) {
      groupBy = mode === 'agent' ? 'agent' : 'category';
      focusedClusterKey = null;
      computeLayout();
      if (active) draw();
    },
    redraw() {
      if (active) draw();
    },
  };
}

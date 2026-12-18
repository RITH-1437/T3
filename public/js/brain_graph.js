// Clean Neuron & Short-Note Map for T3 Shared Second Brain
// Zero dependencies, flat solid colors (zero gradients), theme-aware, HiDPI Canvas, CSP-safe ES Module

const CATEGORY_COLORS = {
  decisions: '#a3e635',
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
    claude: 'Claude',
    agy: 'Antigravity',
    opencode: 'OpenCode',
    clixad: 'Clixad',
    t3: 'CEO T3',
    user: 'User',
  }[key] || key;
}

function categoryLabel(cat) {
  return String(cat || 'global').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** Distill a memory title/content into a clean 1-line short note for the neuron canvas. */
function makeShortNote(mem, maxChars = 24) {
  const raw = String(mem.title || mem.content || 'Note')
    .replace(/^(Antigravity|Claude Code|Codex|OpenCode|Clixad|CEO T3)\s*[:\-–]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars - 1).trimEnd() + '…';
}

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
    bg: v('--bg', '#080a08'),
    surface: v('--surface', '#111511'),
    surface2: v('--surface-2', '#171c17'),
    border: v('--border', 'rgba(255,255,255,0.08)'),
    borderStrong: v('--border-strong', 'rgba(163,230,53,0.28)'),
    accent: v('--accent', '#a3e635'),
    text: v('--text', '#f7f9f5'),
    text2: v('--text-2', '#d4dbd0'),
    muted: v('--muted', '#9aa396'),
  };
}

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
  let groupBy = 'project'; // 'project' | 'category' | 'agent'
  let active = false;
  let rafId = null;
  let lastTick = 0;

  let nodes = [];
  let nodeMap = new Map();
  let edges = [];
  let pulses = [];
  let groupCount = 0;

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

    const PROJECT_PALETTE = ['#a3e635', '#10a37f', '#0ea5e9', '#a855f7', '#d97757', '#f59e0b', '#14b8a6', '#ec4899'];
    const groups = new Map();
    for (const m of memories) {
      let key;
      if (groupBy === 'agent') key = sourceKey(m);
      else if (groupBy === 'project') key = String(m.project || '').trim() || categoryLabel(m.category || 'general');
      else key = m.category || 'global';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }

    const groupList = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    groupCount = groupList.length;

    const minDim = Math.min(width, height);
    const clusterRingR = Math.max(118, Math.min(205, minDim * 0.33));

    // 1. Central Cortex Neuron (T3 Brain)
    const core = {
      id: '__core__',
      kind: 'core',
      x: 0,
      y: 0,
      r: 18,
      color: '#a3e635',
      ringColor: '#a3e635',
      label: 'T3 BRAIN',
      shortNote: `${memories.length} notes`,
    };
    nodes.push(core);
    nodeMap.set(core.id, core);

    // 2. Clean Radial Cluster Somas + Spacious Memory Neurons
    const memNodes = [];
    groupList.forEach(([key, list], gi) => {
      const angle = (gi / Math.max(1, groupList.length)) * Math.PI * 2 - Math.PI / 2;
      const cx = Math.cos(angle) * clusterRingR;
      const cy = Math.sin(angle) * clusterRingR;

      const color = groupBy === 'agent'
        ? (SOURCE_COLORS[key] || '#71717a')
        : groupBy === 'project'
          ? PROJECT_PALETTE[gi % PROJECT_PALETTE.length]
          : (CATEGORY_COLORS[key] || '#71717a');
      const label = groupBy === 'agent' ? sourceLabel(key) : groupBy === 'project' ? key : categoryLabel(key);
      const somaR = Math.max(11, Math.min(16, 10 + Math.sqrt(list.length) * 1.5));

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
        count: list.length,
      };
      nodes.push(clusterNode);
      nodeMap.set(clusterNode.id, clusterNode);

      // Gentle curved primary axon Core -> Cluster
      const perpX = -cy * 0.09 * (gi % 2 === 0 ? 1 : -1);
      const perpY = cx * 0.09 * (gi % 2 === 0 ? 1 : -1);
      edges.push({
        id: `e:core:${key}`,
        from: core.id,
        to: clusterNode.id,
        kind: 'core',
        cpX: cx * 0.5 + perpX,
        cpY: cy * 0.5 + perpY,
        color,
        weight: 1.75,
      });

      // Place memory neurons in clean concentric arcs facing outward (prevents overlap)
      const perRing = 6;
      const spread = Math.min(Math.PI * 1.2, Math.max(Math.PI * 0.5, list.length * 0.28));
      list.forEach((m, mi) => {
        const ring = Math.floor(mi / perRing);
        const pos = mi % perRing;
        const inRing = Math.min(perRing, list.length - ring * perRing);
        const t = inRing === 1 ? 0 : (pos / (inRing - 1)) - 0.5;
        const memAngle = angle + t * spread;
        const dist = 58 + ring * 44;
        const mx = cx + Math.cos(memAngle) * dist;
        const my = cy + Math.sin(memAngle) * dist;

        const srcKey = sourceKey(m);
        const srcColor = SOURCE_COLORS[srcKey] || '#71717a';
        const r = Math.max(5.5, Math.min(8.5, 5.5 + Math.log2(1 + (m.content?.length || 60) / 140)));

        const memNode = {
          id: m.id,
          kind: 'memory',
          groupKey: key,
          x: mx,
          y: my,
          r,
          color: srcColor,
          ringColor: color,
          label: m.title || 'Untitled note',
          shortNote: makeShortNote(m, 22),
          snippet: String(m.content || '').replace(/\s+/g, ' ').trim(),
          sublabel: sourceLabel(srcKey),
          memory: m,
          tags: Array.isArray(m.tags) ? m.tags.map(tg => String(tg).toLowerCase()) : [],
        };
        nodes.push(memNode);
        nodeMap.set(memNode.id, memNode);
        memNodes.push(memNode);

        // Clean dendrite curve Cluster -> Memory
        const dx = mx - cx;
        const dy = my - cy;
        const bend = (t >= 0 ? 1 : -1) * 0.14;
        edges.push({
          id: `e:${key}:${m.id}`,
          from: clusterNode.id,
          to: memNode.id,
          kind: 'dendrite',
          cpX: cx + dx * 0.5 - dy * bend,
          cpY: cy + dy * 0.5 + dx * bend,
          color,
          weight: 1.1,
        });
      });
    });

    // 3. Minimal, high-signal cross-synapses (capped at 16 so the map stays clean)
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
    const MAX_CROSS = 16;
    for (const [tag, list] of tagBuckets.entries()) {
      if (list.length < 2 || crossCount >= MAX_CROSS) continue;
      const capped = list.slice(0, 4);
      for (let i = 0; i < capped.length - 1 && crossCount < MAX_CROSS; i++) {
        const a = capped[i];
        const b = capped[i + 1];
        if (a.groupKey === b.groupKey) continue;
        const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        edges.push({
          id: `syn:${pairKey}`,
          from: a.id,
          to: b.id,
          kind: 'synapse',
          tag,
          cpX: ((a.x + b.x) * 0.5) * 0.85,
          cpY: ((a.y + b.y) * 0.5) * 0.85,
          color: a.color,
          weight: 0.9,
        });
        crossCount++;
      }
    }

    // 4. Calm action-potential pulses (10-14 smooth signals)
    const pulseCount = Math.min(14, Math.max(6, Math.floor(edges.length * 0.22)));
    for (let i = 0; i < pulseCount && edges.length > 0; i++) {
      const edgeIdx = Math.floor(hash01(`pulse:${i}:${edges.length}`) * edges.length);
      const e = edges[edgeIdx];
      pulses.push({
        edgeIdx,
        t: hash01(`pt:${i}`),
        speed: e.kind === 'core' ? 0.24 : 0.18,
        color: e.color,
        size: e.kind === 'core' ? 2.8 : 2.1,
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

  function worldToScreen(wx, wy) {
    return {
      x: wx * cam.scale + width / 2 + cam.x,
      y: wy * cam.scale + height / 2 + cam.y,
    };
  }

  function getConnectedSet(node) {
    if (!node) return null;
    const set = new Set([node.id]);
    if (node.kind === 'cluster') {
      set.add('__core__');
      for (const n of nodes) if (n.groupKey === node.groupKey) set.add(n.id);
    }
    for (const e of edges) {
      if (e.from === node.id) set.add(e.to);
      if (e.to === node.id) set.add(e.from);
    }
    return set;
  }

  function drawNeuron(n, theme, isHot, isDim) {
    ctx.save();
    ctx.globalAlpha = isDim ? 0.18 : 1;

    // Clean outer membrane ring
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r + (isHot ? 3.5 : 2), 0, Math.PI * 2);
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.lineWidth = isHot ? 2 : 1.25;
    ctx.strokeStyle = isHot ? theme.accent : n.ringColor;
    ctx.stroke();

    // Solid soma core
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fillStyle = n.kind === 'memory' ? n.color : theme.surface2;
    ctx.fill();

    // Crisp nucleus for core & clusters, highlight dot for active memory
    if (n.kind === 'core' || n.kind === 'cluster') {
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r * 0.5, 0, Math.PI * 2);
      ctx.fillStyle = n.color;
      ctx.fill();
    } else if (isHot) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, Math.max(2, n.r * 0.34), 0, Math.PI * 2);
      ctx.fillStyle = theme.text;
      ctx.fill();
    }

    ctx.restore();
  }

  function boxesOverlap(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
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

    const activeNode = hoveredNode
      || (focusedClusterKey ? nodeMap.get(`cluster:${focusedClusterKey}`) : null)
      || (selectedId ? nodeMap.get(selectedId) : null);
    const connected = getConnectedSet(activeNode);

    ctx.save();
    ctx.translate(width / 2 + cam.x, height / 2 + cam.y);
    ctx.scale(cam.scale, cam.scale);

    // 1. Clean Curved Axons & Synapses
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
      ctx.lineWidth = isHot ? e.weight + 0.8 : e.weight;
      ctx.globalAlpha = isDim
        ? 0.06
        : isHot
          ? 0.92
          : (e.kind === 'core' ? 0.36 : e.kind === 'dendrite' ? 0.28 : 0.16);
      if (e.kind === 'synapse') ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.restore();
    }

    // 2. Calm Neural Pulses
    for (const p of pulses) {
      const e = edges[p.edgeIdx];
      if (!e) continue;
      const a = nodeMap.get(e.from);
      const b = nodeMap.get(e.to);
      if (!a || !b) continue;
      if (connected && !(connected.has(e.from) && connected.has(e.to))) continue;

      const pt = quadPoint(a, { x: e.cpX, y: e.cpY }, b, p.t);
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, p.size, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.9;
      ctx.fill();
      ctx.restore();
    }

    // 3. Draw Neurons
    for (const kind of ['memory', 'cluster', 'core']) {
      for (const n of nodes) {
        if (n.kind !== kind) continue;
        const isHot = hoveredNode?.id === n.id || selectedId === n.id || (focusedClusterKey && n.id === `cluster:${focusedClusterKey}`);
        const isDim = connected && !connected.has(n.id);
        drawNeuron(n, theme, isHot, isDim);
      }
    }

    ctx.restore();

    // 4. Screen-space crisp Short Notes (collision-free pills so text never overlaps!)
    const placed = [];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // Core & Cluster badges first (highest priority)
    for (const n of nodes) {
      if (n.kind === 'memory') continue;
      const isHot = hoveredNode?.id === n.id || (focusedClusterKey && n.id === `cluster:${focusedClusterKey}`);
      const isDim = connected && !connected.has(n.id);
      const sp = worldToScreen(n.x, n.y);
      const txt = n.kind === 'core' ? n.label : `${n.label} · ${n.count}`;

      ctx.font = n.kind === 'core'
        ? '700 10px "JetBrains Mono", monospace'
        : '600 10px "JetBrains Mono", monospace';
      const tw = ctx.measureText(txt).width + 12;
      const th = 18;
      const bx = sp.x - tw / 2;
      const by = sp.y + n.r * cam.scale + 7;

      ctx.save();
      ctx.globalAlpha = isDim ? 0.25 : 0.96;
      ctx.fillStyle = theme.surface;
      ctx.strokeStyle = isHot ? theme.accent : (n.kind === 'core' ? theme.accent : theme.border);
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, tw, th);
      ctx.strokeRect(bx, by, tw, th);
      ctx.fillStyle = n.kind === 'core' ? theme.accent : theme.text;
      ctx.fillText(txt, sp.x, by + th / 2 + 0.5);
      ctx.restore();
      placed.push({ x: bx - 3, y: by - 3, w: tw + 6, h: th + 6 });
    }

    // Memory short-note labels (active/hovered first, then clean non-overlapping notes)
    const memList = nodes
      .filter(n => n.kind === 'memory')
      .sort((a, b) => {
        const aHot = (hoveredNode?.id === a.id || selectedId === a.id) ? 1 : 0;
        const bHot = (hoveredNode?.id === b.id || selectedId === b.id) ? 1 : 0;
        return bHot - aHot;
      });

    ctx.font = '500 10.5px Inter, system-ui, sans-serif';
    for (const n of memList) {
      const isHot = hoveredNode?.id === n.id || selectedId === n.id;
      const isDim = connected && !connected.has(n.id);
      if (isDim && !isHot) continue;

      const sp = worldToScreen(n.x, n.y);
      if (sp.x < -40 || sp.x > width + 40 || sp.y < -20 || sp.y > height + 20) continue;

      const txt = n.shortNote;
      const tw = ctx.measureText(txt).width + 10;
      const th = 16;
      const bx = sp.x - tw / 2;
      const by = sp.y + n.r * cam.scale + 6;
      const box = { x: bx - 2, y: by - 2, w: tw + 4, h: th + 4 };

      if (!isHot && placed.some(p => boxesOverlap(p, box))) continue;
      placed.push(box);

      ctx.save();
      ctx.globalAlpha = isHot ? 1 : 0.88;
      ctx.fillStyle = theme.surface;
      ctx.strokeStyle = isHot ? n.color : theme.border;
      ctx.lineWidth = isHot ? 1.25 : 1;
      ctx.fillRect(bx, by, tw, th);
      ctx.strokeRect(bx, by, tw, th);
      ctx.fillStyle = isHot ? theme.text : theme.text2;
      ctx.fillText(txt, sp.x, by + th / 2 + 0.5);
      ctx.restore();
    }

    // 5. Compact Top-Left Short Guide Pill
    const guideText = 'Lime = Brain · Rings = Clusters · Click any note to inspect';
    ctx.font = '500 10px "JetBrains Mono", monospace';
    const gw = ctx.measureText(guideText).width + 16;
    ctx.fillStyle = theme.surface;
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.fillRect(12, 12, gw, 22);
    ctx.strokeRect(12, 12, gw, 22);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = theme.muted;
    ctx.fillText(guideText, 20, 23);

    // 6. Crisp Bottom-Left Short Note Card on hover/select
    const cardNode = hoveredNode?.kind === 'memory'
      ? hoveredNode
      : (selectedId && nodeMap.get(selectedId)?.kind === 'memory' ? nodeMap.get(selectedId) : null);

    if (cardNode) {
      const m = cardNode.memory;
      const boxW = Math.min(310, width - 24);
      const boxH = 68;
      const bx = 12;
      const by = height - boxH - 12;

      ctx.fillStyle = theme.surface;
      ctx.strokeStyle = cardNode.color;
      ctx.lineWidth = 1.5;
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeRect(bx, by, boxW, boxH);

      ctx.fillStyle = cardNode.color;
      ctx.fillRect(bx, by, 3, boxH);

      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.font = '600 12px Inter, system-ui, sans-serif';
      ctx.fillStyle = theme.text;
      ctx.fillText(fitText(ctx, m.title || 'Untitled note', boxW - 22), bx + 12, by + 9);

      ctx.font = '500 10px "JetBrains Mono", monospace';
      ctx.fillStyle = theme.muted;
      ctx.fillText(fitText(ctx, `${cardNode.sublabel} · ${categoryLabel(m.category)}`, boxW - 22), bx + 12, by + 27);

      ctx.font = '11px Inter, system-ui, sans-serif';
      ctx.fillStyle = theme.text2;
      ctx.fillText(fitText(ctx, cardNode.snippet || 'No details.', boxW - 22), bx + 12, by + 44);
    }

    // Bottom-right controls hint
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.fillStyle = theme.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Drag to pan · Scroll to zoom · Double-click reset', width - 12, height - 10);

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
        if (edges.length > 0 && Math.random() < 0.35) {
          p.edgeIdx = Math.floor(Math.random() * edges.length);
          const e = edges[p.edgeIdx];
          p.color = e.color;
          p.size = e.kind === 'core' ? 2.8 : 2.1;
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
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const hitR = n.r + 7 / cam.scale;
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
        selectedId = null;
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
    cam.x = p.x - width / 2 - before.x * cam.scale;
    cam.y = p.y - height / 2 - before.y * cam.scale;
    if (!rafId) draw();
  }, { passive: false });

  canvas.addEventListener('dblclick', () => {
    cam = { x: 0, y: 0, scale: 1 };
    focusedClusterKey = null;
    selectedId = null;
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
      groupBy = ['project', 'category', 'agent'].includes(mode) ? mode : 'project';
      focusedClusterKey = null;
      computeLayout();
      if (active) draw();
    },
    redraw() {
      if (active) draw();
    },
  };
}

// Interactive Force-Directed Knowledge Graph Map for T3 Shared Second Brain
// Zero dependencies, HiDPI Canvas, CSP-safe ES Module

const CATEGORY_COLORS = {
  decisions: '#818cf8',
  codebase_understanding: '#34d399',
  agent_discoveries: '#38bdf8',
  projects: '#c084fc',
  research: '#2dd4bf',
  lessons_learned: '#fbbf24',
  execution_summaries: '#fb923c',
  tasks: '#60a5fa',
  user_preferences: '#f472b6',
  important_conversations: '#a78bfa',
  global: '#a1a1aa',
};

const SOURCE_COLORS = {
  codex: '#10a37f',
  claude: '#d97757',
  agy: '#4285f4',
  gemini: '#1a73e8',
  opencode: '#16a34a',
  clixad: '#a855f7',
  t3: '#6366f1',
  user: '#0ea5e9',
};

function colorForCategory(cat) {
  return CATEGORY_COLORS[cat] || '#a1a1aa';
}

function sourceKey(mem) {
  const raw = String(mem.source_id || mem.source_type || 'user').toLowerCase();
  if (raw.startsWith('codex')) return 'codex';
  if (raw.startsWith('claude')) return 'claude';
  if (raw.startsWith('agy')) return 'agy';
  if (raw === 't3' || raw === 'orchestrator' || raw === 'system') return 't3';
  return 'user';
}

function sourceLabel(key) {
  return { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity', t3: 'CEO T3', user: 'User' }[key] || key;
}

function shortLabel(str, max = 26) {
  const s = String(str || '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function createBrainGraph({ canvas, onSelectMemory, onStats }) {
  const ctx = canvas.getContext('2d');
  let nodes = [];
  let edges = [];
  let width = 600;
  let height = 460;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  // Camera transform
  let camX = 0;
  let camY = 0;
  let scale = 1;

  // Interaction state
  let hoveredNode = null;
  let selectedNodeId = null;
  let draggingNode = null;
  let panning = false;
  let dragStart = { x: 0, y: 0 };
  let camStart = { x: 0, y: 0 };
  let showAgents = true;
  let showTagLinks = true;
  let lastMemories = [];
  let rafId = null;
  let alpha = 1;
  let active = false;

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
    draw();
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - width / 2 - camX) / scale,
      y: (sy - height / 2 - camY) / scale,
    };
  }

  function buildGraph(memories) {
    lastMemories = Array.isArray(memories) ? memories : [];
    const prevPos = new Map(nodes.map(n => [n.id, { x: n.x, y: n.y }]));
    const nextNodes = [];
    const nextEdges = [];
    const edgeSet = new Set();

    const addEdge = (a, b, kind, label = '') => {
      if (a === b) return;
      const key = a < b ? `${a}|${b}|${kind}` : `${b}|${a}|${kind}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      nextEdges.push({ source: a, target: b, kind, label });
    };

    // 1. Memory nodes
    const count = lastMemories.length;
    const radiusInit = Math.max(85, Math.min(200, count * 14));
    lastMemories.forEach((m, i) => {
      const angle = (i / Math.max(1, count)) * Math.PI * 2;
      const prev = prevPos.get(m.id);
      nextNodes.push({
        id: m.id,
        kind: 'memory',
        label: shortLabel(m.title, 28),
        fullTitle: m.title,
        category: m.category || 'global',
        color: colorForCategory(m.category),
        memory: m,
        r: 9 + Math.min(5, Math.round((m.confidence ?? 0.8) * 3)),
        x: prev ? prev.x : Math.cos(angle) * radiusInit + (Math.random() - 0.5) * 20,
        y: prev ? prev.y : Math.sin(angle) * radiusInit + (Math.random() - 0.5) * 20,
        vx: 0,
        vy: 0,
        degree: 0,
      });
    });

    // 2. Agent/Source hub nodes
    if (showAgents && count > 0) {
      const usedSources = new Set(lastMemories.map(sourceKey));
      const srcList = [...usedSources];
      srcList.forEach((sk, i) => {
        const id = `source:${sk}`;
        const angle = (i / Math.max(1, srcList.length)) * Math.PI * 2 - Math.PI / 2;
        const prev = prevPos.get(id);
        nextNodes.push({
          id,
          kind: 'agent',
          label: sourceLabel(sk),
          fullTitle: `Contributor: ${sourceLabel(sk)}`,
          category: 'contributor',
          color: SOURCE_COLORS[sk] || '#818cf8',
          r: 15,
          x: prev ? prev.x : Math.cos(angle) * 65,
          y: prev ? prev.y : Math.sin(angle) * 65,
          vx: 0,
          vy: 0,
          degree: 0,
        });
      });

      for (const m of lastMemories) {
        addEdge(`source:${sourceKey(m)}`, m.id, 'source', 'contributed');
      }
    }

    // 3. Connect memories sharing tags, project, or category
    if (showTagLinks && count > 1) {
      const tagMap = new Map();
      const projMap = new Map();
      const catMap = new Map();

      for (const m of lastMemories) {
        for (const t of (m.tags || [])) {
          const k = String(t).trim().toLowerCase();
          if (!k) continue;
          if (!tagMap.has(k)) tagMap.set(k, []);
          tagMap.get(k).push(m.id);
        }
        if (m.project) {
          const p = String(m.project).trim().toLowerCase();
          if (!projMap.has(p)) projMap.set(p, []);
          projMap.get(p).push(m.id);
        }
        const c = m.category || 'global';
        if (!catMap.has(c)) catMap.set(c, []);
        catMap.get(c).push(m.id);
      }

      for (const [tag, ids] of tagMap.entries()) {
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < Math.min(ids.length, i + 4); j++) {
            addEdge(ids[i], ids[j], 'tag', `#${tag}`);
          }
        }
      }
      for (const [proj, ids] of projMap.entries()) {
        for (let i = 0; i < ids.length - 1; i++) {
          addEdge(ids[i], ids[i + 1], 'project', proj);
        }
      }
      // Gentle chain within same category if memory has no tag/project links yet
      for (const [cat, ids] of catMap.entries()) {
        if (ids.length < 2) continue;
        for (let i = 0; i < ids.length - 1; i++) {
          addEdge(ids[i], ids[i + 1], 'category', cat);
        }
      }
    }

    // Resolve edge references & node degrees
    const byId = new Map(nextNodes.map(n => [n.id, n]));
    edges = nextEdges
      .map(e => ({ ...e, a: byId.get(e.source), b: byId.get(e.target) }))
      .filter(e => e.a && e.b);

    for (const e of edges) {
      e.a.degree++;
      e.b.degree++;
    }
    for (const n of nextNodes) {
      if (n.kind === 'memory') {
        n.r = Math.min(15, 8 + Math.sqrt(n.degree) * 2.1);
      }
    }

    nodes = nextNodes;
    alpha = 1;
    onStats?.({
      memories: lastMemories.length,
      nodes: nodes.length,
      links: edges.length,
    });
    startLoop();
  }

  function stepPhysics() {
    if (alpha < 0.008 && !draggingNode) return false;
    const repulsion = 2100;
    const damping = 0.84;
    const centerPull = 0.012;

    // Pairwise repulsion
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist2 = dx * dx + dy * dy;
        if (dist2 < 1) { dx = (Math.random() - 0.5) * 2; dy = (Math.random() - 0.5) * 2; dist2 = 4; }
        const dist = Math.sqrt(dist2);
        const force = (repulsion * alpha) / (dist2 + 80);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (a !== draggingNode) { a.vx -= fx; a.vy -= fy; }
        if (b !== draggingNode) { b.vx += fx; b.vy += fy; }
      }
    }

    // Spring attraction along edges
    for (const e of edges) {
      const a = e.a;
      const b = e.b;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const ideal = e.kind === 'source' ? 115 : (e.kind === 'tag' ? 95 : 135);
      const strength = e.kind === 'tag' ? 0.032 : (e.kind === 'source' ? 0.022 : 0.01);
      const diff = (dist - ideal) * strength * alpha;
      const fx = (dx / dist) * diff;
      const fy = (dy / dist) * diff;
      if (a !== draggingNode) { a.vx += fx; a.vy += fy; }
      if (b !== draggingNode) { b.vx -= fx; b.vy -= fy; }
    }

    // Gravity toward center + integrate
    for (const n of nodes) {
      if (n === draggingNode) { n.vx = 0; n.vy = 0; continue; }
      n.vx -= n.x * centerPull * alpha;
      n.vy -= n.y * centerPull * alpha;
      n.vx *= damping;
      n.vy *= damping;
      n.x += Math.max(-18, Math.min(18, n.vx));
      n.y += Math.max(-18, Math.min(18, n.vy));
    }

    alpha *= draggingNode ? 0.99 : 0.975;
    return true;
  }

  function neighborSet(nodeId) {
    const set = new Set([nodeId]);
    for (const e of edges) {
      if (e.a.id === nodeId) set.add(e.b.id);
      if (e.b.id === nodeId) set.add(e.a.id);
    }
    return set;
  }

  function draw() {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // Subtle dot grid background
    const gridGap = 28 * scale;
    if (gridGap >= 14) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
      const ox = ((width / 2 + camX) % gridGap + gridGap) % gridGap;
      const oy = ((height / 2 + camY) % gridGap + gridGap) % gridGap;
      for (let x = ox; x < width; x += gridGap) {
        for (let y = oy; y < height; y += gridGap) {
          ctx.fillRect(x, y, 1.2, 1.2);
        }
      }
    }

    if (!nodes.length) {
      ctx.fillStyle = '#71717a';
      ctx.font = '13px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No memories to map yet. Add a memory or run an agent mission.', width / 2, height / 2);
      ctx.restore();
      return;
    }

    ctx.translate(width / 2 + camX, height / 2 + camY);
    ctx.scale(scale, scale);

    const focusId = hoveredNode?.id || selectedNodeId;
    const connected = focusId ? neighborSet(focusId) : null;

    // Draw edges
    for (const e of edges) {
      const isHot = focusId && (e.a.id === focusId || e.b.id === focusId);
      const dimmed = focusId && !isHot;
      ctx.beginPath();
      ctx.moveTo(e.a.x, e.a.y);
      ctx.lineTo(e.b.x, e.b.y);
      if (isHot) {
        ctx.strokeStyle = e.kind === 'tag' ? 'rgba(52, 211, 153, 0.65)' : 'rgba(129, 140, 248, 0.65)';
        ctx.lineWidth = 1.6 / scale;
      } else if (dimmed) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
        ctx.lineWidth = 1 / scale;
      } else {
        ctx.strokeStyle = e.kind === 'tag' ? 'rgba(52, 211, 153, 0.2)' : (e.kind === 'source' ? 'rgba(129, 140, 248, 0.2)' : 'rgba(255, 255, 255, 0.08)');
        ctx.lineWidth = 1 / scale;
      }
      ctx.stroke();

      // Edge label on hover
      if (isHot && e.label && scale >= 0.75) {
        const mx = (e.a.x + e.b.x) / 2;
        const my = (e.a.y + e.b.y) / 2;
        ctx.font = `${Math.max(9, 10 / scale)}px "JetBrains Mono", monospace`;
        ctx.fillStyle = 'rgba(212, 212, 216, 0.85)';
        ctx.textAlign = 'center';
        ctx.fillText(e.label, mx, my - 3 / scale);
      }
    }

    // Draw nodes
    for (const n of nodes) {
      const isFocus = n.id === focusId;
      const isRelated = !connected || connected.has(n.id);
      const opacity = isRelated ? 1 : 0.18;

      ctx.save();
      ctx.globalAlpha = opacity;

      // Subtle glow on hovered/selected or agent hubs
      if (isFocus || n.kind === 'agent') {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + (isFocus ? 6 : 4), 0, Math.PI * 2);
        ctx.fillStyle = n.color + (isFocus ? '33' : '1f');
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = n.kind === 'agent' ? '#18181b' : n.color;
      ctx.fill();
      ctx.lineWidth = (isFocus ? 2.4 : 1.5) / scale;
      ctx.strokeStyle = n.kind === 'agent' ? n.color : (isFocus ? '#fafafa' : 'rgba(9, 9, 11, 0.85)');
      ctx.stroke();

      // Inner initials for agent hub nodes
      if (n.kind === 'agent') {
        ctx.fillStyle = n.color;
        ctx.font = `700 ${Math.max(9, 10 / scale)}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(n.label.slice(0, 2).toUpperCase(), n.x, n.y + 0.5);
      }

      // Node label
      if (isFocus || n.kind === 'agent' || scale >= 0.72) {
        ctx.font = `${n.kind === 'agent' || isFocus ? '600 ' : ''}${Math.max(10, 11 / scale)}px Inter, system-ui, sans-serif`;
        ctx.fillStyle = isFocus ? '#fafafa' : (n.kind === 'agent' ? '#e4e4e7' : '#a1a1aa');
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(n.label, n.x, n.y + n.r + 5 / scale);
      }

      ctx.restore();
    }

    ctx.restore();
  }

  function tick() {
    if (!active) { rafId = null; return; }
    const moved = stepPhysics();
    draw();
    if (moved || draggingNode || panning) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
    }
  }

  function startLoop() {
    if (!active) return;
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  function hitTest(sx, sy) {
    const { x, y } = screenToWorld(sx, sy);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const dx = x - n.x;
      const dy = y - n.y;
      const pad = 5 / scale;
      if (dx * dx + dy * dy <= (n.r + pad) * (n.r + pad)) return n;
    }
    return null;
  }

  function getPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  canvas.addEventListener('pointerdown', (e) => {
    const p = getPos(e);
    const hit = hitTest(p.x, p.y);
    dragStart = p;
    if (hit) {
      draggingNode = hit;
      alpha = Math.max(alpha, 0.35);
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
      startLoop();
    } else {
      panning = true;
      camStart = { x: camX, y: camY };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = getPos(e);
    if (draggingNode) {
      const w = screenToWorld(p.x, p.y);
      draggingNode.x = w.x;
      draggingNode.y = w.y;
      startLoop();
      return;
    }
    if (panning) {
      camX = camStart.x + (p.x - dragStart.x);
      camY = camStart.y + (p.y - dragStart.y);
      draw();
      return;
    }
    const hit = hitTest(p.x, p.y);
    if (hit !== hoveredNode) {
      hoveredNode = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      canvas.title = hit ? `${hit.fullTitle} (${hit.category})` : '';
      draw();
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    const p = getPos(e);
    const movedDist = Math.hypot(p.x - dragStart.x, p.y - dragStart.y);
    if (draggingNode) {
      const clicked = draggingNode;
      draggingNode = null;
      canvas.style.cursor = 'pointer';
      if (movedDist < 5) {
        selectedNodeId = clicked.id;
        if (clicked.kind === 'memory' && clicked.memory) {
          onSelectMemory?.(clicked.memory);
        }
        draw();
      }
    }
    if (panning) {
      panning = false;
      canvas.style.cursor = 'grab';
      if (movedDist < 4) {
        selectedNodeId = null;
        draw();
      }
    }
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    scale = Math.max(0.35, Math.min(2.6, scale * factor));
    draw();
  }, { passive: false });

  window.addEventListener('resize', () => { if (active) resize(); });

  return {
    setActive(isActive) {
      active = !!isActive;
      if (active) {
        resize();
        alpha = Math.max(alpha, 0.4);
        startLoop();
      }
    },
    setData(memories) {
      buildGraph(memories);
    },
    setOptions({ agents, tagLinks } = {}) {
      if (typeof agents === 'boolean') showAgents = agents;
      if (typeof tagLinks === 'boolean') showTagLinks = tagLinks;
      buildGraph(lastMemories);
    },
    zoomBy(factor) {
      scale = Math.max(0.35, Math.min(2.6, scale * factor));
      draw();
    },
    resetView() {
      camX = 0;
      camY = 0;
      scale = 1;
      selectedNodeId = null;
      alpha = 0.8;
      startLoop();
    },
  };
}

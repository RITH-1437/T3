// Clean Squarified Treemap for T3 Shared Second Brain
// Zero dependencies, theme-aware, HiDPI Canvas, CSP-safe ES Module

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
  t3: '#6366f1',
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

/**
 * Clean slice-and-dice / binary-partition treemap layout that keeps aspect ratios balanced.
 */
function layoutRects(items, rect) {
  const out = [];
  if (!items.length || rect.w <= 2 || rect.h <= 2) return out;

  const sorted = [...items].sort((a, b) => b.weight - a.weight);

  function split(list, x, y, w, h) {
    if (!list.length || w <= 1 || h <= 1) return;
    if (list.length === 1) {
      out.push({ ...list[0], x, y, w, h });
      return;
    }
    const total = list.reduce((s, it) => s + it.weight, 0) || 1;
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < list.length - 1; i++) {
      acc += list[i].weight;
      cut = i + 1;
      if (acc >= total * 0.5) break;
    }
    const left = list.slice(0, cut);
    const right = list.slice(cut);
    const leftWeight = left.reduce((s, it) => s + it.weight, 0);
    const ratio = leftWeight / total;

    if (w >= h) {
      const lw = w * ratio;
      split(left, x, y, lw, h);
      split(right, x + lw, y, w - lw, h);
    } else {
      const lh = h * ratio;
      split(left, x, y, w, lh);
      split(right, x, y + lh, w, h - lh);
    }
  }

  split(sorted, rect.x, rect.y, rect.w, rect.h);
  return out;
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

export function createBrainGraph({ canvas, onSelectMemory, onStats }) {
  const ctx = canvas.getContext('2d');
  let width = 640;
  let height = 460;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  let memories = [];
  let groupBy = 'category'; // 'category' | 'agent'
  let groupRects = [];
  let leafTiles = [];
  let hoveredTile = null;
  let selectedId = null;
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
    computeLayout();
    draw();
  }

  function computeLayout() {
    groupRects = [];
    leafTiles = [];
    if (!memories.length) {
      onStats?.({ nodes: 0, groups: 0 });
      return;
    }

    const groups = new Map();
    for (const m of memories) {
      const key = groupBy === 'agent' ? sourceKey(m) : (m.category || 'global');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }

    const groupItems = [...groups.entries()].map(([key, list]) => {
      const weight = list.reduce((s, m) => s + Math.max(1, Math.min(8, Math.ceil((m.content?.length || 60) / 140))), 0);
      const color = groupBy === 'agent'
        ? (SOURCE_COLORS[key] || '#71717a')
        : (CATEGORY_COLORS[key] || '#71717a');
      const label = groupBy === 'agent' ? sourceLabel(key) : categoryLabel(key);
      return { key, label, color, list, weight };
    });

    const pad = 8;
    const outer = layoutRects(groupItems, { x: pad, y: pad, w: width - pad * 2, h: height - pad * 2 });
    const headerH = 24;
    const gap = 5;

    for (const g of outer) {
      const gx = g.x + gap / 2;
      const gy = g.y + gap / 2;
      const gw = Math.max(0, g.w - gap);
      const gh = Math.max(0, g.h - gap);
      groupRects.push({ ...g, x: gx, y: gy, w: gw, h: gh });

      const innerY = gy + headerH;
      const innerH = Math.max(0, gh - headerH - 4);
      const innerW = Math.max(0, gw - 8);
      if (innerW < 6 || innerH < 6) continue;

      const memItems = g.list.map(m => ({
        id: m.id,
        memory: m,
        groupColor: g.color,
        sourceColor: SOURCE_COLORS[sourceKey(m)] || '#71717a',
        sourceName: sourceLabel(sourceKey(m)),
        weight: Math.max(1, Math.min(8, Math.ceil((m.content?.length || 60) / 140))),
      }));

      const tiles = layoutRects(memItems, { x: gx + 4, y: innerY, w: innerW, h: innerH });
      for (const t of tiles) {
        leafTiles.push({
          ...t,
          x: t.x + 2,
          y: t.y + 2,
          w: Math.max(0, t.w - 4),
          h: Math.max(0, t.h - 4),
        });
      }
    }

    onStats?.({ nodes: memories.length, groups: groupRects.length });
  }

  function roundRect(x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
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

    // 1. Category / Agent group containers
    for (const g of groupRects) {
      if (g.w < 12 || g.h < 12) continue;
      roundRect(g.x, g.y, g.w, g.h, 8);
      ctx.fillStyle = theme.surface;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = theme.border;
      ctx.stroke();

      // Top accent strip in solid group color
      ctx.fillStyle = g.color;
      ctx.fillRect(g.x + 1, g.y + 1, Math.max(0, g.w - 2), 2.5);

      // Group header label
      if (g.w > 46) {
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.fillStyle = theme.muted;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const hdr = fitText(ctx, `${g.label.toUpperCase()} · ${g.list.length}`, g.w - 16);
        ctx.fillText(hdr, g.x + 8, g.y + 13);
      }
    }

    // 2. Individual memory tiles
    for (const t of leafTiles) {
      if (t.w < 4 || t.h < 4) continue;
      const isHover = hoveredTile?.id === t.id;
      const isSel = selectedId === t.id;

      roundRect(t.x, t.y, t.w, t.h, 6);
      ctx.fillStyle = isHover || isSel ? t.groupColor + '29' : theme.surface2;
      ctx.fill();
      ctx.lineWidth = isHover || isSel ? 1.5 : 1;
      ctx.strokeStyle = isHover || isSel ? t.groupColor : theme.border;
      ctx.stroke();

      // Left solid color bar
      if (t.h >= 14) {
        ctx.fillStyle = t.sourceColor;
        ctx.fillRect(t.x + 1, t.y + 4, 3, Math.max(4, t.h - 8));
      }

      // Title text inside tile
      if (t.w >= 44 && t.h >= 22) {
        ctx.font = '600 11px Inter, system-ui, sans-serif';
        ctx.fillStyle = theme.text;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const title = fitText(ctx, t.memory.title, t.w - 16);
        ctx.fillText(title, t.x + 10, t.y + 7);

        // Second line: contributor + first tag when tile is tall enough
        if (t.h >= 40 && t.w >= 72) {
          ctx.font = '10px "JetBrains Mono", monospace';
          ctx.fillStyle = theme.muted;
          const tag = (t.memory.tags || [])[0] ? ` · #${t.memory.tags[0]}` : '';
          const sub = fitText(ctx, `${t.sourceName}${tag}`, t.w - 16);
          ctx.fillText(sub, t.x + 10, t.y + 23);
        }

        // Preview snippet for larger tiles
        if (t.h >= 66 && t.w >= 120) {
          ctx.font = '11px Inter, system-ui, sans-serif';
          ctx.fillStyle = theme.text2;
          const preview = fitText(ctx, String(t.memory.content || '').replace(/\s+/g, ' '), t.w - 16);
          ctx.fillText(preview, t.x + 10, t.y + 42);
        }
      }
    }

    ctx.restore();
  }

  function hitTest(sx, sy) {
    for (let i = leafTiles.length - 1; i >= 0; i--) {
      const t = leafTiles[i];
      if (sx >= t.x && sx <= t.x + t.w && sy >= t.y && sy <= t.y + t.h) return t;
    }
    return null;
  }

  function getPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  canvas.addEventListener('pointermove', (e) => {
    const p = getPos(e);
    const hit = hitTest(p.x, p.y);
    if (hit !== hoveredTile) {
      hoveredTile = hit;
      canvas.style.cursor = hit ? 'pointer' : 'default';
      canvas.title = hit
        ? `${hit.memory.title}\n[${hit.memory.category}] by ${hit.sourceName}\n${String(hit.memory.content || '').slice(0, 160)}`
        : '';
      draw();
    }
  });

  canvas.addEventListener('pointerleave', () => {
    if (hoveredTile) {
      hoveredTile = null;
      canvas.style.cursor = 'default';
      draw();
    }
  });

  canvas.addEventListener('click', (e) => {
    const p = getPos(e);
    const hit = hitTest(p.x, p.y);
    if (hit) {
      selectedId = hit.id;
      onSelectMemory?.(hit.memory);
      draw();
    }
  });

  window.addEventListener('resize', () => { if (active) resize(); });

  return {
    setActive(isActive) {
      active = !!isActive;
      if (active) resize();
    },
    setData(list) {
      memories = Array.isArray(list) ? list : [];
      computeLayout();
      if (active) draw();
    },
    setGroupBy(mode) {
      groupBy = mode === 'agent' ? 'agent' : 'category';
      computeLayout();
      if (active) draw();
    },
    redraw() {
      if (active) draw();
    },
  };
}

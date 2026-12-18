import path from 'node:path';
import { uid, now } from '../db/db.js';
import { emit } from './events.js';
import { sanitizeForMemory, shouldRequireApproval, evaluateObjectiveSafety } from './policy.js';
import { short, oneLine } from './utils.js';
import { WorkspaceGuard, snapshotDirectory } from './workspace_guard.js';
import { parseAgentDirectives, stripDirectiveLines, buildCollaborationPrompt, resolveTargetMention, cleanAgentReply, CONCISE_REPLY_RULE } from './agent_communicator.js';
import { CONTROL_COMMANDS, parseControlCommand, executeControlCommand } from './commands.js';
import { MCPManager } from './mcp.js';
import {
  DEFAULT_CONTEXT_TOKEN_LIMIT,
  estimateMessagesTokens,
  buildContinuitySummary,
  importToArchivePort,
  fetchArchivedContinuity,
} from './context_manager.js';

const MAX_FOLLOWUPS_PER_SESSION = 6;
const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const FAILED_STEP_STATUSES = new Set(['failed', 'cancelled', 'skipped']);

const CASUAL_GREETING_RE = /^(hi|hello|hey|yo|sup|hola|howdy|good\s+(morning|afternoon|evening)|how\s+are\s+you|what'?s\s+up|thanks|thank\s+you|thx|ok|okay|cool|nice)(\s+(all|team|everyone|there|t3|ceo|agents|guys))?[!.,?]*$/i;
const BUILD_ACTION_RE = /\b(build|implement|create|fix|refactor|update|add|remove|delete|edit|write|migrate|audit|review|test|deploy|install|upgrade|optimize|debug|patch|change|modify|design|generate)\b/i;
const SIMPLE_QUESTION_RE = /^((what|why|where|who|when|how|which|can|could|do|does|is|are|explain|summarize|tell\s+me|show\s+me|list|remember)\b|.*\?$)/i;

function isCasualGreeting(text) {
  return CASUAL_GREETING_RE.test(String(text || '').trim());
}

function isSimpleQuestion(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 180) return false;
  if (BUILD_ACTION_RE.test(s)) return false;
  return SIMPLE_QUESTION_RE.test(s);
}

export class Orchestrator {
  constructor({ store, registry, settings, workspaceGuard, archiveStore = null, archiveBaseUrl = null, mcpManager = null }) {
    this.store = store;
    this.registry = registry;
    this.settings = settings;
    this.workspaceGuard = workspaceGuard || new WorkspaceGuard();
    this.archiveStore = archiveStore;
    this.archiveBaseUrl = archiveBaseUrl;
    this.mcpManager = mcpManager || new MCPManager(store);

    this.activeRuns = new Map(); // runId -> { controller, agentId, taskId, sessionId, child }
    this.sessionControllers = new Map(); // sessionId -> { controller, paused, pauseWaiters: [], redirects: [], followUpCount: 0, runningPromise }
    this._activeSlots = 0;
    this._slotQueue = [];
    this._agentRunCounts = new Map(); // agentId -> concurrent runs (an agent can answer a question while working)
    this._sessionAgentLeases = new Map(); // agentId -> sessionId currently owning this agent
    this._compactingSessions = new Set();
  }

  /** Stop every in-flight run and session (server shutdown). */
  shutdown(reason = 'Server shutting down') {
    for (const ctrl of this.sessionControllers.values()) {
      try { ctrl.controller.abort(new Error(reason)); } catch {}
      for (const w of ctrl.pauseWaiters.splice(0)) { w.cleanup?.(); w.reject(new Error(reason)); }
    }
    for (const meta of this.activeRuns.values()) {
      try { meta.controller.abort(new Error(reason)); } catch {}
    }
    for (const sessionId of this.sessionControllers.keys()) this.workspaceGuard.cleanupSession(sessionId);
  }

  _agentRunStarted(agentId, currentTask) {
    this._agentRunCounts.set(agentId, (this._agentRunCounts.get(agentId) || 0) + 1);
    this.store.updateAgentStatus(agentId, 'busy', { current_task: currentTask, progress: 15 });
    emit('agent:update', this.store.getAgent(agentId));
  }

  _agentRunFinished(agentId, { offline = false, authStatus = undefined } = {}) {
    const left = Math.max(0, (this._agentRunCounts.get(agentId) || 1) - 1);
    if (left) this._agentRunCounts.set(agentId, left); else this._agentRunCounts.delete(agentId);
    if (!this.store.getAgent(agentId)) return; // clone removed meanwhile
    const patch = { last_seen_at: now(), current_task: null, progress: 0 };
    if (authStatus) patch.auth_status = authStatus;
    if (offline) this.store.updateAgentStatus(agentId, 'offline', patch);
    else if (!left) this.store.updateAgentStatus(agentId, 'idle', patch);
    else if (authStatus) this.store.updateAgentStatus(agentId, 'busy', { auth_status: authStatus, last_seen_at: now() });
    emit('agent:update', this.store.getAgent(agentId));
  }

  /** Remove shadow clones T3 spawned automatically for a session, once they are idle. */
  _cleanupSessionClones(sessionId, cloneIds = []) {
    const ctrl = this.sessionControllers.get(sessionId);
    const ids = new Set([...(cloneIds || []), ...(ctrl?.spawnedClones || [])]);
    for (const id of ids) {
      const agent = this.store.getAgent(id);
      if (!agent || agent.type !== 'clone' || this._agentRunCounts.get(id)) continue;
      try {
        if (agent.status === 'busy') this.store.updateAgentStatus(id, 'idle', { current_task: null, progress: 0 });
        this.registry.removeClone(id);
        this.audit('t3', 'clone.removed', 'agent', id, { sessionId, reason: 'session finished' });
        emit('agent:update', { id, removed: true });
      } catch {}
    }
    if (ctrl) ctrl.spawnedClones = [];
  }

  /** Returns another sessionId currently running or leasing `agentId`, or null if free for `sessionId`. */
  _getOtherSessionUsingAgent(agentId, sessionId = null) {
    if (!agentId) return null;
    for (const meta of this.activeRuns.values()) {
      if (meta.agentId === agentId && meta.sessionId && meta.sessionId !== sessionId) {
        return meta.sessionId;
      }
    }
    const leasedBy = this._sessionAgentLeases.get(agentId);
    if (leasedBy && leasedBy !== sessionId) return leasedBy;
    return null;
  }

  _reserveSessionAgent(agentId, sessionId) {
    if (!agentId || !sessionId || agentId === 't3') return false;
    const other = this._getOtherSessionUsingAgent(agentId, sessionId);
    if (other) return false;
    this._sessionAgentLeases.set(agentId, sessionId);
    return true;
  }

  _releaseSessionLeases(sessionId, onlyAgentId = null) {
    if (!sessionId) return;
    for (const [aid, owner] of [...this._sessionAgentLeases.entries()]) {
      if (owner !== sessionId) continue;
      if (onlyAgentId && aid !== onlyAgentId) continue;
      // Keep lease if this session still has an active run on this agent
      let stillActive = false;
      for (const meta of this.activeRuns.values()) {
        if (meta.agentId === aid && meta.sessionId === sessionId) { stillActive = true; break; }
      }
      if (!stillActive) this._sessionAgentLeases.delete(aid);
    }
  }

  /**
   * Guarantee that two different sessions never work on the same agent instance simultaneously.
   * If `requestedAgentId` is currently working in another session, assigns an isolated shadow clone
   * (auto-cleaned when the session ends) or another free agent not used by any other session.
   */
  _resolveSessionIsolatedAgent(requestedAgentId, sessionId, { allowClone = true } = {}) {
    const requested = this.store.getAgent(requestedAgentId);
    if (!requested) return { ok: false, reason: 'missing_agent', error: `Agent not found: ${requestedAgentId}` };
    if (!sessionId) return { ok: true, agent: requested, isolated: false };

    const otherSessionId = this._getOtherSessionUsingAgent(requested.id, sessionId);
    if (!otherSessionId) {
      this._reserveSessionAgent(requested.id, sessionId);
      return { ok: true, agent: requested, isolated: false };
    }

    const baseId = this.registry.baseAgentId(requested.id);
    const allAgents = this.registry.list();

    // 1. Reuse an existing clone of the same base agent already owned by this session or free
    const reusableClone = allAgents.find(a =>
      a.type === 'clone' &&
      a.parent_id === baseId &&
      this.registry.canAcceptWork(a) &&
      !this._getOtherSessionUsingAgent(a.id, sessionId)
    );
    if (reusableClone) {
      this._reserveSessionAgent(reusableClone.id, sessionId);
      return { ok: true, agent: reusableClone, isolated: true, reason: 'reused_clone', originalId: requested.id, otherSessionId };
    }

    // 2. Spawn a dedicated shadow clone for this session (auto-cleaned when session ends)
    if (allowClone) {
      try {
        const clone = this.registry.createClone(baseId, { maxClonesPerAgent: this.getSettings().maxClonesPerAgent });
        const ctrl = this._getSessionCtrl(sessionId);
        ctrl.spawnedClones = ctrl.spawnedClones || [];
        ctrl.spawnedClones.push(clone.id);
        this.audit('t3', 'clone.created', 'agent', clone.id, { parentId: baseId, sessionId, reason: 'session_isolation', busyInSession: otherSessionId });
        emit('agent:update', clone);
        this._reserveSessionAgent(clone.id, sessionId);
        return { ok: true, agent: clone, isolated: true, reason: 'spawned_clone', originalId: requested.id, otherSessionId };
      } catch {
        // Max clones reached — fall through to another free agent
      }
    }

    // 3. Fallback: pick another available agent not currently working in any other session
    const freeAlt = allAgents.find(a =>
      a.id !== requested.id &&
      this.registry.canAcceptWork(a) &&
      !this._getOtherSessionUsingAgent(a.id, sessionId)
    );
    if (freeAlt) {
      this._reserveSessionAgent(freeAlt.id, sessionId);
      return { ok: true, agent: freeAlt, isolated: true, reason: 'alternate_agent', originalId: requested.id, otherSessionId };
    }

    return {
      ok: false,
      reason: 'agent_busy_other_session',
      otherSessionId,
      error: `Agent @${requested.id} is currently working in another session (${otherSessionId}) and no isolated clone or free agent is available.`,
    };
  }

  getSettings() {
    const db = this.store.allSettings();
    return { ...this.settings, ...db };
  }

  listAgents() { return this.registry.list(); }

  postMessage(data) {
    const msg = this.store.createMessage(data);
    emit('message', msg);
    return msg;
  }

  getSessionContextUsage(sessionId) {
    const limit = Math.max(1000, Number(this.getSettings().contextTokenLimit || DEFAULT_CONTEXT_TOKEN_LIMIT));
    const msgs = sessionId ? this.store.listCollabMessages({ session_id: sessionId, limit: 5000 }) : [];
    const tokens = estimateMessagesTokens(msgs);
    return {
      sessionId,
      tokens,
      limit,
      percent: Math.min(100, Math.round((tokens / limit) * 100)),
      messageCount: msgs.length,
      needsCompaction: tokens >= limit,
      archiveBaseUrl: this.archiveBaseUrl || null,
    };
  }

  async listSessionArchives(sessionId) {
    return await fetchArchivedContinuity({
      archiveBaseUrl: this.archiveBaseUrl,
      authToken: this.settings?.authToken || '',
      archiveStore: this.archiveStore,
      sessionId,
      limit: 20,
    });
  }

  /**
   * When a session's context reaches `contextTokenLimit` (default 100k tokens) — or when forced —
   * export/import the full raw conversation to the dedicated Context Archive Port, persist a
   * distilled Continuity Brief into Shared Brain, clear the bloated live messages, and seed the
   * fresh live session with the Continuity Brief so agents remember everything previously requested.
   */
  async compactSessionContext(sessionId, { reason = 'token_limit_400k', force = false } = {}) {
    if (!sessionId || this._compactingSessions.has(sessionId)) {
      return { compacted: false, reason: 'busy_or_missing' };
    }
    const session = this.store.getSession(sessionId);
    if (!session) return { compacted: false, reason: 'session_not_found' };

    const limit = Math.max(1000, Number(this.getSettings().contextTokenLimit || DEFAULT_CONTEXT_TOKEN_LIMIT));
    const messages = this.store.listCollabMessages({ session_id: sessionId, limit: 5000 });
    const tokens = estimateMessagesTokens(messages);

    if (!force && tokens < limit) {
      return { compacted: false, tokens, limit };
    }
    if (!messages.length) {
      return { compacted: false, tokens: 0, limit, reason: 'empty' };
    }

    this._compactingSessions.add(sessionId);
    try {
      const prelimSummary = buildContinuitySummary({ session, messages });
      const imported = await importToArchivePort({
        archiveBaseUrl: this.archiveBaseUrl,
        authToken: this.settings?.authToken || '',
        archiveStore: this.archiveStore,
        payload: {
          session_id: sessionId,
          task_id: session.task_id ?? null,
          objective: session.objective,
          workspace: session.workspace,
          reason,
          token_count: tokens,
          message_count: messages.length,
          continuity_summary: prelimSummary,
          messages,
        },
      });

      const finalSummary = buildContinuitySummary({
        session,
        messages,
        archiveId: imported.id || null,
        archiveUrl: imported.archiveUrl || null,
      });

      // Persist at most 1 distilled Continuity Brief per session (skip casual greetings, upsert on repeat rollovers)
      let memoryId = null;
      if (!isCasualGreeting(session.objective)) {
        try {
          const projectName = this._projectNameFor(session.workspace);
          const existing = this.store.listMemories({ category: 'important_conversations', limit: 300 })
            .find(m => Array.isArray(m.tags) && m.tags.includes(sessionId) && m.tags.includes('context-rollover'));
          const title = `Session: ${short(session.objective, 72)}`;
          const mem = existing
            ? this.store.updateMemory(existing.id, {
                title,
                content: finalSummary,
                project: projectName,
                tags: ['context-rollover', 'session', sessionId, ...(projectName ? [projectName] : [])],
              })
            : this.store.createMemory({
                title,
                category: 'important_conversations',
                content: finalSummary,
                tags: ['context-rollover', 'session', sessionId, ...(projectName ? [projectName] : [])],
                project: projectName,
                source_type: 'system',
                source_id: 't3',
                confidence: 0.95,
              });
          memoryId = mem?.id || null;
          if (memoryId) emit('memory:created', { memory: mem });
        } catch {}
      }

      // Clear bloated messages from live session and insert a single clean 1-line rollover notice
      const clearedCount = this.store.clearCollabMessages(sessionId);
      const isAuto = !force;
      const noticeText = isAuto
        ? `Auto-cleared at ${tokens.toLocaleString()} / ${limit.toLocaleString()} tokens (${clearedCount} msg(s) archived${imported.id ? ` as ${imported.id}` : ''}). Agents still remember prior intent via Archive Port & Shared Brain.`
        : `Chat cleared (${clearedCount} msg(s), ${tokens.toLocaleString()} tok archived${imported.id ? ` as ${imported.id}` : ''}). Agents still remember prior intent via Archive Port & Shared Brain.`;
      const rolloverMsg = this.store.createCollabMessage({
        session_id: sessionId,
        task_id: session.task_id ?? null,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: null,
        kind: 'system',
        content: noticeText,
        metadata: {
          contextRollover: true,
          archiveId: imported.id || null,
          archiveUrl: imported.archiveUrl || null,
          clearedTokens: tokens,
          clearedMessages: clearedCount,
          memoryId,
          summary: finalSummary,
        },
      });

      const remaining = this.getSessionContextUsage(sessionId);
      this.audit('t3', 'context.compacted', 'session', sessionId, {
        clearedTokens: tokens,
        clearedMessages: clearedCount,
        remainingTokens: remaining.tokens,
        archiveId: imported.id || null,
        archiveUrl: imported.archiveUrl || null,
      });
      emit('context:compacted', {
        sessionId,
        archiveId: imported.id || null,
        archiveUrl: imported.archiveUrl || null,
        clearedTokens: tokens,
        clearedMessages: clearedCount,
        remainingTokens: remaining.tokens,
        limit,
        rolloverMessage: rolloverMsg,
      });
      return {
        compacted: true,
        archiveId: imported.id || null,
        archiveUrl: imported.archiveUrl || null,
        clearedTokens: tokens,
        clearedMessages: clearedCount,
        remainingTokens: remaining.tokens,
        limit,
        memoryId,
        summary: finalSummary,
      };
    } finally {
      this._compactingSessions.delete(sessionId);
    }
  }

  postCollabMessage(data) {
    const msg = this.store.createCollabMessage(data);
    emit('collab:message', msg);
    // Automatically archive & clear live context when a session reaches the 100k token limit
    if (data.session_id && !data.metadata?.contextRollover && !this._compactingSessions.has(data.session_id)) {
      const usage = this.getSessionContextUsage(data.session_id);
      if (usage.needsCompaction) {
        this.compactSessionContext(data.session_id, { reason: 'token_limit_auto' }).catch(() => {});
      }
    }
    // Also mirror key team messages into legacy messages bus for full backward compatibility
    if (data.mirrorToBus !== false) {
      try {
        const busMsg = this.store.createMessage({
          from_agent_id: data.from_agent_id ?? 't3',
          to_agent_id: data.to_agent_id ?? null,
          task_id: data.task_id ?? null,
          kind: this._mapCollabKindToBusKind(data.kind),
          content: data.content,
          metadata: { ...(data.metadata || {}), sessionId: data.session_id, channel: data.channel || 'team', collabKind: data.kind },
        });
        emit('message', busMsg);
      } catch {}
    }
    return msg;
  }

  _mapCollabKindToBusKind(kind) {
    if (['assignment', 'delegation'].includes(kind)) return 'handoff';
    if (['question'].includes(kind)) return 'request';
    if (['output', 'review', 'summary', 'finding', 'answer'].includes(kind)) return 'report';
    if (['plan', 'control', 'system', 'conflict', 'decision'].includes(kind)) return 'system';
    return 'message';
  }

  audit(actor, action, target_type, target_id, detail) {
    const id = this.store.audit(actor, action, target_type, target_id, detail);
    emit('audit', { id, actor, action, target_type, target_id, detail, created_at: now() });
    return id;
  }

  // Concurrency semaphore respecting maxParallelTasks
  async _acquireSlot(signal) {
    const max = Math.max(1, Number(this.getSettings().maxParallelTasks || 3));
    if (this._activeSlots < max) {
      this._activeSlots++;
      return;
    }
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const onAbort = () => {
        const idx = this._slotQueue.indexOf(entry);
        if (idx >= 0) this._slotQueue.splice(idx, 1);
        reject(new Error('Cancelled while waiting for execution slot'));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.onAbort = onAbort;
      entry.signal = signal;
      this._slotQueue.push(entry);
    });
    this._activeSlots++;
  }

  _releaseSlot() {
    this._activeSlots = Math.max(0, this._activeSlots - 1);
    const max = Math.max(1, Number(this.getSettings().maxParallelTasks || 3));
    while (this._activeSlots < max && this._slotQueue.length > 0) {
      const next = this._slotQueue.shift();
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
      next.resolve();
      break;
    }
  }

  _getSessionCtrl(sessionId) {
    let ctrl = this.sessionControllers.get(sessionId);
    if (!ctrl) {
      ctrl = {
        controller: new AbortController(),
        paused: false,
        pauseWaiters: [],
        redirects: [],
        followUpCount: 0,
        spawnedClones: [],
      };
      this.sessionControllers.set(sessionId, ctrl);
    }
    return ctrl;
  }

  async _waitIfPaused(sessionId, signal) {
    const ctrl = this.sessionControllers.get(sessionId);
    if (!ctrl || !ctrl.paused) return;
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      const onAbort = () => {
        const i = ctrl.pauseWaiters.indexOf(waiter);
        if (i >= 0) ctrl.pauseWaiters.splice(i, 1);
        reject(new Error('Cancelled while paused'));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiter.cleanup = () => signal?.removeEventListener('abort', onAbort);
      ctrl.pauseWaiters.push(waiter);
    });
  }

  planObjective(objective, options = {}) {
    const text = String(objective || '').trim();
    if (!text) throw new Error('Objective is required');
    const allAgents = this.registry.list();
    const originals = allAgents.filter(a => a.type === 'original');
    const available = originals.filter(a => this.registry.canAcceptWork(a));
    const requested = Array.isArray(options.agentIds) && options.agentIds.length
      ? options.agentIds
      : this._pickAgents(text, originals, options.mode);
    let mode = options.mode || (requested.length > 1 ? 'parallel' : 'single');
    // Don't run a heavy 9-step write pipeline for a simple read-only question
    const simpleQ = mode === 'collaborative' && isSimpleQuestion(text);
    if (simpleQ) mode = 'single';
    const cloneCount = Math.max(0, Math.min(Number(options.cloneCount || 0), this.getSettings().maxClonesPerAgent));

    // Include any pre-spawned clone IDs passed in options.cloneIds
    const cloneIds = Array.isArray(options.cloneIds) ? options.cloneIds : [];
    const activeRoster = [...new Set([...requested, ...cloneIds])];

    const steps = [];
    if (mode === 'collaborative') {
      const workers = activeRoster.length ? activeRoster : [available[0]?.id || originals[0]?.id || 'claude'];
      const auditSteps = [];
      const implSteps = [];
      const reviewSteps = [];

      // Phase 1: Parallel Audit & Discovery
      for (let i = 0; i < workers.length; i++) {
        const agentId = workers[i];
        const focus = this._auditFocusFor(agentId, i);
        const s = {
          id: uid('step'),
          kind: 'audit',
          phase: 'audit',
          role: focus.role,
          title: `${focus.title}`,
          agentId,
          writeCapable: false,
          prompt: `Audit the project for the objective: "${text}".\nFocus area: ${focus.detail}\nShare key discoveries with [FINDING] tags, flag risks, and propose concrete implementation steps.`,
          status: 'pending',
          progress: 0,
          dependsOn: [],
        };
        auditSteps.push(s);
        steps.push(s);
      }

      // Phase 2: Parallel Implementation (depends on Audit)
      const auditIds = auditSteps.map(s => s.id);
      const implWorkers = workers.slice(0, Math.max(1, Math.min(workers.length, Number(this.getSettings().maxParallelTasks || 3))));
      for (let i = 0; i < implWorkers.length; i++) {
        const agentId = implWorkers[i];
        const slice = implWorkers.length > 1
          ? `Slice ${i + 1}/${implWorkers.length} (${this._implRoleFor(agentId, i)})`
          : 'Primary implementation';
        const s = {
          id: uid('step'),
          kind: 'execute',
          phase: 'implement',
          role: slice,
          title: `Implement: ${slice}`,
          agentId,
          writeCapable: true,
          isolate: implWorkers.length > 1,
          prompt: `Based on the team's audit findings, implement your assigned scope (${slice}) for: "${text}".\nCoordinate via [FINDING], [QUESTION @agent], or [DECISION] if needed. Verify your changes before reporting back.`,
          status: 'pending',
          progress: 0,
          dependsOn: auditIds,
        };
        implSteps.push(s);
        steps.push(s);
      }

      // Phase 3: Cross-Review & Testing (depends on Implementation)
      const implIds = implSteps.map(s => s.id);
      if (workers.length > 1) {
        const reviewerA = workers[1];
        const reviewerB = workers[0];
        reviewSteps.push({
          id: uid('step'),
          kind: 'review',
          phase: 'review',
          role: 'Cross-Review & QA',
          title: 'Cross-review changes & verify quality',
          agentId: reviewerA,
          writeCapable: false,
          prompt: `Cross-review the implementation work produced for "${text}". Check correctness, edge cases, regressions, and alignment with the plan. Emit [TEST: PASS] or [TEST: FAIL] with evidence.`,
          status: 'pending',
          progress: 0,
          dependsOn: implIds,
        });
        reviewSteps.push({
          id: uid('step'),
          kind: 'test',
          phase: 'review',
          role: 'Test & Verification',
          title: 'Run tests & validate behavior',
          agentId: reviewerB,
          writeCapable: false,
          prompt: `Run project tests/checks and validate the implementation for "${text}". Report concrete results and emit [TEST: PASS] or [TEST: FAIL].`,
          status: 'pending',
          progress: 0,
          dependsOn: implIds,
        });
      } else {
        reviewSteps.push({
          id: uid('step'),
          kind: 'test',
          phase: 'review',
          role: 'Verify & Test',
          title: 'Review & run verification tests',
          agentId: workers[0],
          writeCapable: false,
          prompt: `Review your changes and run relevant tests/checks for "${text}". Emit [TEST: PASS] or [TEST: FAIL] with verification details.`,
          status: 'pending',
          progress: 0,
          dependsOn: implIds,
        });
      }
      steps.push(...reviewSteps);

      // Phase 4: CEO T3 Consolidation
      steps.push({
        id: uid('step'),
        kind: 'consolidate',
        phase: 'consolidate',
        role: 'CEO Synthesis',
        title: 'CEO T3 consolidates verified results',
        agentId: 't3',
        writeCapable: false,
        prompt: 'Consolidate all agent findings, diffs, cross-reviews, and test results into an executive final outcome.',
        status: 'pending',
        progress: 0,
        dependsOn: reviewSteps.map(s => s.id),
      });
    } else if (mode === 'parallel') {
      for (const agentId of activeRoster) {
        steps.push({
          id: uid('step'),
          kind: 'execute',
          phase: 'implement',
          role: 'parallel',
          title: `Parallel execution (${agentId})`,
          agentId,
          writeCapable: true,
          isolate: activeRoster.length > 1,
          prompt: this._promptFor(agentId, text, 'parallel'),
          status: 'pending',
          progress: 0,
          dependsOn: [],
        });
      }
      steps.push({
        id: uid('step'),
        kind: 'consolidate',
        phase: 'consolidate',
        role: 'CEO Synthesis',
        title: 'Consolidate parallel outputs',
        agentId: 't3',
        prompt: 'Consolidate agent outputs into a final answer.',
        status: 'pending',
        progress: 0,
        dependsOn: steps.map(s => s.id),
      });
    } else if (mode === 'review') {
      const primary = activeRoster[0] || available[0]?.id || 'claude';
      const reviewer = activeRoster[1] || available.find(a => a.id !== primary)?.id || 'claude';
      const s1 = {
        id: uid('step'),
        kind: 'execute',
        phase: 'implement',
        role: 'primary',
        title: `Primary execution (${primary})`,
        agentId: primary,
        writeCapable: true,
        prompt: this._promptFor(primary, text, 'primary'),
        status: 'pending',
        progress: 0,
        dependsOn: [],
      };
      const s2 = {
        id: uid('step'),
        kind: 'review',
        phase: 'review',
        role: 'reviewer',
        title: `Cross-review (${reviewer})`,
        agentId: reviewer,
        writeCapable: false,
        prompt: `Review and improve the following work for the objective: ${text}\n\nReturn corrected/improved result and emit [TEST: PASS] or [TEST: FAIL].`,
        status: 'pending',
        progress: 0,
        dependsOn: [s1.id],
      };
      const s3 = {
        id: uid('step'),
        kind: 'consolidate',
        phase: 'consolidate',
        role: 'CEO Synthesis',
        title: 'Consolidate final result',
        agentId: 't3',
        prompt: 'Consolidate into final answer.',
        status: 'pending',
        progress: 0,
        dependsOn: [s2.id],
      };
      steps.push(s1, s2, s3);
    } else {
      const agentId = activeRoster[0] || available[0]?.id || originals[0]?.id || 'claude';
      const s1 = {
        id: uid('step'),
        kind: simpleQ ? 'chat' : 'execute',
        phase: simpleQ ? 'chat' : 'implement',
        role: simpleQ ? 'Read-only Q&A' : 'single',
        title: simpleQ ? `Answer using Shared Brain (${agentId})` : `Execute (${agentId})`,
        agentId,
        writeCapable: !simpleQ,
        prompt: simpleQ ? text : this._promptFor(agentId, text, 'single'),
        status: 'pending',
        progress: 0,
        dependsOn: [],
      };
      const s2 = {
        id: uid('step'),
        kind: 'consolidate',
        phase: 'consolidate',
        role: 'CEO Synthesis',
        title: 'Consolidate final result',
        agentId: 't3',
        prompt: 'Consolidate into final answer.',
        status: 'pending',
        progress: 0,
        dependsOn: [s1.id],
      };
      steps.push(s1, s2);
    }

    const safety = evaluateObjectiveSafety(text);
    return {
      objective: text,
      mode,
      requestedAgents: requested,
      participants: activeRoster,
      cloneCount,
      steps,
      safety,
      requiresApproval: shouldRequireApproval(text, this.getSettings()) || !!options.requireApproval,
      notes: [
        'CEO T3 coordinates real local CLI agents (Claude Code, Antigravity, OpenCode) and shadow clones.',
        available.length ? `${available.length} original agent(s) currently available.` : 'No original agents currently available; tasks will fail until a CLI is installed/detected.',
      ],
    };
  }

  _auditFocusFor(agentId, index) {
    const base = this.registry.baseAgentId(agentId);
    if (base === 'claude') return { role: 'Architecture & Risk Audit', title: 'Audit architecture, design & risks', detail: 'System architecture, design patterns, data flow, edge cases, and security/safety risks.' };
    if (base === 'opencode') return { role: 'Code & Test Audit', title: 'Audit code quality & test coverage', detail: 'Source modules, API contracts, bugs, build/test scripts, and verification gaps.' };
    if (base === 'agy') return { role: 'UI & Runtime Audit', title: 'Audit UI, runtime & integrations', detail: 'Frontend UX, runtime processes, CLI integrations, and end-to-end user workflows.' };
    return { role: `Audit Worker ${index + 1}`, title: `Audit slice ${index + 1}`, detail: 'Inspect codebase structure, constraints, and requirements.' };
  }

  _implRoleFor(agentId, index) {
    const base = this.registry.baseAgentId(agentId);
    if (base === 'opencode') return 'Core logic & tests';
    if (base === 'claude') return 'Architecture, backend & documentation';
    if (base === 'agy') return 'UI, live experience & integration';
    return `Implementation track ${index + 1}`;
  }

  _pickAgents(text, agents, mode) {
    const available = agents.filter(a => this.registry.canAcceptWork(a));
    // Prefer agents that are NOT currently working in another session
    const freeAvailable = available.filter(a => !this._getOtherSessionUsingAgent(a.id, null));
    const pool = freeAvailable.length > 0 ? freeAvailable : available;
    if (mode === 'collaborative') {
      if (pool.length > 0) return pool.map(a => a.id);
      return agents.map(a => a.id).slice(0, 3);
    }
    const t = text.toLowerCase();
    const picks = [];
    const has = (id) => pool.some(a => a.id === id);
    if (/(review|audit|test|bug|fix|refactor|code)/.test(t) && has('opencode')) picks.push('opencode');
    if (/(analy|plan|design|doc|explain|architect|research)/.test(t) && has('claude')) picks.push('claude');
    if (/(research|build|app|ui|prototype|browser|terminal)/.test(t) && has('agy')) picks.push('agy');
    if (picks.length === 0) {
      const idle = pool[0] || agents.find(a => this.registry.canAcceptWork(a));
      picks.push(idle?.id || agents[0]?.id || 'claude');
    }
    return [...new Set(picks)].slice(0, 3);
  }

  _promptFor(agentId, objective, role) {
    const agent = this.store.getAgent(agentId);
    const name = agent?.name || agentId;
    return [
      `You are ${name} working under T3 (AI Command Center CEO).`,
      `Role: ${role}.`,
      `Objective: ${objective}`,
      '',
      'Instructions:',
      '- Be concrete and actionable.',
      '- If you make assumptions, state them.',
      '- If you cannot access something, say exactly what is missing.',
      '- Return your result clearly.',
    ].join('\n');
  }

  async submitObjective({ objective, mode, agentIds, cloneCount = 0, requireApproval = false, workspace, autoRun = true, createdBy = 'user' }) {
    const resolvedWorkspace = workspace || this.getSettings().workspaceRoot;
    const spawnedCloneIds = [];
    const originals = this.registry.list().filter(a => a.type === 'original');
    const requestedForClones = Array.isArray(agentIds) && agentIds.length ? agentIds : this._pickAgents(objective, originals, mode);

    // Pre-spawn requested shadow clones so they are directly scheduled into the execution plan!
    const clampedClones = Math.max(0, Math.min(Number(cloneCount || 0), this.getSettings().maxClonesPerAgent));
    if (clampedClones > 0) {
      for (const agentId of requestedForClones) {
        const baseId = this.registry.baseAgentId(agentId);
        for (let i = 0; i < clampedClones; i++) {
          try {
            const clone = this.registry.createClone(baseId, { maxClonesPerAgent: this.getSettings().maxClonesPerAgent });
            spawnedCloneIds.push(clone.id);
            this.audit('t3', 'clone.created', 'agent', clone.id, { parentId: baseId });
            emit('agent:update', clone);
          } catch {}
        }
      }
    }

    const plan = this.planObjective(objective, { mode, agentIds, cloneCount: clampedClones, cloneIds: spawnedCloneIds, requireApproval });
    plan.spawnedCloneIds = spawnedCloneIds;

    // Recall relevant knowledge from Shared Second Brain
    const relevantMemories = this.store.searchMemories(plan.objective, 6);
    const memoryIds = relevantMemories.map(m => m.id);

    const sessionId = uid('sess');
    const task = this.store.createTask({
      objective: plan.objective,
      status: plan.requiresApproval ? 'awaiting_approval' : 'planning',
      plan,
      created_by: createdBy,
      approved: !plan.requiresApproval,
      workspace: resolvedWorkspace,
      session_id: sessionId,
    });

    const session = this.store.createSession({
      id: sessionId,
      task_id: task.id,
      title: short(plan.objective, 88),
      objective: plan.objective,
      workspace: resolvedWorkspace,
      mode: plan.mode,
      status: plan.requiresApproval ? 'awaiting_approval' : 'planning',
      participants: plan.participants || plan.requestedAgents || [],
      plan,
      memory_ids: memoryIds,
    });

    this.audit('t3', 'task.created', 'task', task.id, { objective: plan.objective, mode: plan.mode, sessionId, requiresApproval: plan.requiresApproval });
    emit('session:update', session);
    emit('task:update', task);

    // Post user request & CEO T3 analysis into live team chat
    this.postCollabMessage({
      session_id: sessionId,
      task_id: task.id,
      channel: 'team',
      from_agent_id: createdBy || 'user',
      to_agent_id: 't3',
      kind: 'user',
      content: plan.objective,
      metadata: { mode: plan.mode, workspace: resolvedWorkspace },
    });

    if (spawnedCloneIds.length > 0) {
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: null,
        kind: 'system',
        content: `Spawned ${spawnedCloneIds.length} shadow clone(s) for parallel work: ${spawnedCloneIds.join(', ')}.`,
        metadata: { cloneIds: spawnedCloneIds },
      });
    }

    const planSummary = [
      `CEO T3 analyzed the objective and created a **${plan.mode}** execution plan with **${plan.steps.length} step(s)**.`,
      `Team: ${(plan.participants || []).map(id => `@${id}`).join(', ') || 'auto'}.`,
      relevantMemories.length ? `Recalled ${relevantMemories.length} relevant memory item(s) from Shared Second Brain.` : 'No prior matching memories found; new findings will be stored in Shared Second Brain.',
      ...plan.steps.map((s, idx) => `${idx + 1}. [${s.phase || s.kind}] ${s.title || s.kind} -> @${s.agentId}${s.dependsOn?.length ? ` (after ${s.dependsOn.length} dep)` : ''}`),
    ].join('\n');

    this.postCollabMessage({
      session_id: sessionId,
      task_id: task.id,
      channel: 'team',
      from_agent_id: 't3',
      to_agent_id: null,
      kind: 'plan',
      content: planSummary,
      metadata: { plan, memoryIds },
    });

    if (plan.requiresApproval) {
      const reasonText = plan.safety?.reasons?.length ? ` Reasons: ${plan.safety.reasons.join(' ')}` : '';
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: 'user',
        kind: 'control',
        content: `Execution paused awaiting human approval before running.${reasonText}`,
        metadata: { requiresApproval: true, reasons: plan.safety?.reasons || [] },
      });
      emit('approval:requested', { sessionId, taskId: task.id, reasons: plan.safety?.reasons || [] });
    }

    if (autoRun && !plan.requiresApproval) {
      this.runTask(task.id).catch(err => {
        this.store.updateTask(task.id, { status: 'failed', error_text: String(err.message || err), finished_at: now() });
        this.store.updateSession(sessionId, { status: 'failed', error_text: String(err.message || err), finished_at: now() });
        this.postCollabMessage({ session_id: sessionId, task_id: task.id, channel: 'team', from_agent_id: 't3', to_agent_id: null, kind: 'summary', content: `Task failed: ${err.message}` });
        emit('session:update', this.store.getSession(sessionId));
      });
    }

    return { ...this.store.getTask(task.id), session: this.store.getSession(sessionId) };
  }

  async startCollabSession(opts) {
    const rawText = String(opts?.objective || '').trim();
    // Instant zero-token CEO T3 greeting using Shared Second Brain — never launch a 9-step pipeline for "Hello"!
    if (isCasualGreeting(rawText)) {
      const resolvedWorkspace = opts.workspace || this.getSettings().workspaceRoot;
      const readyAgents = this.registry.list().filter(a => a.type === 'original' && a.status !== 'offline');
      const recentMems = this.store.listMemories({ limit: 8 });
      const uniqueTitles = [...new Set(recentMems.map(m => oneLine(m.title, 44)))].slice(0, 3);
      const totalMems = this.store.stats()?.memories || recentMems.length;
      const sessionId = uid('sess');
      const task = this.store.createTask({
        objective: rawText,
        status: 'completed',
        plan: { objective: rawText, mode: 'chat', steps: [], participants: readyAgents.map(a => a.id), requiresApproval: false },
        created_by: opts.createdBy || 'user',
        approved: true,
        workspace: resolvedWorkspace,
        session_id: sessionId,
      });
      const session = this.store.createSession({
        id: sessionId,
        task_id: task.id,
        title: short(rawText, 88),
        objective: rawText,
        workspace: resolvedWorkspace,
        mode: 'chat',
        status: 'completed',
        participants: readyAgents.map(a => a.id),
        plan: task.plan,
        memory_ids: recentMems.map(m => m.id),
      });
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: opts.createdBy || 'user',
        to_agent_id: 't3',
        kind: 'user',
        content: rawText,
      });
      const brainSummary = uniqueTitles.length
        ? `\nShared Brain (${totalMems} memories) — recent: ${uniqueTitles.map(t => `\`${t}\``).join(', ')}.`
        : `\nShared Brain ready (${totalMems} memories).`;
      const greetingReply = /^(thanks|thank\s+you|thx|ok|okay|cool|nice)/i.test(rawText)
        ? `Got it! Let me know what you'd like to do next.${brainSummary}`
        : `Hi! I'm CEO T3. Team ready: ${readyAgents.length ? readyAgents.map(a => a.name).join(', ') : 'no local CLIs detected'}.${brainSummary}\nTell me what to build, fix, or review — or type \`/help\` for control commands.`;
      this.store.updateTask(task.id, { status: 'completed', result_text: greetingReply, finished_at: now() });
      this.store.updateSession(sessionId, { status: 'completed', final_summary: greetingReply, finished_at: now() });
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: 'user',
        kind: 'system',
        content: greetingReply,
        metadata: { quickReply: true, memoryIds: recentMems.map(m => m.id) },
      });
      emit('session:update', this.store.getSession(sessionId));
      emit('task:update', this.store.getTask(task.id));
      return { session: this.store.getSession(sessionId), task: this.store.getTask(task.id) };
    }

    const taskWithSession = await this.submitObjective({
      ...opts,
      mode: opts.mode || 'collaborative',
    });
    return { session: taskWithSession.session, task: taskWithSession };
  }

  /**
   * Approve a gated task and start it. With { wait: false } (HTTP/WS) it returns immediately
   * and the run continues in the background; by default it resolves when the run finishes.
   */
  approveTask(taskId, { wait = true } = {}) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.status !== 'awaiting_approval') throw new Error(`Task is not awaiting approval (status: ${task.status})`);
    this.store.updateTask(taskId, { approved: true, status: 'planning' });
    if (task.session_id) {
      this.store.updateSession(task.session_id, { status: 'planning' });
      this.postCollabMessage({
        session_id: task.session_id,
        task_id: taskId,
        channel: 'team',
        from_agent_id: 'user',
        to_agent_id: 't3',
        kind: 'control',
        content: 'Plan approved by user. Resuming execution.',
      });
      emit('session:update', this.store.getSession(task.session_id));
    } else {
      this.postMessage({ from_agent_id: 'user', to_agent_id: 't3', task_id: taskId, kind: 'system', content: 'Task approved by user.' });
    }
    this.audit('user', 'task.approved', 'task', taskId, {});
    const running = this.runTask(taskId).catch(err => {
      console.error('[T3] run failed after approval:', err.message || err);
      return this.store.getTask(taskId);
    });
    if (!wait) return this.store.getTask(taskId);
    return running.then(() => this.store.getTask(taskId));
  }

  approveSession(sessionId, { wait = true } = {}) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    if (!session.task_id) throw new Error('Session has no linked task');
    const out = this.approveTask(session.task_id, { wait });
    if (!wait) return this.store.getSession(sessionId);
    return out.then(() => this.store.getSession(sessionId));
  }

  /** Re-run a finished task as a fresh session with the same objective, mode, agents and workspace. */
  async retryTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (!FINISHED_STATUSES.has(task.status)) throw new Error(`Only finished tasks can be retried (status: ${task.status})`);
    const plan = task.plan || {};
    const out = await this.submitObjective({
      objective: task.objective,
      mode: plan.mode,
      agentIds: (plan.requestedAgents || []).filter(id => this.store.getAgent(id)),
      cloneCount: plan.cloneCount || 0,
      workspace: task.workspace,
      autoRun: true,
      createdBy: 'user',
    });
    this.audit('user', 'task.retried', 'task', taskId, { newTaskId: out.id });
    return out;
  }

  pauseSession(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const ctrl = this._getSessionCtrl(sessionId);
    ctrl.paused = true;
    const nextStatus = ['running', 'planning'].includes(session.status) ? 'paused' : session.status;
    const updated = this.store.updateSession(sessionId, { paused: true, status: nextStatus });
    if (session.task_id) this.store.updateTask(session.task_id, { paused: true });
    this.audit('user', 'session.paused', 'session', sessionId, {});
    this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel: 'team',
      from_agent_id: 'user',
      to_agent_id: 't3',
      kind: 'control',
      content: 'Session paused by user. Queued and next-phase steps are held until resumed.',
    });
    emit('session:update', updated);
    emit('control:state', { sessionId, paused: true, status: updated.status });
    return updated;
  }

  resumeSession(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const ctrl = this._getSessionCtrl(sessionId);
    ctrl.paused = false;
    const waiters = ctrl.pauseWaiters.splice(0, ctrl.pauseWaiters.length);
    for (const w of waiters) {
      w.cleanup?.();
      w.resolve();
    }
    const nextStatus = session.status === 'paused' ? 'running' : session.status;
    const updated = this.store.updateSession(sessionId, { paused: false, status: nextStatus });
    if (session.task_id) this.store.updateTask(session.task_id, { paused: false });
    this.audit('user', 'session.resumed', 'session', sessionId, {});
    this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel: 'team',
      from_agent_id: 'user',
      to_agent_id: 't3',
      kind: 'control',
      content: 'Session resumed by user.',
    });
    emit('session:update', updated);
    emit('control:state', { sessionId, paused: false, status: updated.status });
    return updated;
  }

  /** Abort every live agent run that belongs to a session (or its task). Returns how many. */
  _abortSessionRuns(session, reason) {
    let stopped = 0;
    for (const [runId, meta] of [...this.activeRuns.entries()]) {
      if (meta.sessionId === session.id || (session.task_id && meta.taskId === session.task_id)) {
        try { meta.controller.abort(new Error(reason)); } catch {}
        this.activeRuns.delete(runId);
        stopped++;
      }
    }
    return stopped;
  }

  stopSession(sessionId, reason = 'Stopped by user') {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    if (FINISHED_STATUSES.has(session.status)) {
      // The plan is over, but follow-up/direct chat turns can still be running on it: stop those
      // and keep the session's real outcome.
      const stopped = this._abortSessionRuns(session, reason);
      if (stopped) {
        this.audit('user', 'session.runs_stopped', 'session', sessionId, { stopped, reason });
        emit('session:update', this.store.getSession(sessionId));
      }
      return this.store.getSession(sessionId);
    }
    const ctrl = this.sessionControllers.get(sessionId);
    if (ctrl) {
      ctrl.paused = false;
      ctrl.controller.abort(new Error(reason));
      const waiters = ctrl.pauseWaiters.splice(0, ctrl.pauseWaiters.length);
      for (const w of waiters) {
        w.cleanup?.();
        w.reject(new Error(reason));
      }
    }
    // Abort any individual active runs tied to this session
    this._abortSessionRuns(session, reason);
    this._releaseSessionLeases(sessionId);
    this.workspaceGuard.cleanupSession(sessionId);
    this._cleanupSessionClones(sessionId, session.plan?.spawnedCloneIds);
    const ts = now();
    const updated = this.store.updateSession(sessionId, { status: 'cancelled', paused: false, finished_at: ts, error_text: reason });
    if (session.task_id) {
      this.store.updateTask(session.task_id, { status: 'cancelled', paused: false, finished_at: ts, error_text: reason });
      emit('task:update', this.store.getTask(session.task_id));
    }
    this.audit('user', 'session.stopped', 'session', sessionId, { reason });
    this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel: 'team',
      from_agent_id: 'user',
      to_agent_id: 't3',
      kind: 'control',
      content: `Session stopped: ${reason}. All active agent processes terminated.`,
    });
    emit('session:update', updated);
    emit('control:state', { sessionId, paused: false, status: 'cancelled' });
    return updated;
  }

  cancelTask(taskId, reason = 'Task cancelled by user') {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (FINISHED_STATUSES.has(task.status)) return task;
    if (task.session_id) {
      this.stopSession(task.session_id, reason);
      return this.store.getTask(taskId);
    }
    for (const [runId, meta] of [...this.activeRuns.entries()]) {
      if (meta.taskId === taskId) {
        try { meta.controller.abort(new Error(reason)); } catch {}
        this.activeRuns.delete(runId);
      }
    }
    this.store.updateTask(taskId, { status: 'cancelled', finished_at: now(), error_text: reason });
    this.audit('user', 'task.cancelled', 'task', taskId, { reason });
    this.postMessage({ from_agent_id: 'user', to_agent_id: 't3', task_id: taskId, kind: 'system', content: reason });
    emit('task:update', this.store.getTask(taskId));
    return this.store.getTask(taskId);
  }

  stopAgentRun(agentId, reason = 'Agent stopped by user') {
    let stopped = 0;
    for (const [runId, meta] of [...this.activeRuns.entries()]) {
      if (meta.agentId === agentId) {
        try { meta.controller.abort(new Error(reason)); } catch {}
        this.activeRuns.delete(runId);
        stopped++;
        if (meta.sessionId) {
          this.postCollabMessage({
            session_id: meta.sessionId,
            task_id: meta.taskId,
            channel: `agent:${agentId}`,
            from_agent_id: 'user',
            to_agent_id: agentId,
            kind: 'control',
            content: `Stopped active run for ${agentId}: ${reason}`,
          });
        }
      }
    }
    // Aborted runs return the agent to idle as they finish (_agentRunFinished). If nothing is running
    // but the agent still shows busy (stale state), reset it here.
    const agent = this.store.getAgent(agentId);
    if (agent && agent.status === 'busy' && !this._agentRunCounts.get(agentId)) {
      this.store.updateAgentStatus(agentId, 'idle', { current_task: null, progress: 0 });
      emit('agent:update', this.store.getAgent(agentId));
    }
    this.audit('user', 'agent.stopped', 'agent', agentId, { stopped, reason });
    return { agentId, stopped };
  }

  async redirectSession(sessionId, instruction, targetAgentId = null) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const text = String(instruction || '').trim();
    if (!text) throw new Error('Redirect instruction is required');

    const ctrl = this._getSessionCtrl(sessionId);
    ctrl.redirects.push(text);

    this.audit('user', 'session.redirected', 'session', sessionId, { targetAgentId, instruction: short(text, 200) });
    this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel: targetAgentId ? `agent:${targetAgentId}` : 'team',
      from_agent_id: 'user',
      to_agent_id: targetAgentId || 't3',
      kind: 'control',
      content: `Redirect directive${targetAgentId ? ` for @${targetAgentId}` : ''}: ${text}`,
      metadata: { redirect: true, targetAgentId },
    });
    if (targetAgentId) {
      this.postCollabMessage({
        session_id: sessionId,
        task_id: session.task_id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: targetAgentId,
        kind: 'assignment',
        content: `CEO T3 redirecting @${targetAgentId}: ${text}`,
        metadata: { redirect: true },
      });
    }

    // If targeting a specific agent, execute a direct follow-up turn immediately (in background)
    if (targetAgentId && targetAgentId !== 't3' && targetAgentId !== 'team') {
      this._dispatchDirectTurn(session, targetAgentId, text, { channel: `agent:${targetAgentId}`, role: 'Redirected Task' }).catch(() => {});
    }

    return { ok: true, sessionId, targetAgentId, redirects: ctrl.redirects };
  }

  /** Statuses whose task may still be executing; these must be cancelled before deletion. */
  static ACTIVE_TASK_STATUSES = ['pending', 'planning', 'running'];

  _isTaskActive(task) {
    if (Orchestrator.ACTIVE_TASK_STATUSES.includes(task.status)) return true;
    for (const meta of this.activeRuns.values()) if (meta.taskId === task.id) return true;
    return false;
  }

  /** Delete a finished (or awaiting-approval) task. Throws with `status = 409` while it is active. */
  deleteTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) {
      const err = new Error('Task not found');
      err.status = 404;
      throw err;
    }
    if (this._isTaskActive(task)) {
      const err = new Error('Task is still active. Cancel it before deleting.');
      err.status = 409;
      throw err;
    }
    this.store.deleteTask(taskId);
    this.audit('user', 'task.deleted', 'task', taskId, { objective: short(task.objective, 120), status: task.status });
    emit('task:deleted', { id: taskId });
    return { deleted: true, id: taskId };
  }

  /** Delete every task that is no longer active. Returns the ids removed and how many were kept. */
  deleteFinishedTasks() {
    const tasks = this.store.listTasks(100000);
    const ids = [];
    let kept = 0;
    for (const task of tasks) {
      if (this._isTaskActive(task)) { kept++; continue; }
      this.store.deleteTask(task.id);
      ids.push(task.id);
    }
    if (ids.length) {
      this.audit('user', 'task.deleted', 'task', null, { count: ids.length, bulk: true });
      emit('task:deleted', { ids });
    }
    return { deleted: ids.length, ids, kept };
  }

  /** A session is active while its plan runs or any of its agent runs is still live. */
  _isSessionActive(session) {
    if (['planning', 'running', 'paused'].includes(session.status)) return true;
    for (const meta of this.activeRuns.values()) {
      if (meta.sessionId === session.id || (session.task_id && meta.taskId === session.task_id)) return true;
    }
    return false;
  }

  _removeSession(session) {
    this.store.deleteSession(session.id);
    try { this.archiveStore?.deleteForSession?.(session.id); } catch {}
    this._releaseSessionLeases(session.id);
    this.sessionControllers.delete(session.id);
  }

  /** Delete a session with its chat, runs, logs, file changes, tasks and archives. 409 while active. */
  deleteSession(sessionId) {
    const session = this.store.getSession(sessionId);
    if (!session) {
      const err = new Error('Session not found');
      err.status = 404;
      throw err;
    }
    if (this._isSessionActive(session)) {
      const err = new Error('Session is still running. Stop it before deleting.');
      err.status = 409;
      throw err;
    }
    this._removeSession(session);
    this.audit('user', 'session.deleted', 'session', sessionId, { title: short(session.title, 120), status: session.status });
    emit('session:deleted', { id: sessionId });
    return { deleted: true, id: sessionId };
  }

  /** Delete every session that is no longer active. Returns the ids removed and how many were kept. */
  deleteFinishedSessions() {
    const ids = [];
    let kept = 0;
    for (const session of this.store.listSessions(100000)) {
      if (this._isSessionActive(session)) { kept++; continue; }
      this._removeSession(session);
      ids.push(session.id);
    }
    if (ids.length) {
      this.audit('user', 'session.deleted', 'session', null, { count: ids.length, bulk: true });
      emit('session:deleted', { ids });
    }
    return { deleted: ids.length, ids, kept };
  }

  /** Rename a session. The title is trimmed and capped at 90 characters. */
  renameSession(sessionId, title) {
    const clean = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
    if (!clean) {
      const err = new Error('Title is required');
      err.status = 400;
      throw err;
    }
    if (!this.store.getSession(sessionId)) {
      const err = new Error('Session not found');
      err.status = 404;
      throw err;
    }
    const updated = this.store.updateSession(sessionId, { title: clean });
    emit('session:update', updated);
    return updated;
  }

  /** CLI permission level for a step: 'full' (no prompts/sandbox), 'write' (edit files) or 'read'. */
  _permissionFor(step) {
    const settings = this.getSettings();
    if (settings.agentFullAccess === true) return 'full';
    return step.writeCapable && settings.agentWriteAccess !== false ? 'write' : 'read';
  }

  listControlCommands() {
    return CONTROL_COMMANDS;
  }

  async runControlCommand(rawText, { sessionId = null, channel = 'team', postToChat = true } = {}) {
    const res = await executeControlCommand(this, rawText, { sessionId });
    if (!res.handled) return res;

    if (res.data?.clone) emit('agent:update', res.data.clone);
    if (res.data?.agent) emit('agent:update', res.data.agent);
    if (Array.isArray(res.data?.clones)) {
      for (const c of res.data.clones) if (c) emit('agent:update', c);
    }
    if (Array.isArray(res.data?.results)) {
      for (const r of res.data.results) {
        if (r?.agent) emit('agent:update', r.agent);
      }
    }
    if (res.data?.memory) emit('memory:created', { memory: res.data.memory });

    if (sessionId && postToChat && !['compact', 'clear'].includes(res.command)) {
      const session = this.store.getSession(sessionId);
      this.postCollabMessage({
        session_id: sessionId,
        task_id: session?.task_id ?? null,
        channel,
        from_agent_id: 't3',
        to_agent_id: 'user',
        kind: 'control',
        content: res.message,
        metadata: { command: res.command, ok: res.ok, ...(res.data?.theme ? { theme: res.data.theme } : {}) },
      });
    }
    return res;
  }

  async sendChatMessage(sessionId, { channel = 'team', toAgentId = null, content }) {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const text = String(content || '').trim();
    if (!text) throw new Error('Message content is required');

    // Intercept slash control commands (/pause, /stop, /compact, /status, /clone, /test, /help, etc.)
    if (parseControlCommand(text)) {
      const cmdRes = await this.runControlCommand(text, { sessionId, channel, postToChat: true });
      return { command: cmdRes.command, ok: cmdRes.ok, message: cmdRes.message, data: cmdRes.data };
    }

    const allAgents = this.registry.list();
    const mention = resolveTargetMention(text, allAgents);
    let target = toAgentId || mention.targetId;
    if (!target && channel.startsWith('agent:')) {
      target = channel.slice('agent:'.length);
    }

    const msg = this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel,
      from_agent_id: 'user',
      to_agent_id: target || 't3',
      kind: 'user',
      content: text,
      metadata: { interactive: true },
    });

    // Instant zero-token CEO T3 reply for casual greetings/small-talk in #team (don't burn real CLI tokens on "hi"!)
    const isCasual = !target || target === 't3' || target === 'team';
    if (isCasual && isCasualGreeting(text)) {
      const ready = this.registry.list()
        .filter(a => a.type === 'original' && a.status !== 'offline')
        .map(a => a.name);
      const recentMems = this.store.listMemories({ limit: 6 });
      const uniqueTitles = [...new Set(recentMems.map(m => oneLine(m.title, 36)))].slice(0, 2);
      const brainHint = uniqueTitles.length ? ` Shared Brain: ${uniqueTitles.map(t => `\`${t}\``).join(', ')}.` : '';
      const replyText = /^(thanks|thank\s+you|thx|ok|okay|cool|nice)/i.test(text)
        ? `Got it! Let me know when you're ready for the next task.`
        : `Hi! Team ready: ${ready.length ? ready.join(', ') : 'no local CLIs detected'}.${brainHint} Share a task, mention \`@claude\` / \`@agy\` / \`@opencode\`, or type \`/help\`.`;
      this.postCollabMessage({
        session_id: sessionId,
        task_id: session.task_id,
        channel,
        from_agent_id: 't3',
        to_agent_id: 'user',
        kind: 'system',
        content: replyText,
      });
      return { message: msg, dispatchedTo: 't3', quickReply: true };
    }

    // If directed to a specific CLI agent (or clone), run a live interactive CLI turn!
    if (target && target !== 't3' && target !== 'team') {
      const agent = this.store.getAgent(target);
      if (agent) {
        const promptBody = mention.targetId ? mention.body : text;
        this._dispatchDirectTurn(session, agent.id, promptBody, { channel, role: 'Direct Chat Response', silentAssign: true }).catch(() => {});
        return { message: msg, dispatchedTo: agent.id };
      }
    }

    // Otherwise directed to CEO T3 / #team
    const isActive = ['running', 'planning', 'paused'].includes(session.status);
    if (isActive) {
      // Live mid-flight redirect to the active team!
      const ctrl = this._getSessionCtrl(sessionId);
      ctrl.redirects.push(text);
      this.postCollabMessage({
        session_id: sessionId,
        task_id: session.task_id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: null,
        kind: 'decision',
        content: `CEO T3 received your live instruction and injected it into active team context: "${short(text, 240)}"`,
      });
      return { message: msg, dispatchedTo: 't3', redirected: true };
    }

    // Session is finished or idle: CEO T3 picks the best participant NOT busy in another session!
    const participants = (session.participants || []).map(id => this.store.getAgent(id)).filter(Boolean);
    const chosen =
      participants.find(a => this.registry.canAcceptWork(a) && !this._getOtherSessionUsingAgent(a.id, sessionId)) ||
      this.registry.list().find(a => a.type === 'original' && this.registry.canAcceptWork(a) && !this._getOtherSessionUsingAgent(a.id, sessionId)) ||
      participants.find(a => this.registry.canAcceptWork(a)) ||
      this.registry.list().find(a => a.type === 'original' && this.registry.canAcceptWork(a));
    if (chosen) {
      this._dispatchDirectTurn(session, chosen.id, text, { channel: 'team', role: 'Follow-up Turn', silentAssign: true }).catch(() => {});
      return { message: msg, dispatchedTo: chosen.id };
    }

    this.postCollabMessage({
      session_id: sessionId,
      task_id: session.task_id,
      channel: 'team',
      from_agent_id: 't3',
      to_agent_id: 'user',
      kind: 'system',
      content: 'CEO T3 noted your message, but no local agent CLI is currently available/idle to execute it.',
    });
    return { message: msg, dispatchedTo: null };
  }

  async _dispatchDirectTurn(session, agentId, promptText, { channel = 'team', role = 'Direct Response', fromAgentId = 'user', kind = 'output', silentAssign = false } = {}) {
    const task = session.task_id ? this.store.getTask(session.task_id) : null;
    const step = {
      id: uid('step'),
      kind: 'direct',
      phase: 'chat',
      role,
      title: `${role} (${agentId})`,
      agentId,
      writeCapable: true,
      isolate: false,
      prompt: promptText,
      status: 'running',
      progress: 10,
      dependsOn: [],
    };
    const result = await this._executeStep(
      task || { id: session.task_id || uid('task'), objective: session.objective, workspace: session.workspace, session_id: session.id },
      step,
      new Map(),
      { sessionId: session.id, responseChannel: channel, responseKind: kind, replyTo: fromAgentId, allowFollowUps: false, silentAssign }
    );
    return result;
  }

  async runTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.status === 'running') return task;

    const sessionId = task.session_id || null;
    const ctrl = sessionId ? this._getSessionCtrl(sessionId) : { controller: new AbortController(), paused: false, pauseWaiters: [], redirects: [], followUpCount: 0 };
    if (ctrl.controller.signal.aborted) {
      ctrl.controller = new AbortController();
    }

    const initialPaused = !!ctrl.paused;
    this.store.updateTask(taskId, { status: 'running', started_at: now(), error_text: null, paused: initialPaused });
    if (sessionId) {
      this.store.updateSession(sessionId, { status: initialPaused ? 'paused' : 'running', error_text: null, paused: initialPaused });
      emit('session:update', this.store.getSession(sessionId));
    }
    emit('task:update', this.store.getTask(taskId));

    if (sessionId) {
      this.postCollabMessage({
        session_id: sessionId,
        task_id: taskId,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: null,
        kind: 'system',
        content: 'CEO T3 started multi-agent execution.',
      });
    } else {
      this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'system', content: 'T3 started task execution.' });
    }

    const plan = task.plan || {};
    const steps = Array.isArray(plan.steps) ? plan.steps.map(s => ({ ...s })) : [];
    const outputs = new Map(); // stepId -> output
    const allConflicts = [];

    // Reserve free planned participants for this session so concurrent sessions don't double-book them
    if (sessionId) {
      for (const pid of (plan.participants || [])) {
        this._reserveSessionAgent(pid, sessionId);
      }
    }

    try {
      const pending = new Set(steps.map(s => s.id));
      while (pending.size > 0) {
        if (ctrl.controller.signal.aborted) throw new Error('Cancelled by user');
        if (sessionId) await this._waitIfPaused(sessionId, ctrl.controller.signal);

        const ready = steps.filter(s => pending.has(s.id) && (s.dependsOn || []).every(d => !pending.has(d) && outputs.has(d)));
        if (ready.length === 0) {
          const blocked = steps.filter(s => pending.has(s.id)).map(s => s.id);
          throw new Error(`Plan blocked (possible dependency cycle): ${blocked.join(', ')}`);
        }

        const execSteps = ready.filter(s => s.kind !== 'consolidate');
        const consolidateSteps = ready.filter(s => s.kind === 'consolidate');

        if (execSteps.length > 0) {
          await Promise.all(execSteps.map(async (step) => {
            if (ctrl.controller.signal.aborted) {
              step.status = 'cancelled';
              pending.delete(step.id);
              return;
            }
            if (sessionId) await this._waitIfPaused(sessionId, ctrl.controller.signal);

            const deps = (step.dependsOn || []).map(d => steps.find(s => s.id === d)).filter(Boolean);
            if (deps.length && deps.every(d => FAILED_STEP_STATUSES.has(d.status))) {
              const result = { ok: false, status: 'skipped', error: 'Skipped: every prerequisite step failed', agentId: step.agentId };
              outputs.set(step.id, result);
              Object.assign(step, { status: 'skipped', progress: 100, finishedAt: now(), result: { ok: false, status: 'skipped', agentId: step.agentId, error: result.error } });
              pending.delete(step.id);
              this._persistPlanProgress(taskId, sessionId, plan, steps);
              emit('step:update', { sessionId, taskId, step });
              return;
            }

            step.status = 'running';
            step.progress = 10;
            step.startedAt = now();
            this._persistPlanProgress(taskId, sessionId, plan, steps);
            emit('step:update', { sessionId, taskId, step });

            let result = await this._executeStep(task, step, outputs, { sessionId, signal: ctrl.controller.signal, allowFollowUps: true });

            // Automatic CEO T3 failover if an agent is missing/offline and another available original exists
            if (!result.ok && result.status === 'missing' && !ctrl.controller.signal.aborted) {
              const fallback = this.registry.list().find(a => a.type === 'original' && a.id !== step.agentId && this.registry.canAcceptWork(a));
              if (fallback) {
                if (sessionId) {
                  this.postCollabMessage({
                    session_id: sessionId,
                    task_id: taskId,
                    channel: 'team',
                    from_agent_id: 't3',
                    to_agent_id: fallback.id,
                    kind: 'conflict',
                    content: `Agent @${step.agentId} is unavailable (${result.error}). CEO T3 reassigning step "${step.title || step.kind}" to @${fallback.id}.`,
                  });
                }
                step.reassignedFrom = step.agentId;
                step.agentId = fallback.id;
                result = await this._executeStep(task, step, outputs, { sessionId, signal: ctrl.controller.signal, allowFollowUps: true });
              }
            }

            if (result.conflicts?.length) allConflicts.push(...result.conflicts);
            outputs.set(step.id, result);
            step.status = result.status === 'cancelled' ? 'cancelled' : (result.ok ? 'completed' : 'failed');
            step.progress = 100;
            step.finishedAt = now();
            step.result = {
              ok: result.ok,
              status: result.status,
              agentId: result.agentId,
              agentName: result.agentName,
              runId: result.runId,
              exitCode: result.exitCode,
              error: result.error,
              changesCount: (result.changes || []).length,
              testResults: result.directives?.testResults || [],
            };
            pending.delete(step.id);
            this._persistPlanProgress(taskId, sessionId, plan, steps);
            emit('step:update', { sessionId, taskId, step });
          }));
        }

        for (const step of consolidateSteps) {
          if (ctrl.controller.signal.aborted) {
            step.status = 'cancelled';
            pending.delete(step.id);
            continue;
          }
          if (sessionId) await this._waitIfPaused(sessionId, ctrl.controller.signal);

          step.status = 'running';
          step.progress = 50;
          this._persistPlanProgress(taskId, sessionId, plan, steps);
          emit('step:update', { sessionId, taskId, step });

          const result = this._consolidate(task, steps, outputs, allConflicts);
          outputs.set(step.id, result);
          step.status = 'completed';
          step.progress = 100;
          step.finishedAt = now();
          step.result = { ok: result.ok, status: result.status, agentId: 't3', agentName: 'CEO T3' };
          pending.delete(step.id);
          this._persistPlanProgress(taskId, sessionId, plan, steps);
          emit('step:update', { sessionId, taskId, step });
        }
      }

      if (ctrl.controller.signal.aborted) {
        return this.store.getTask(taskId);
      }

      const final = this._finalOutput(steps, outputs);
      const ts = now();
      const workSteps = steps.filter(s => s.kind !== 'consolidate');
      const badSteps = workSteps.filter(s => FAILED_STEP_STATUSES.has(s.status));
      const finalStatus = workSteps.length && badSteps.length === workSteps.length ? 'failed' : 'completed';
      const warning = badSteps.length ? `${badSteps.length} of ${workSteps.length} step(s) did not succeed.` : null;
      this.store.updateTask(taskId, { status: finalStatus, result_text: final, error_text: warning, finished_at: ts, plan: { ...plan, steps } });
      if (sessionId) {
        this.store.updateSession(sessionId, { status: finalStatus, summary_text: final, error_text: warning, finished_at: ts, paused: false, plan: { ...plan, steps } });
        this.postCollabMessage({
          session_id: sessionId,
          task_id: taskId,
          channel: 'team',
          from_agent_id: 't3',
          to_agent_id: null,
          kind: 'summary',
          content: final,
          metadata: { conflicts: allConflicts.length },
        });
        emit('session:update', this.store.getSession(sessionId));
      } else {
        this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'report', content: `Task completed.\n\n${short(final, 1200)}` });
      }
      if (finalStatus === 'completed') this._storeTaskMemory(task, final, steps).catch(() => {});
      this.audit('t3', `task.${finalStatus}`, 'task', taskId, { steps: steps.length, failedSteps: badSteps.length, sessionId });
      emit('task:update', this.store.getTask(taskId));
      return this.store.getTask(taskId);
    } catch (err) {
      const isCancelled = ctrl.controller.signal.aborted || /cancel/i.test(String(err?.message || ''));
      const status = isCancelled ? 'cancelled' : 'failed';
      const ts = now();
      this.store.updateTask(taskId, { status, error_text: String(err.message || err), finished_at: ts, plan: { ...plan, steps } });
      if (sessionId) {
        this.store.updateSession(sessionId, { status, error_text: String(err.message || err), finished_at: ts, paused: false, plan: { ...plan, steps } });
        if (!isCancelled) {
          this.postCollabMessage({
            session_id: sessionId,
            task_id: taskId,
            channel: 'team',
            from_agent_id: 't3',
            to_agent_id: null,
            kind: 'summary',
            content: `Task failed: ${err.message}`,
          });
        }
        emit('session:update', this.store.getSession(sessionId));
      } else if (!isCancelled) {
        this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'report', content: `Task failed: ${err.message}` });
      }
      this.audit('t3', `task.${status}`, 'task', taskId, { error: String(err.message || err) });
      emit('task:update', this.store.getTask(taskId));
      return this.store.getTask(taskId);
    } finally {
      if (sessionId) {
        this._releaseSessionLeases(sessionId);
        this.workspaceGuard.cleanupSession(sessionId);
        this._cleanupSessionClones(sessionId, plan.spawnedCloneIds);
      }
    }
  }

  _persistPlanProgress(taskId, sessionId, plan, steps) {
    const nextPlan = { ...plan, steps };
    this.store.updateTask(taskId, { plan: nextPlan });
    emit('task:update', this.store.getTask(taskId));
    if (sessionId) {
      this.store.updateSession(sessionId, { plan: nextPlan });
      emit('session:update', this.store.getSession(sessionId));
    }
  }

  async _executeStep(task, step, outputs, opts = {}) {
    const sessionId = opts.sessionId ?? task.session_id ?? null;
    const resolved = this._resolveSessionIsolatedAgent(step.agentId, sessionId, { allowClone: true });
    if (!resolved.ok) {
      if (sessionId && resolved.reason === 'agent_busy_other_session') {
        this.postCollabMessage({
          session_id: sessionId,
          task_id: task.id,
          channel: 'team',
          from_agent_id: 't3',
          to_agent_id: 'user',
          kind: 'system',
          content: resolved.error,
          metadata: { stepId: step.id, busyInSession: resolved.otherSessionId },
        });
      }
      return { ok: false, status: resolved.reason || 'missing_agent', error: resolved.error, agentId: step.agentId };
    }
    const agent = resolved.agent;
    if (resolved.isolated) {
      step.agentId = agent.id;
      if (sessionId) {
        this.postCollabMessage({
          session_id: sessionId,
          task_id: task.id,
          channel: 'team',
          from_agent_id: 't3',
          to_agent_id: agent.id,
          kind: 'system',
          content: `Session isolation: @${resolved.originalId} is working in another session, so this session is using @${agent.id} instead.`,
          metadata: { originalId: resolved.originalId, isolatedAgentId: agent.id, reason: resolved.reason },
        });
      }
    }
    const adapter = this.registry.adapterFor(agent.id);
    if (!adapter) {
      this._releaseSessionLeases(sessionId, agent.id);
      return { ok: false, status: 'no_adapter', error: `No adapter for agent ${agent.id}`, agentId: agent.id };
    }

    const ctrl = sessionId ? this._getSessionCtrl(sessionId) : null;
    const runController = new AbortController();
    const onParentAbort = () => runController.abort(opts.signal?.reason || new Error('Cancelled'));
    if (opts.signal) {
      if (opts.signal.aborted) onParentAbort();
      else opts.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    // Acquire concurrency slot
    try {
      await this._acquireSlot(runController.signal);
    } catch (e) {
      opts.signal?.removeEventListener('abort', onParentAbort);
      return { ok: false, status: 'cancelled', error: e.message, agentId: agent.id, agentName: agent.name };
    }
    let slotHeld = true;
    const releaseSlot = () => { if (slotHeld) { slotHeld = false; this._releaseSlot(); } };

    const workspace = task.workspace || this.getSettings().workspaceRoot;
    const shouldIsolate = !!step.isolate && !!step.writeCapable;
    const isolation = this.workspaceGuard.prepareIsolation({
      workspace,
      sessionId: sessionId || task.id,
      agentId: agent.id,
      stepId: step.id,
      isolate: shouldIsolate,
      track: !!step.writeCapable,
      deferSnapshot: true, // runAndCollect snapshots after the write lock
    });

    // Gather live collaboration context (Shared Second Brain + Team Chat + Dependencies + Redirects)
    const sharedMemories = this.store.searchMemories(`${task.objective} ${step.title || ''}`, 6);
    const recentMessages = sessionId ? this.store.listCollabMessages({ session_id: sessionId, channel: 'team', limit: 20 }) : [];
    const teamRoster = this.registry.list().filter(a => a.status !== 'offline');
    const depOutputs = (step.dependsOn || []).map(id => {
      const o = outputs.get(id);
      return o ? { label: id, agentId: o.agentId, agentName: o.agentName, ok: o.ok, output: o.output, error: o.error } : null;
    }).filter(Boolean);

    if (sessionId) {
      await this.compactSessionContext(sessionId, { reason: 'pre_run_token_limit' }).catch(() => {});
    }
    const archivedContext = sessionId
      ? await fetchArchivedContinuity({
          archiveBaseUrl: this.archiveBaseUrl,
          authToken: this.settings?.authToken || '',
          archiveStore: this.archiveStore,
          sessionId,
          limit: 3,
        }).catch(() => [])
      : [];

    const agentSkillsText = this.registry.skillManager?.formatForPrompt(
      agent.parent_id || agent.id,
      `${task.objective || ''} ${step.title || ''} ${step.prompt || ''}`
    ) || '';
    const mcpSummary = this.mcpManager?.formatForPrompt() || '';

    const prompt = sessionId
      ? buildCollaborationPrompt({
          agent,
          objective: task.objective,
          phase: step.phase || step.kind,
          role: step.role || step.kind,
          stepPrompt: step.prompt,
          teamRoster,
          sharedMemories,
          archivedContext,
          agentSkillsText,
          mcpSummary,
          recentMessages,
          dependencyOutputs: depOutputs,
          humanRedirects: ctrl?.redirects || [],
          workspace: isolation.cwd,
          isolated: isolation.isolated,
        })
      : this._legacyPrompt(step, outputs, agentSkillsText);

    const assignText = `Assigned [${step.phase || step.kind}] "${step.title || step.kind}" to @${agent.id}${isolation.isolated ? ' (isolated worktree)' : ''}.`;
    if (sessionId && !opts.silentAssign) {
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: 't3',
        to_agent_id: agent.id,
        kind: 'assignment',
        content: assignText,
        metadata: { stepId: step.id, phase: step.phase, isolated: isolation.isolated },
      });
      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: `agent:${agent.id}`,
        from_agent_id: 't3',
        to_agent_id: agent.id,
        kind: 'assignment',
        content: `${assignText}\n\n${short(step.prompt, 800)}`,
        metadata: { stepId: step.id },
        mirrorToBus: false,
      });
    } else if (!sessionId) {
      this.postMessage({ from_agent_id: 't3', to_agent_id: agent.id, task_id: task.id, kind: 'handoff', content: assignText, metadata: { stepId: step.id } });
    }

    this._agentRunStarted(agent.id, short(step.title || task.objective, 120));
    let agentRunOpen = true;
    const finishAgentRun = (opts2) => { if (agentRunOpen) { agentRunOpen = false; this._agentRunFinished(agent.id, opts2); } };

    const run = this.store.createRun({
      task_id: task.id,
      session_id: sessionId,
      step_id: step.id,
      agent_id: agent.id,
      role: step.role || step.kind,
      phase: step.phase || step.kind,
      status: 'running',
      progress: 15,
      cwd: isolation.cwd,
      worktree_path: isolation.worktreePath,
      prompt: short(prompt, 8000),
      started_at: now(),
    });
    this.audit('t3', 'run.started', 'task_run', run.id, { taskId: task.id, sessionId, agentId: agent.id, isolated: isolation.isolated });
    emit('run:started', { run, sessionId, taskId: task.id, agentId: agent.id, stepId: step.id });

    const runMeta = { controller: runController, agentId: agent.id, taskId: task.id, sessionId, child: null };
    this.activeRuns.set(run.id, runMeta);

    let seq = 0;
    let streamedChars = 0;
    const streamChunk = (stream, chunk) => {
      if (!chunk) return;
      seq++;
      streamedChars += chunk.length;
      const estProgress = Math.min(92, 20 + Math.floor(Math.log10(streamedChars + 10) * 22));
      const logEntry = this.store.appendRunLog({
        run_id: run.id,
        task_id: task.id,
        session_id: sessionId,
        agent_id: agent.id,
        stream,
        chunk: short(chunk, 4000),
        seq,
      });
      emit('run:output', { ...logEntry, progress: estProgress, stepId: step.id });
      if (seq % 4 === 1 && agentRunOpen) {
        this.store.updateAgentStatus(agent.id, 'busy', { progress: estProgress });
        emit('agent:update', this.store.getAgent(agent.id));
      }
    };

    // Serialize non-isolated write steps safely across the same workspace
    const invokeCli = async () => adapter.runPrompt(prompt, {
      cwd: isolation.cwd,
      timeoutMs: this.getSettings().taskTimeoutMs,
      model: agent.model || undefined,
      permission: this._permissionFor(step),
      signal: runController.signal,
      onSpawn: (child) => {
        runMeta.child = child;
        streamChunk('system', `[spawned pid=${child.pid || '?'} cwd=${isolation.cwd}${isolation.isolated ? ' (worktree)' : ''}]\n`);
      },
      onStdout: (chunk) => streamChunk('stdout', chunk),
      onStderr: (chunk) => streamChunk('stderr', chunk),
    });

    const runAndCollect = async () => {
      // Snapshot after acquiring the write lock, so earlier writers' changes are not attributed to this step.
      if (!isolation.isolated && isolation.snapshot) isolation.snapshot = snapshotDirectory(isolation.cwd);
      const res = await invokeCli();
      const fin = await this.workspaceGuard.finalizeIsolation({
        workspace,
        isolation,
        sessionId: sessionId || task.id,
        agentId: agent.id,
        applyChanges: res.ok && !runController.signal.aborted,
      });
      return { result: res, ...fin };
    };

    try {
      const { result, changes, conflicts } = (!isolation.isolated && step.writeCapable)
        ? await this.workspaceGuard.withWriteLock(workspace, runAndCollect)
        : await runAndCollect();

      // Record & broadcast live workspace diffs/previews
      const persistedChanges = [];
      for (const ch of changes) {
        const rec = this.store.recordWorkspaceChange({
          session_id: sessionId,
          task_id: task.id,
          agent_id: agent.id,
          run_id: run.id,
          file_path: ch.file_path,
          change_type: ch.change_type,
          diff_text: ch.diff_text,
          preview_text: ch.preview_text,
        });
        persistedChanges.push(rec);
        emit('workspace:change', rec);
      }

      // Surface merge conflicts to CEO T3 & team chat
      if (conflicts.length > 0 && sessionId) {
        for (const c of conflicts) {
          this.postCollabMessage({
            session_id: sessionId,
            task_id: task.id,
            channel: 'team',
            from_agent_id: 't3',
            to_agent_id: null,
            kind: 'conflict',
            content: `File conflict detected on \`${c.file_path}\` (${c.agents.join(' vs ')}). CEO T3 preserved primary version and logged conflicting diff for review.`,
            metadata: { conflict: c },
          });
        }
      }

      const finalRunStatus = result.status === 'cancelled' ? 'cancelled' : (result.ok ? 'completed' : 'failed');
      const updatedRun = this.store.updateRun(run.id, {
        status: finalRunStatus,
        output_text: short(result.output || result.stdout || '', 24000),
        error_text: result.error || null,
        exit_code: result.exitCode ?? null,
        progress: 100,
        finished_at: now(),
      });
      finishAgentRun({ offline: result.status === 'missing', authStatus: result.ok ? 'authenticated' : undefined });
      emit('run:completed', { run: updatedRun, sessionId, taskId: task.id, agentId: agent.id, stepId: step.id, changes: persistedChanges });

      const outText = result.output || result.stdout || '';
      const directives = parseAgentDirectives(outText);
      // Directive lines ([DECISION], [FINDING], ...) are posted as their own messages below.
      const cleanOut = cleanAgentReply(stripDirectiveLines(outText));
      const hasDirectiveMessages = ['findings', 'decisions', 'questions', 'delegations']
        .some(k => (directives[k] || []).length);
      const durationMs = run.started_at ? Math.max(0, Date.now() - new Date(run.started_at).getTime()) : null;
      const responseKind = opts.responseKind || (step.kind === 'review' || step.kind === 'test' ? 'review' : 'output');
      const responseChannel = opts.responseChannel || 'team';

      const stderrClean = cleanAgentReply(result.stderr || '');
      const msgBody = result.ok
        ? (cleanOut ? short(cleanOut, 1400) : (stderrClean ? `[notice] ${short(stderrClean, 1000)}` : (hasDirectiveMessages ? '' : directives.memories.length ? `Saved ${directives.memories.length} note(s) to the Shared Brain.` : `${agent.name} finished but wrote no reply. Check the Terminal tab for what it did, or ask again more specifically.`)))
        : `[${result.status || 'failed'}] ${short(cleanAgentReply(result.error || 'Unknown error'), 800)}`;

      if (sessionId) {
        // One message only: the agent's own channel view already shows its #team replies.
        if (msgBody) {
          this.postCollabMessage({
            session_id: sessionId,
            task_id: task.id,
            channel: responseChannel,
            from_agent_id: agent.id,
            to_agent_id: opts.replyTo || 't3',
            kind: responseKind,
            content: msgBody,
            metadata: {
              stepId: step.id,
              runId: run.id,
              ok: result.ok,
              exitCode: result.exitCode,
              phase: step.phase,
              durationMs,
              changesCount: persistedChanges.length,
              testResults: directives.testResults,
            },
          });
        }
      } else {
        this.postMessage({
          from_agent_id: agent.id,
          to_agent_id: 't3',
          task_id: task.id,
          kind: 'report',
          content: result.ok ? `Step ${step.id} completed by ${agent.name}.\n\n${short(outText || '(no output)', 1500)}` : `Step ${step.id} failed by ${agent.name}: ${result.error || 'unknown error'}`,
          metadata: { stepId: step.id, ok: result.ok, exitCode: result.exitCode },
        });
      }

      // Free the concurrency slot before follow-ups: a nested Q&A/delegation turn needs a slot of its
      // own, and holding ours while waiting on it deadlocks once every slot does the same.
      releaseSlot();

      // Process structured agent directives (Shared Brain writes, findings, decisions, Q&A, delegations!)
      if (result.ok) {
        await this._handleDirectives({ task, sessionId, agent, directives, outputs, allowFollowUps: !!opts.allowFollowUps, signal: opts.signal });
      }

      // Individual step/message outputs are NOT saved as separate Shared Brain neurons;
      // Shared Brain stores 1 distilled summary per completed session/project (in _storeTaskMemory)
      // plus explicit user /remember entries and [MEMORY] directives.

      return {
        ok: result.ok,
        status: result.status,
        output: outText,
        error: result.error || null,
        agentId: agent.id,
        agentName: agent.name,
        runId: run.id,
        exitCode: result.exitCode ?? null,
        changes: persistedChanges,
        conflicts,
        directives,
      };
    } catch (err) {
      if (isolation.isolated && isolation.worktreePath) this.workspaceGuard.cleanupWorktree(isolation.worktreePath);
      this.store.updateRun(run.id, { status: 'failed', error_text: String(err.message || err), finished_at: now(), progress: 100 });
      if (sessionId) {
        this.postCollabMessage({
          session_id: sessionId,
          task_id: task.id,
          channel: 'team',
          from_agent_id: agent.id,
          to_agent_id: 't3',
          kind: 'output',
          content: `Step error: ${err.message}`,
          metadata: { stepId: step.id, runId: run.id, ok: false },
        });
      } else {
        this.postMessage({ from_agent_id: agent.id, to_agent_id: 't3', task_id: task.id, kind: 'report', content: `Step ${step.id} error: ${err.message}` });
      }
      return { ok: false, status: 'error', error: String(err.message || err), agentId: agent.id, agentName: agent.name, runId: run.id };
    } finally {
      finishAgentRun();
      this.activeRuns.delete(run.id);
      if (sessionId) {
        const sess = this.store.getSession(sessionId);
        // Release direct-chat/finished-session lease right away; active multi-step sessions release in runTask finally
        if (!sess || FINISHED_STATUSES.has(sess.status)) {
          this._releaseSessionLeases(sessionId, agent.id);
          this._cleanupSessionClones(sessionId);
        }
      }
      opts.signal?.removeEventListener('abort', onParentAbort);
      releaseSlot();
    }
  }

  async _handleDirectives({ task, sessionId, agent, directives, outputs, allowFollowUps, signal }) {
    if (!directives) return;

    for (const f of directives.findings.slice(0, 5)) {
      if (sessionId) {
        this.postCollabMessage({
          session_id: sessionId,
          task_id: task.id,
          channel: 'team',
          from_agent_id: agent.id,
          to_agent_id: null,
          kind: 'finding',
          content: `[${f.category}] ${f.content}`,
          metadata: { category: f.category },
        });
      }
    }

    for (const d of directives.decisions.slice(0, 5)) {
      if (sessionId) {
        this.postCollabMessage({
          session_id: sessionId,
          task_id: task.id,
          channel: 'team',
          from_agent_id: agent.id,
          to_agent_id: null,
          kind: 'decision',
          content: d.content,
        });
      }
    }

    // Only explicit [MEMORY] directives on real (non-greeting) tasks are persisted, scoped to project/session
    if (!isCasualGreeting(task?.objective)) {
      const projectName = this._projectNameFor(task?.workspace);
      for (const m of directives.memories.slice(0, 3)) {
        const mem = this._safeCreateMemory({
          category: m.category || 'projects',
          title: sanitizeForMemory(m.title),
          content: sanitizeForMemory(m.content),
          tags: [agent.id, 'project-memory', ...(sessionId ? [sessionId] : []), ...(projectName ? [projectName] : [])],
          project: projectName,
          source_type: 'agent',
          source_id: agent.id,
          confidence: 0.85,
        });
        if (mem) emit('memory:created', { memory: mem, sessionId, agentId: agent.id });
      }
    }

    if (!allowFollowUps || !sessionId || signal?.aborted) return;
    const ctrl = this._getSessionCtrl(sessionId);
    const allAgents = this.registry.list();

    // Real agent-to-agent Q&A
    for (const q of directives.questions.slice(0, 2)) {
      if (ctrl.followUpCount >= MAX_FOLLOWUPS_PER_SESSION || signal?.aborted) break;
      const target = allAgents.find(a => a.id === q.target || a.id.startsWith(q.target));
      if (!target || target.id === agent.id || target.status === 'offline') continue;
      ctrl.followUpCount++;

      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: agent.id,
        to_agent_id: target.id,
        kind: 'question',
        content: q.question,
      });

      const qStep = {
        id: uid('step'),
        kind: 'answer',
        phase: 'collab',
        role: `Answer @${agent.id}`,
        title: `Answer question from ${agent.name}`,
        agentId: target.id,
        writeCapable: false,
        prompt: `${agent.name} (@${agent.id}) asked you a question during live collaboration:\n\n"${q.question}"\n\nAnswer concisely and concretely based on the workspace and shared context.`,
      };
      await this._executeStep(task, qStep, outputs, {
        sessionId,
        signal,
        responseChannel: 'team',
        responseKind: 'answer',
        replyTo: agent.id,
        allowFollowUps: false,
      });
    }

    // Real agent-to-agent subtask delegation (with shadow clone fallback if target is busy!)
    for (const del of directives.delegations.slice(0, 2)) {
      if (ctrl.followUpCount >= MAX_FOLLOWUPS_PER_SESSION || signal?.aborted) break;
      let target = allAgents.find(a => a.id === del.target || a.id.startsWith(del.target));
      if (!target || target.status === 'offline') continue;
      if (target.status === 'busy' && target.type === 'original') {
        try {
          target = this.registry.createClone(target.id, { maxClonesPerAgent: this.getSettings().maxClonesPerAgent });
          ctrl.spawnedClones.push(target.id);
          emit('agent:update', target);
        } catch {}
      }
      ctrl.followUpCount++;

      this.postCollabMessage({
        session_id: sessionId,
        task_id: task.id,
        channel: 'team',
        from_agent_id: agent.id,
        to_agent_id: target.id,
        kind: 'delegation',
        content: del.subtask,
      });

      const dStep = {
        id: uid('step'),
        kind: 'delegation',
        phase: 'collab',
        role: `Delegated by @${agent.id}`,
        title: `Delegated subtask: ${short(del.subtask, 64)}`,
        agentId: target.id,
        writeCapable: true,
        isolate: true,
        prompt: `${agent.name} (@${agent.id}) delegated this subtask to you:\n\n${del.subtask}\n\nComplete it concretely and report back.`,
      };
      await this._executeStep(task, dStep, outputs, {
        sessionId,
        signal,
        responseChannel: 'team',
        responseKind: 'output',
        replyTo: agent.id,
        allowFollowUps: false,
      });
    }
  }

  _legacyPrompt(step, outputs, agentSkillsText = '') {
    let prompt = step.prompt;
    if (step.dependsOn?.length) {
      const depText = step.dependsOn.map(id => {
        const o = outputs.get(id);
        return `--- Dependency ${id} (${o?.agentName || o?.agentId || 'unknown'}) ---\n${short(cleanAgentReply(o?.output || o?.error || '(no output)'), 2000)}`;
      }).join('\n\n');
      prompt += `\n\nPrevious outputs:\n${depText}`;
    }
    return `${prompt}${agentSkillsText ? `\n\n${agentSkillsText}` : ''}\n\n${CONCISE_REPLY_RULE}`;
  }

  _consolidate(task, steps, outputs, conflicts = []) {
    const parts = [];
    parts.push(`# CEO T3 Executive Summary`);
    parts.push(`**Objective:** ${task.objective}`);
    parts.push('');

    const allChanges = [];
    const allTests = [];

    for (const step of steps) {
      if (step.kind === 'consolidate') continue;
      const o = outputs.get(step.id);
      const label = step.title || step.kind;
      parts.push(`## ${o?.agentName || step.agentId} — ${label} (${step.phase || step.kind})`);
      if (!o) {
        parts.push('_No output recorded._');
        parts.push('');
        continue;
      }
      if (o.changes?.length) allChanges.push(...o.changes);
      if (o.directives?.testResults?.length) allTests.push(...o.directives.testResults.map(t => ({ agent: o.agentName || o.agentId, ...t })));
      if (o.ok) parts.push(short(o.output || '_Completed with no textual output._', 2500));
      else parts.push(`_Failed (${o.status})_: ${o.error || 'unknown error'}`);
      parts.push('');
    }

    if (allChanges.length) {
      parts.push('## Modified Files');
      const seen = new Set();
      for (const ch of allChanges) {
        const key = `${ch.change_type}:${ch.file_path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        parts.push(`- \`[${ch.change_type}]\` ${ch.file_path} (by ${ch.agent_id || 'agent'})`);
      }
      parts.push('');
    }

    if (allTests.length) {
      parts.push('## Verification & Test Verdicts');
      for (const t of allTests) parts.push(`- **[${t.status}]** (${t.agent}): ${t.summary}`);
      parts.push('');
    }

    if (conflicts.length) {
      parts.push('## Conflicts Requiring Review');
      for (const c of conflicts) parts.push(`- \`${c.file_path}\`: ${c.reason}`);
      parts.push('');
    }

    const okCount = [...outputs.values()].filter(o => o && o.ok).length;
    const failCount = [...outputs.values()].filter(o => o && o.ok === false).length;
    parts.push('---');
    parts.push(`Summary: ${okCount} step(s) succeeded, ${failCount} failed, ${allChanges.length} file change(s), ${conflicts.length} conflict(s). Orchestrated by CEO T3.`);
    return { ok: failCount === 0, status: 'consolidated', output: parts.join('\n'), agentId: 't3', agentName: 'T3' };
  }

  _finalOutput(steps, outputs) {
    for (const step of [...steps].reverse()) {
      if (step.kind === 'consolidate') {
        const o = outputs.get(step.id);
        if (o?.output) return o.output;
      }
    }
    return [...outputs.values()].map(o => o?.output || o?.error || '').filter(Boolean).join('\n\n');
  }

  _projectNameFor(workspace) {
    const raw = String(workspace || '').trim();
    if (!raw) return null;
    const base = path.basename(raw.replace(/[\\/]+$/, ''));
    return base || null;
  }

  _safeCreateMemory(data) {
    try { return this.store.createMemory(data); }
    catch (e) {
      this.audit('t3', 'memory.rejected', 'memory', null, { reason: e.message, title: data.title });
      return null;
    }
  }

  async _storeTaskMemory(task, final, steps) {
    const obj = String(task?.objective || '').trim();
    // Never clutter Shared Brain with casual greetings or empty 1-word chat messages
    if (!obj || obj.length < 6 || isCasualGreeting(obj)) return;

    const sessionId = task.session_id || task.id;
    const projectName = this._projectNameFor(task.workspace);
    const summary = sanitizeForMemory(short(final, 2000));
    const title = `${projectName ? `[${projectName}] ` : ''}${short(obj, 90)}`;
    const content = `Objective: ${obj}${projectName ? `\nProject: ${projectName}` : ''}\nStatus: completed\nSteps: ${steps.length}\n\nSummary:\n${summary}`;
    const tags = ['session', 'summary', sessionId, ...(projectName ? [projectName] : [])];

    // Upsert 1 clean memory per session so repeated runs in the same session update rather than multiply
    const existing = this.store.listMemories({ category: 'projects', limit: 300 })
      .find(m => Array.isArray(m.tags) && m.tags.includes(sessionId) && m.tags.includes('session'));

    const mem = existing
      ? this.store.updateMemory(existing.id, { title, content, tags, project: projectName })
      : this._safeCreateMemory({
          category: 'projects',
          title,
          content,
          tags,
          project: projectName,
          source_type: 't3',
          source_id: sessionId,
          confidence: 0.88,
        });
    if (mem) emit('memory:created', { memory: mem, sessionId: task.session_id, agentId: 't3' });
  }
}

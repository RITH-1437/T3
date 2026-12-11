import { uid, now } from '../db/db.js';
import { emit } from './events.js';
import { sanitizeForMemory, shouldRequireApproval, evaluateObjectiveSafety } from './policy.js';
import { short } from './utils.js';

export class Orchestrator {
  constructor({ store, registry, settings }) {
    this.store = store;
    this.registry = registry;
    this.settings = settings;
    this.activeRuns = new Map(); // runId -> child process handle metadata
  }

  getSettings() {
    // merge DB overrides
    const db = this.store.allSettings();
    return { ...this.settings, ...db };
  }

  listAgents() { return this.registry.list(); }

  postMessage(data) {
    const msg = this.store.createMessage(data);
    emit('message', msg);
    return msg;
  }

  audit(actor, action, target_type, target_id, detail) {
    const id = this.store.audit(actor, action, target_type, target_id, detail);
    emit('audit', { id, actor, action, target_type, target_id, detail, created_at: now() });
    return id;
  }

  planObjective(objective, options = {}) {
    const text = String(objective || '').trim();
    if (!text) throw new Error('Objective is required');
    const agents = this.registry.list().filter(a => a.type === 'original');
    const available = agents.filter(a => this.registry.canAcceptWork(a));
    const requested = Array.isArray(options.agentIds) && options.agentIds.length ? options.agentIds : this._pickAgents(text, agents);
    const mode = options.mode || (requested.length > 1 ? 'parallel' : 'single');
    const cloneCount = Math.max(0, Math.min(Number(options.cloneCount || 0), this.getSettings().maxClonesPerAgent));

    const steps = [];
    if (mode === 'parallel') {
      for (const agentId of requested) {
        steps.push({ id: uid('step'), kind: 'execute', agentId, prompt: this._promptFor(agentId, text, 'parallel'), status: 'pending' });
      }
      // add consolidation step assigned to T3 (logical)
      steps.push({ id: uid('step'), kind: 'consolidate', agentId: 't3', prompt: 'Consolidate agent outputs into a final answer.', status: 'pending', dependsOn: steps.map(s => s.id) });
    } else if (mode === 'review') {
      const primary = requested[0] || available[0]?.id || 'codex';
      const reviewer = requested[1] || available.find(a => a.id !== primary)?.id || 'claude';
      const s1 = { id: uid('step'), kind: 'execute', agentId: primary, prompt: this._promptFor(primary, text, 'primary'), status: 'pending' };
      const s2 = { id: uid('step'), kind: 'review', agentId: reviewer, prompt: `Review and improve the following work for the objective: ${text}\n\nReturn corrected/improved result.`, status: 'pending', dependsOn: [s1.id] };
      const s3 = { id: uid('step'), kind: 'consolidate', agentId: 't3', prompt: 'Consolidate into final answer.', status: 'pending', dependsOn: [s2.id] };
      steps.push(s1, s2, s3);
    } else {
      const agentId = requested[0] || available[0]?.id || agents[0]?.id || 'codex';
      steps.push({ id: uid('step'), kind: 'execute', agentId, prompt: this._promptFor(agentId, text, 'single'), status: 'pending' });
      steps.push({ id: uid('step'), kind: 'consolidate', agentId: 't3', prompt: 'Consolidate into final answer.', status: 'pending', dependsOn: [steps[0].id] });
    }

    const safety = evaluateObjectiveSafety(text);
    return {
      objective: text,
      mode,
      requestedAgents: requested,
      cloneCount,
      steps,
      safety,
      requiresApproval: shouldRequireApproval(text, this.getSettings()) || !!options.requireApproval,
      notes: [
        'T3 is an orchestration layer; it delegates to configured local CLI agents.',
        available.length ? `${available.length} original agent(s) currently available.` : 'No original agents currently available; tasks will fail until a CLI is installed/detected.',
      ],
    };
  }

  _pickAgents(text, agents) {
    const t = text.toLowerCase();
    const picks = [];
    const has = (id) => agents.some(a => a.id === id);
    if (/(review|audit|test|bug|fix|refactor|code)/.test(t) && has('codex')) picks.push('codex');
    if (/(analy|plan|design|doc|explain|architect|research)/.test(t) && has('claude')) picks.push('claude');
    if (/(research|build|app|ui|prototype|browser|terminal)/.test(t) && has('agy')) picks.push('agy');
    if (picks.length === 0) {
      // default to first available/known agent
      const idle = agents.find(a => this.registry.canAcceptWork(a));
      picks.push(idle?.id || agents[0]?.id || 'codex');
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
    const plan = this.planObjective(objective, { mode, agentIds, cloneCount, requireApproval });
    const task = this.store.createTask({
      objective: plan.objective,
      status: plan.requiresApproval ? 'awaiting_approval' : 'planning',
      plan,
      created_by: createdBy,
      approved: !plan.requiresApproval,
      workspace: workspace || this.getSettings().workspaceRoot,
    });
    this.audit('t3', 'task.created', 'task', task.id, { objective: plan.objective, mode: plan.mode, requiresApproval: plan.requiresApproval });
    this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: task.id, kind: 'system', content: `T3 created task plan (${plan.mode}) with ${plan.steps.length} step(s).`, metadata: { plan } });

    // Optionally create clones for parallel fanout
    if (cloneCount > 0) {
      for (const agentId of (plan.requestedAgents || [])) {
        for (let i = 0; i < cloneCount; i++) {
          try {
            const clone = this.registry.createClone(agentId, { maxClonesPerAgent: this.getSettings().maxClonesPerAgent });
            this.audit('t3', 'clone.created', 'agent', clone.id, { parentId: agentId, taskId: task.id });
            this.postMessage({ from_agent_id: 't3', to_agent_id: clone.id, task_id: task.id, kind: 'system', content: `Spawned shadow clone ${clone.name} for task.` });
          } catch (e) {
            // limit reached or invalid; record but don't fail whole task
            this.postMessage({ from_agent_id: 't3', to_agent_id: agentId, task_id: task.id, kind: 'system', content: `Clone not created for ${agentId}: ${e.message}` });
          }
        }
      }
    }

    if (autoRun && !plan.requiresApproval) {
      // fire and forget; status tracked in DB/events
      this.runTask(task.id).catch(err => {
        this.store.updateTask(task.id, { status: 'failed', error_text: String(err.message || err), finished_at: now() });
        this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: task.id, kind: 'report', content: `Task failed: ${err.message}` });
      });
    }
    return this.store.getTask(task.id);
  }

  async approveTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.status !== 'awaiting_approval') throw new Error(`Task is not awaiting approval (status: ${task.status})`);
    this.store.updateTask(taskId, { approved: true, status: 'planning' });
    this.audit('user', 'task.approved', 'task', taskId, {});
    this.postMessage({ from_agent_id: 'user', to_agent_id: 't3', task_id: taskId, kind: 'system', content: 'Task approved by user.' });
    await this.runTask(taskId);
    return this.store.getTask(taskId);
  }

  async runTask(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.status === 'running') return task;
    this.store.updateTask(taskId, { status: 'running', started_at: now(), error_text: null });
    emit('task:update', this.store.getTask(taskId));
    this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'system', content: 'T3 started task execution.' });

    const plan = task.plan || {};
    const steps = Array.isArray(plan.steps) ? plan.steps.map(s => ({ ...s })) : [];
    const outputs = new Map(); // stepId -> output
    const byId = new Map(steps.map(s => [s.id, s]));

    try {
      // Execute steps respecting dependencies; run independent execute steps in parallel.
      const pending = new Set(steps.map(s => s.id));
      while (pending.size > 0) {
        const ready = steps.filter(s => pending.has(s.id) && (s.dependsOn || []).every(d => !pending.has(d) && outputs.has(d)));
        if (ready.length === 0) {
          // circular or blocked
          const blocked = steps.filter(s => pending.has(s.id)).map(s => s.id);
          throw new Error(`Plan blocked (possible dependency cycle): ${blocked.join(', ')}`);
        }
        // split into consolidate and executable
        const execSteps = ready.filter(s => s.kind !== 'consolidate');
        const consolidateSteps = ready.filter(s => s.kind === 'consolidate');

        if (execSteps.length > 0) {
          await Promise.all(execSteps.map(async (step) => {
            const result = await this._executeStep(task, step, outputs);
            outputs.set(step.id, result);
            step.status = result.ok ? 'completed' : 'failed';
            step.result = result;
            pending.delete(step.id);
          }));
        }
        for (const step of consolidateSteps) {
          const result = this._consolidate(task, steps, outputs);
          outputs.set(step.id, result);
          step.status = 'completed';
          step.result = result;
          pending.delete(step.id);
        }
        // persist plan progress
        this.store.updateTask(taskId, { plan: { ...plan, steps } });
        emit('task:update', this.store.getTask(taskId));
      }

      const final = this._finalOutput(steps, outputs);
      this.store.updateTask(taskId, { status: 'completed', result_text: final, finished_at: now(), plan: { ...plan, steps } });
      this._storeTaskMemory(task, final, steps).catch(() => {});
      this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'report', content: `Task completed.\n\n${short(final, 1200)}` });
      this.audit('t3', 'task.completed', 'task', taskId, { steps: steps.length });
      emit('task:update', this.store.getTask(taskId));
      return this.store.getTask(taskId);
    } catch (err) {
      this.store.updateTask(taskId, { status: 'failed', error_text: String(err.message || err), finished_at: now(), plan: { ...plan, steps } });
      this.postMessage({ from_agent_id: 't3', to_agent_id: null, task_id: taskId, kind: 'report', content: `Task failed: ${err.message}` });
      this.audit('t3', 'task.failed', 'task', taskId, { error: String(err.message || err) });
      emit('task:update', this.store.getTask(taskId));
      return this.store.getTask(taskId);
    }
  }

  async _executeStep(task, step, outputs) {
    const agent = this.store.getAgent(step.agentId);
    if (!agent) {
      return { ok: false, status: 'missing_agent', error: `Agent not found: ${step.agentId}`, agentId: step.agentId };
    }
    const adapter = this.registry.adapterFor(agent.id);
    if (!adapter) {
      return { ok: false, status: 'no_adapter', error: `No adapter for agent ${agent.id}`, agentId: agent.id };
    }

    // include dependency context for review steps
    let prompt = step.prompt;
    if (step.dependsOn?.length) {
      const depText = step.dependsOn.map(id => {
        const o = outputs.get(id); return `--- Dependency ${id} (${o?.agentName || o?.agentId || 'unknown'}) ---\n${short(o?.output || o?.error || '(no output)', 6000)}`;
      }).join('\n\n');
      prompt += `\n\nPrevious outputs:\n${depText}`;
    }

    this.postMessage({ from_agent_id: 't3', to_agent_id: agent.id, task_id: task.id, kind: 'handoff', content: `Assigned step ${step.id} (${step.kind}) to ${agent.name}.`, metadata: { stepId: step.id } });
    this.store.updateAgentStatus(agent.id, 'busy');
    emit('agent:update', this.store.getAgent(agent.id));

    const run = this.store.createRun({ task_id: task.id, agent_id: agent.id, status: 'running', prompt: short(prompt, 8000), started_at: now() });
    this.audit('t3', 'run.started', 'task_run', run.id, { taskId: task.id, agentId: agent.id });

    try {
      const result = await adapter.runPrompt(prompt, {
        cwd: task.workspace || this.getSettings().workspaceRoot,
        timeoutMs: this.getSettings().taskTimeoutMs,
        model: agent.model || undefined,
      });
      this.store.updateRun(run.id, {
        status: result.ok ? 'completed' : 'failed',
        output_text: short(result.output || result.stdout || '', 20000),
        error_text: result.error || null,
        exit_code: result.exitCode ?? null,
        finished_at: now(),
      });
      this.store.updateAgentStatus(agent.id, result.status === 'missing' ? 'offline' : 'idle', { last_seen_at: now() });
      emit('agent:update', this.store.getAgent(agent.id));

      const content = result.ok
        ? `Step ${step.id} completed by ${agent.name}.\n\n${short(result.output || '(no output)', 1500)}`
        : `Step ${step.id} failed by ${agent.name}: ${result.error || 'unknown error'}`;
      this.postMessage({ from_agent_id: agent.id, to_agent_id: 't3', task_id: task.id, kind: 'report', content, metadata: { stepId: step.id, ok: result.ok, exitCode: result.exitCode } });

      // write a memory record for meaningful output
      if (result.ok && (result.output || '').trim().length > 40) {
        this._safeCreateMemory({
          category: 'agent_discoveries',
          title: `${agent.name}: ${short(task.objective, 80)}`,
          content: sanitizeForMemory(short(result.output, 4000)),
          tags: [agent.id, agent.type, 'task-output'],
          project: null,
          source_type: 'agent',
          source_id: agent.id,
          confidence: 0.7,
        });
      }

      return { ok: result.ok, status: result.status, output: result.output || result.stdout || '', error: result.error || null, agentId: agent.id, agentName: agent.name, runId: run.id, exitCode: result.exitCode ?? null };
    } catch (err) {
      this.store.updateRun(run.id, { status: 'failed', error_text: String(err.message || err), finished_at: now() });
      this.store.updateAgentStatus(agent.id, 'idle');
      emit('agent:update', this.store.getAgent(agent.id));
      this.postMessage({ from_agent_id: agent.id, to_agent_id: 't3', task_id: task.id, kind: 'report', content: `Step ${step.id} error: ${err.message}` });
      return { ok: false, status: 'error', error: String(err.message || err), agentId: agent.id, agentName: agent.name, runId: run.id };
    }
  }

  _consolidate(task, steps, outputs) {
    const parts = [];
    parts.push(`# T3 Final Result`);
    parts.push(`Objective: ${task.objective}`);
    parts.push('');
    for (const step of steps) {
      if (step.kind === 'consolidate') continue;
      const o = outputs.get(step.id);
      parts.push(`## ${o?.agentName || step.agentId} (${step.kind})`);
      if (!o) { parts.push('_No output._'); parts.push(''); continue; }
      if (o.ok) parts.push(o.output || '_Completed with no textual output._');
      else parts.push(`_Failed_: ${o.error || 'unknown error'}`);
      parts.push('');
    }
    const okCount = [...outputs.values()].filter(o => o && o.ok).length;
    const failCount = [...outputs.values()].filter(o => o && o.ok === false).length;
    parts.push(`---`);
    parts.push(`Summary: ${okCount} step(s) succeeded, ${failCount} failed. Orchestrated by T3.`);
    return { ok: failCount === 0, status: 'consolidated', output: parts.join('\n'), agentId: 't3', agentName: 'T3' };
  }

  _finalOutput(steps, outputs) {
    // prefer consolidate step output
    for (const step of [...steps].reverse()) {
      if (step.kind === 'consolidate') {
        const o = outputs.get(step.id);
        if (o?.output) return o.output;
      }
    }
    return [...outputs.values()].map(o => o?.output || o?.error || '').filter(Boolean).join('\n\n');
  }

  _safeCreateMemory(data) {
    try { return this.store.createMemory(data); }
    catch (e) {
      this.audit('t3', 'memory.rejected', 'memory', null, { reason: e.message, title: data.title });
      return null;
    }
  }

  async _storeTaskMemory(task, final, steps) {
    const summary = sanitizeForMemory(short(final, 2000));
    this._safeCreateMemory({
      category: 'execution_summaries',
      title: `Task: ${short(task.objective, 100)}`,
      content: `Objective: ${task.objective}\nStatus: completed\nSteps: ${steps.length}\n\nResult summary:\n${summary}`,
      tags: ['task', 'summary', 't3'],
      project: null,
      source_type: 't3',
      source_id: task.id,
      confidence: 0.85,
    });
  }
}

import type {Agent, CyberEvent, Decision, Approval, Plugin, Intent} from './types.js';
import {createEvent, hashEvent, makeDNA} from './dna.js';
import {approvalEffect, assertLiveExecutionDisabled, isPaperExecution} from './execution-policy.js';

const FORBIDDEN_PAYLOAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function asPayload(value: object): Record<string, unknown> {
  if (Array.isArray(value)) throw new Error('invalid_payload');
  // Null prototype plus defineProperty: assigning a "__proto__" key must not
  // change the object's prototype. Those keys are rejected so they also cannot
  // ride along outside the sealed own-property hash.
  const payload = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key)) throw new Error('invalid_payload');
    Object.defineProperty(payload, key, {
      value: (value as Record<string, unknown>)[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return payload;
}

export class StarshipRuntime {
  readonly agents = new Map<string, Agent>();
  readonly events: CyberEvent[] = [];
  readonly approvals = new Map<string, Approval>();
  readonly plugins = new Map<string, Plugin>();

  register(agent: Agent) {
    this.agents.set(agent.id, agent);
  }

  registerPlugin(p: Plugin) {
    this.plugins.set(p.id, p);
  }

  ingest(
    source: string,
    subject: string,
    intent: Intent,
    action: string,
    payload: object,
    authority: 1 | 2 | 3 | 4 | 5,
    capabilities: string[],
    policyDomain = 'GENERAL',
    approvalReason?: string,
  ) {
    const body = asPayload(payload);
    if (intent === 'EXECUTE') {
      assertLiveExecutionDisabled();
      if (!isPaperExecution(body)) {
        this.ingest(source, subject, 'OBSERVE', 'LIVE_EXECUTION_REFUSED', {
          refusedAction: action,
          reason: 'live_execution_disabled',
          liveExecutionEnabled: false,
        }, 2, ['AUDIT'], policyDomain);
        throw new Error('live_execution_disabled');
      }
    }
    // Authority must not clear human approval. Passing `authority >= 3` here
    // auto-approved every EXECUTE from level 1–2 proposers, so those intents
    // never entered the PENDING queue.
    const dna = makeDNA(source, authority, capabilities, policyDomain, true);
    const parentId = this.events.at(-1)?.id ?? null;
    const e = createEvent(source, subject, intent, action, body, dna, parentId);
    const decision = this.guard(e);
    e.decision = decision;
    this.events.push(e);
    if (decision === 'ESCALATE' || decision === 'UNKNOWN') {
      const a: Approval = {
        id: `APR-${e.id}`,
        eventId: e.id,
        requestedBy: source,
        reason: approvalReason ?? `Governance required for ${action}`,
        status: 'PENDING',
        createdAt: e.ts,
      };
      this.approvals.set(a.id, a);
    }
    return e;
  }

  guard(e: CyberEvent): Decision {
    if (e.intent === 'OBSERVE' || e.intent === 'LEARN') return 'APPROVED';
    if (e.intent === 'CREATE' && e.dna.authority < 4) return 'APPROVED';
    if (e.intent === 'COMMUNICATE' && e.dna.authority < 4) return 'ESCALATE';
    // CONTROL and EXECUTE always wait for an operator. A false
    // humanApprovalRequired flag is not a bypass.
    if (e.intent === 'CONTROL' || e.intent === 'EXECUTE') return 'ESCALATE';
    return 'UNKNOWN';
  }

  decide(id: string, status: 'APPROVED' | 'DENIED' | 'ESCALATED', operator: string) {
    const a = this.approvals.get(id);
    if (!a) throw new Error('approval_not_found');
    const e = this.events.find(x => x.id === a.eventId);
    if (status === 'APPROVED' && e?.intent === 'EXECUTE') {
      approvalEffect();
      if (!isPaperExecution(e.payload)) throw new Error('live_execution_disabled');
    }
    a.status = status;
    a.decidedAt = new Date().toISOString();
    a.decidedBy = operator;
    if (e) e.decision = status === 'ESCALATED' ? 'ESCALATE' : status;
    return a;
  }

  verify(e: CyberEvent) {
    // `decision` is stamped after the envelope is sealed.
    const {hash, decision, ...body} = e;
    void decision;
    return hash === hashEvent(body);
  }

  heartbeat(agentId: string) {
    const a = this.agents.get(agentId);
    if (!a) throw new Error('agent_not_found');
    a.heartbeat = new Date().toISOString();
    a.health = 'HEALTHY';
    return a;
  }

  snapshot() {
    return {
      agents: [...this.agents.values()],
      events: this.events.slice(-100),
      pendingApprovals: [...this.approvals.values()].filter(a => a.status === 'PENDING'),
      plugins: [...this.plugins.values()],
    };
  }
}

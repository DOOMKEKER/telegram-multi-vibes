import { buildQueuedAgentPrompt, type AgentInboundItem } from './agent-batch'
import { mergeRecoveredTurns, type RecoverableTurn, type TurnRecoveryStore } from './turn-recovery'

/**
 * Jobs the daemon hands to its per-topic TopicTurnQueue: how a batch that
 * arrived while the topic was busy folds into the waiting one, what the agent
 * is told after "⏭ Прервать и ответить", and the restart recovery plan.
 */

/** One interactive turn: a fresh batch, the messages that waited behind a
 *  running turn, or a turn recovered after a restart. */
export type TopicJob = {
  /** Journal entry; its prompt is what the agent receives. */
  turn: RecoverableTurn
  items: AgentInboundItem[]
  shouldRenameTopic: boolean
  recovered: boolean
  /** A recovered turn's own request, kept ahead of anything merged into it. */
  lead?: string
  /** Queue status messages left by the previous process (recovered jobs). */
  staleStatusMessageIds?: number[]
}

export function enqueueTopicJob(waiting: TopicJob | undefined, arrived: TopicJob): TopicJob {
  const base = waiting ?? arrived
  const items = [...(waiting?.items ?? []), ...arrived.items]
  // Recovered jobs are submitted before polling starts, so they do not wait
  // in practice; if one ever merges, its request stays first, exactly once.
  const lead = waiting?.lead ?? arrived.lead
  const prompt = [lead, items.length ? buildQueuedAgentPrompt(items) : undefined].filter(Boolean).join('\n\n')
  const replyTo = arrived.turn.replyTo ?? waiting?.turn.replyTo
  const stale = [...(waiting?.staleStatusMessageIds ?? []), ...(arrived.staleStatusMessageIds ?? [])]
  return {
    turn: {
      ...base.turn,
      ...(replyTo != null ? { replyTo } : {}),
      prompt,
      titleSource: [waiting?.turn.titleSource, arrived.turn.titleSource].filter(Boolean).join('\n'),
      requestTopicTitle: !!waiting?.turn.requestTopicTitle || arrived.turn.requestTopicTitle,
    },
    items,
    shouldRenameTopic: !!waiting?.shouldRenameTopic || arrived.shouldRenameTopic,
    recovered: !!waiting?.recovered || arrived.recovered,
    ...(lead ? { lead } : {}),
    ...(stale.length ? { staleStatusMessageIds: stale } : {}),
  }
}

export const INTERRUPTED_NOTE =
  'The user pressed "Прервать и ответить": your previous turn was stopped before it ' +
  'finished, so its work may be incomplete. Answer the messages below.'

/** The journal entry and prompt a job starts with. */
export function startedTurn(job: TopicJob, afterInterrupt: boolean): RecoverableTurn {
  return afterInterrupt
    ? { ...job.turn, prompt: `${INTERRUPTED_NOTE}\n\n${job.turn.prompt}` }
    : job.turn
}

export type RecoveryPlan = {
  /** One job per topic, to submit before polling starts. */
  jobs: TopicJob[]
  /** Topics whose turn already failed to recover `maxRecoveries` times. */
  givenUp: { turn: RecoverableTurn; staleStatusMessageIds: number[] }[]
}

/** Rewrite the journal so every topic has ONE entry — the interrupted turn
 *  plus the messages that waited behind it — and return what to resume.
 *  The merged entry replaces the old ones in one write, so finishing that one
 *  turn leaves nothing behind for a second reply after the next restart. */
export function planRecovery(store: TurnRecoveryStore, maxRecoveries = 3): RecoveryPlan {
  const plan: RecoveryPlan = { jobs: [], givenUp: [] }
  for (const { turn, replaces, staleStatusMessageIds } of mergeRecoveredTurns(store.list())) {
    if (replaces.length) store.replace(replaces, turn)
    if (turn.recoveryCount >= maxRecoveries) {
      store.remove(turn.id)
      plan.givenUp.push({ turn, staleStatusMessageIds })
      continue
    }
    const recovered = store.incrementRecovery(turn.id)
    if (!recovered) continue
    plan.jobs.push({
      turn: recovered,
      items: [],
      shouldRenameTopic: false,
      recovered: true,
      lead: recovered.prompt,
      staleStatusMessageIds,
    })
  }
  return plan
}

import type { z } from 'zod';
import { localOwnerRunProject, type Caller } from './agents.js';
import { getConfig } from './config.js';
import { RequestError } from './control-reads.js';
import { projectWorkspace } from './projects.js';
import {
  ackBrokerReports,
  listBrokerWorkers,
  messageBrokerWorkers,
  offerBrokerReports,
  parseStrictQueryParams,
  resumeQueuedBrokerWorker,
  spawnBrokerWorkers,
  workerAckSchema,
  workerMessageSchema,
  workerResumeQueuedSchema,
  workerRunFieldSchema,
  workerSpawnSchema,
  workerUuidSchema
} from './worker-broker-ops.js';

const routePattern = /^\/v1\/workers\/([0-9a-f-]{36})(?:\/(spawn|message|resume-queued|reports|ack))?$/;
const requestError = (status: number, code: string) => new RequestError(status, code);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RequestError(400, 'invalid_body');
  return result.data;
}

function callerFor(route: string): { caller: Caller; action: string | undefined } | null {
  const match = routePattern.exec(route);
  if (!match) return null;
  return { caller: { localOwnerId: parse(workerUuidSchema, match[1]), setupProfileId: getConfig().tunnel.profileId ?? 'default' }, action: match[2] };
}

function enabled(): void {
  const config = getConfig();
  if (!config.controlApi.enabled || !config.controlApi.allowActions) throw new RequestError(403, 'actions_disabled');
  if (!config.multiAgent.enabled) throw new RequestError(403, 'workers_disabled');
}

/** Reads are owner-scoped broker projections, including parked history. Reports need explicit receipts. */
export async function serveWorkerRead(route: string, params: URLSearchParams): Promise<unknown | undefined> {
  const selected = callerFor(route);
  if (!selected || (selected.action !== undefined && selected.action !== 'reports')) return undefined;
  enabled();
  const query = parseStrictQueryParams(params, workerRunFieldSchema);
  if (!query.ok) throw new RequestError(400, 'invalid_query');
  const caller = { ...selected.caller, ...query.data };
  if (!selected.action) return listBrokerWorkers(caller, enabled, { includeWorkerMeta: false });
  return offerBrokerReports(caller);
}

export async function serveWorkerAction(method: string, route: string, raw: unknown, authorize: () => void) {
  const selected = callerFor(route);
  if (method !== 'POST' || !selected || !['spawn', 'message', 'resume-queued', 'ack'].includes(selected.action ?? '')) return undefined;
  enabled();
  const authorizeCurrent = () => {
    authorize();
    enabled();
    if ((getConfig().tunnel.profileId ?? 'default') !== selected.caller.setupProfileId) throw new RequestError(409, 'connection_profile_changed');
  };
  authorizeCurrent();
  if (selected.action === 'spawn') {
    const body = parse(workerSpawnSchema, raw);
    const caller = { ...selected.caller, runId: body.runId };
    const rootsSnapshot = JSON.stringify(getConfig().roots);
    if (body.projectId) await projectWorkspace(body.projectId);
    const existingRunProj = localOwnerRunProject(caller);
    const effectiveProjectId = existingRunProj.exists ? (existingRunProj.projectId ?? undefined) : body.projectId;
    const spawned = await spawnBrokerWorkers({
      caller, projectId: effectiveProjectId, context: body.context, workers: body.workers,
      assertCurrent: authorizeCurrent, includeWorkerMeta: false, makeError: requestError, rootsSnapshot
    });
    return { status: 202, body: spawned };
  }
  if (selected.action === 'message') {
    const body = parse(workerMessageSchema, raw);
    return { status: 202, body: await messageBrokerWorkers({ ...selected.caller, runId: body.runId }, body.messages, authorizeCurrent) };
  }
  if (selected.action === 'resume-queued') {
    const body = parse(workerResumeQueuedSchema, raw);
    return { status: 202, body: await resumeQueuedBrokerWorker({ ...selected.caller, runId: body.runId }, body.workerId, authorizeCurrent, requestError) };
  }
  const body = parse(workerAckSchema, raw);
  return { status: 200, body: await ackBrokerReports({ ...selected.caller, runId: body.runId }, body.messageIds, authorizeCurrent, requestError) };
}

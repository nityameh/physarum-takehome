import {
  CapturingLogger,
  FakeFanOut,
  FakeGitHub,
  FakeRepoTools,
  InMemoryBodyStore,
  InMemoryEventStore,
  InMemoryMemoryStore,
  InMemoryTaskStore,
  ManualClock,
  ScriptedCodingModel,
  SeqIds,
} from '../src/fakes';
import type { AgentConfig, PipelineDeps, SubmitRequest } from '../src/pipeline';
import type { Model } from '../src/ports';
import type { ReplayDeps } from '../src/replay';

export const USER = 'user-priya';
export const REPO = 'acme/payments-api';
/** 3:10 pm IST on 8 Dec 2026, in UTC. */
export const RUN_AT = '2026-12-08T09:40:00.000Z';
export const STALE_MEMORY = "The service's API base path is /v1.";

export const SYSTEM_PROMPT = 'You are a background coding agent. Read the code before you change it. Open a pull request when done.';

export const CONFIG: AgentConfig = {
  modelId: 'global.anthropic.claude-opus-5-5',
  systemPrompt: SYSTEM_PROMPT,
  promptLabel: 'system_prompt_v1',
  toolSchemas: [
    { name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'write_file', description: 'Write a file', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
  ],
  maxTurns: 6,
  build: { agent_image_digest: 'sha256:7f3a9c2e1b4d5f60718293a4b5c6d7e8f9012345', git_sha: '681770d5' },
};

export const REQUEST: SubmitRequest = { user_id: USER, repo: REPO, description: 'Add a health-check endpoint under the API base path.' };

export interface World {
  events: InMemoryEventStore;
  bodies: InMemoryBodyStore;
  tasks: InMemoryTaskStore;
  memory: InMemoryMemoryStore;
  clock: ManualClock;
  ids: SeqIds;
  logger: CapturingLogger;
  github: FakeGitHub;
  fanout: FakeFanOut;
  repoTools: FakeRepoTools;
  model: Model;
  deps: PipelineDeps;
  staleMemoryId: string;
  replayDeps(model?: Model): ReplayDeps;
}

/** A repo whose code says /v2, and a memory record from an older task that still says /v1. */
export function makeWorld(opts: { model?: Model; withStaleMemory?: boolean; config?: Partial<AgentConfig> } = {}): World {
  const clock = ManualClock.at(RUN_AT);
  const events = new InMemoryEventStore();
  const bodies = new InMemoryBodyStore();
  const tasks = new InMemoryTaskStore();
  const memory = new InMemoryMemoryStore(clock);
  const ids = new SeqIds();
  const logger = new CapturingLogger();
  const github = new FakeGitHub();
  const fanout = new FakeFanOut();
  const repoTools = new FakeRepoTools(new Map([['src/config.ts', "export const API_BASE = '/v2';"]]));
  const model = opts.model ?? new ScriptedCodingModel();
  const staleMemoryId = opts.withStaleMemory === false ? '' : memory.seed(`repo:${REPO}`, STALE_MEMORY, 'task-0412', '2026-06-01T08:00:00.000Z');

  const deps: PipelineDeps = {
    events, bodies, tasks, clock, ids, logger, memory, model,
    tools: repoTools, github, fanout,
    config: { ...CONFIG, ...opts.config },
  };
  return {
    events, bodies, tasks, memory, clock, ids, logger, github, fanout, repoTools, model, deps, staleMemoryId,
    replayDeps: (m?: Model) => ({ events, bodies, clock, ids, logger, model: m ?? model }),
  };
}

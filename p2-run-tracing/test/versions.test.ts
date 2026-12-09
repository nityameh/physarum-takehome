import { runTask } from '../src/pipeline';
import { contentPromptVersion, labelPromptVersion, toolSchemaVersion } from '../src/versions';
import { CONFIG, makeWorld, REQUEST, SYSTEM_PROMPT } from './helpers';

describe('versions are hashes of content, not names', () => {
  const edited = SYSTEM_PROMPT.replace('Read the code', 'Skim the code');

  test("ABCA today: editing the prompt text leaves prompt_version unchanged (it hashes the label 'system_prompt_v1')", () => {
    // How orchestrator.ts:650-651 derives the version for a run: the label goes in, the prompt text does not.
    const abcaVersionFor = (_promptText: string): string => labelPromptVersion('system_prompt_v1');
    expect(abcaVersionFor(edited)).toBe(abcaVersionFor(SYSTEM_PROMPT));
    expect(contentPromptVersion(edited)).not.toBe(contentPromptVersion(SYSTEM_PROMPT));
  });

  test('the fix: one changed character changes prompt_version', () => {
    const oneChar = SYSTEM_PROMPT.replace('agent.', 'agent!');
    expect(contentPromptVersion(oneChar)).not.toBe(contentPromptVersion(SYSTEM_PROMPT));
    expect(contentPromptVersion(SYSTEM_PROMPT)).toHaveLength(12); // same length as ABCA's
  });

  test('two runs with different prompts are told apart on the task row; ABCA would show the same version', async () => {
    const a = makeWorld();
    const b = makeWorld({ config: { systemPrompt: edited } });
    const ta = await a.tasks.get((await runTask(a.deps, REQUEST)).task_id);
    const tb = await b.tasks.get((await runTask(b.deps, REQUEST)).task_id);

    expect(ta!.prompt_version).not.toBe(tb!.prompt_version);
    expect(ta!.prompt_version_label).toBe(tb!.prompt_version_label);
  });

  test('the task row records the model id, agent image and git SHA (ABCA saves none of these)', async () => {
    const w = makeWorld();
    const task = await w.tasks.get((await runTask(w.deps, REQUEST)).task_id);
    expect(task).toMatchObject({
      model_id: CONFIG.modelId,
      agent_image_digest: CONFIG.build.agent_image_digest,
      git_sha: CONFIG.build.git_sha,
    });
  });

  test('the tool-list version ignores order but not content', () => {
    const tools = CONFIG.toolSchemas;
    expect(toolSchemaVersion([...tools].reverse())).toBe(toolSchemaVersion(tools));
    const changed = tools.map((t) => (t.name === 'read_file' ? { ...t, description: 'Read any file, including secrets' } : t));
    expect(toolSchemaVersion(changed)).not.toBe(toolSchemaVersion(tools));
  });
});

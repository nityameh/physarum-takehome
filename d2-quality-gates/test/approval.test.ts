import { agentSignals } from '../src/agent-pr';
import { findLabelApproval } from '../src/approval';
import { config, labeled, pr, unlabeled } from './helpers';

const LABEL = 'guardrails-approved';
const APPROVERS = ['nityameh'];

describe('agentSignals', () => {
  test('an ABCA branch (bgagent/{taskId}/{slug}) marks an agent PR', () => {
    expect(agentSignals(pr({ author: 'someone' }), config.agent)).toEqual(['branch starts with "bgagent/"']);
  });
  test('an agent label or agent author also counts', () => {
    const signals = agentSignals(pr({ headRef: 'feat/x', labels: ['agent'] }), config.agent);
    expect(signals).toEqual(['label "agent"', 'author "abca-agent[bot]"']);
  });
  test('a human PR has no signals', () => {
    expect(agentSignals(pr({ headRef: 'feat/x', author: 'nityameh' }), config.agent)).toEqual([]);
  });
});

describe('findLabelApproval', () => {
  test('an approver adding the label is a valid approval', () => {
    const result = findLabelApproval(pr({ labels: [LABEL] }), [labeled(LABEL, 'nityameh')], LABEL, APPROVERS);
    expect(result).toEqual({ valid: true, by: 'nityameh', at: '2026-12-09T10:00:00Z' });
  });

  test('a label added by someone who is not an approver does not count', () => {
    const result = findLabelApproval(pr({ labels: [LABEL] }), [labeled(LABEL, 'random-dev')], LABEL, APPROVERS);
    expect(result).toMatchObject({ valid: false, reason: expect.stringContaining('not an approver') });
  });

  test('the PR author cannot approve their own change, even if they are an approver', () => {
    const result = findLabelApproval(pr({ author: 'nityameh', labels: [LABEL] }), [labeled(LABEL, 'nityameh')], LABEL, APPROVERS);
    expect(result).toMatchObject({ valid: false, reason: expect.stringContaining("PR's own author") });
  });

  test('a push after the approval makes it stale', () => {
    const result = findLabelApproval(pr({ action: 'synchronize', labels: [LABEL] }), [labeled(LABEL, 'nityameh')], LABEL, APPROVERS);
    expect(result).toMatchObject({ valid: false, reason: expect.stringContaining('before the latest push') });
  });

  test('the latest event wins: an approver re-adding the label after an outsider did counts', () => {
    const events = [labeled(LABEL, 'random-dev', '2026-12-09T09:00:00Z'), unlabeled(LABEL, 'nityameh', '2026-12-09T09:30:00Z'), labeled(LABEL, 'nityameh', '2026-12-09T10:00:00Z')];
    expect(findLabelApproval(pr({ labels: [LABEL] }), events, LABEL, APPROVERS)).toMatchObject({ valid: true, by: 'nityameh' });
  });

  test('an outsider re-adding the label after the approver removed it does not count', () => {
    const events = [labeled(LABEL, 'nityameh', '2026-12-09T09:00:00Z'), unlabeled(LABEL, 'nityameh', '2026-12-09T09:30:00Z'), labeled(LABEL, 'random-dev', '2026-12-09T10:00:00Z')];
    expect(findLabelApproval(pr({ labels: [LABEL] }), events, LABEL, APPROVERS)).toMatchObject({ valid: false });
  });

  test('no label, no approval, whatever the history says', () => {
    expect(findLabelApproval(pr(), [labeled(LABEL, 'nityameh')], LABEL, APPROVERS)).toMatchObject({ valid: false, reason: 'no "guardrails-approved" label' });
  });

  test('a label with no history (cannot tell who added it) is not an approval', () => {
    expect(findLabelApproval(pr({ labels: [LABEL] }), [], LABEL, APPROVERS)).toMatchObject({ valid: false });
  });
});

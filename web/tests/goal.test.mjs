import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSource, commandStyle, groupCommands } from '../src/domain/commands.ts';
import { deriveGoals, formatClock, goalElapsed, openGoal } from '../src/domain/goal.ts';

let seq = 0;
const at = s => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const ev = (kind, fields = {}) => ({ seq: ++seq, kind, createdAt: at(seq * 10), ...fields });
const user = text => ev('user', { text });
const reply = (text, args) => ev('assistant', { text, payload: { local_command: { command: 'goal', args } } });
const activeGoal = value => ev('status', { text: 'active_goal', payload: { type: 'system', subtype: 'active_goal', value } });
const notice = content => ev('status', { text: 'informational', payload: { type: 'system', subtype: 'informational', content } });

test('menu groups by source while unfiltered and stays ranked once typed', () => {
  const list = [
    { name: 'review' }, { name: 'help', source: 'web' }, { name: 'commit-commands:commit' }, { name: 'tdd', source: 'skill' }, { name: 'status', source: 'web' },
  ];
  const grouped = groupCommands(list, '');
  assert.deepEqual(grouped.map(g => g.command.name), ['help', 'status', 'review', 'tdd', 'commit-commands:commit']);
  assert.deepEqual(grouped.map(g => g.section), ['web', undefined, 'claude', 'skill', 'plugin']);
  assert.deepEqual(groupCommands(list, 're').map(g => g.command.name), list.map(c => c.name));
  assert.ok(groupCommands(list, 're').every(g => g.section === undefined));
  assert.equal(commandSource({ name: 'x:y' }), 'plugin');
  // One source only: no headings.
  assert.ok(groupCommands([{ name: 'a', source: 'web' }, { name: 'b', source: 'web' }], '').every(g => g.section === undefined));
});

test('special commands get their own style', () => {
  assert.equal(commandStyle('/goal').tone, 'goal');
  assert.equal(commandStyle('compact').icon, 'compact');
  assert.equal(commandStyle('clear').tone, 'reset');
  assert.equal(commandStyle('tdd', 'skill').icon, 'skill');
  assert.equal(commandStyle('a:b').icon, 'plugin');
  assert.equal(commandStyle('whatever').icon, 'slash');
});

test('a goal runs from /goal until a check finds it met', () => {
  const start = user('/goal tests pass');
  const goals = deriveGoals([
    start, reply('Goal set: tests pass', 'tests pass'),
    activeGoal({ condition: 'tests pass', iterations: 1, last_reason: '2 tests still fail' }),
    activeGoal({ condition: 'tests pass', iterations: 2, last_reason: '1 test still fails' }),
  ]);
  assert.equal(goals.length, 1);
  const goal = openGoal(goals);
  assert.ok(goal);
  assert.equal(goal.seq, start.seq);
  assert.equal(goal.status, 'active');
  assert.equal(goal.checks, 2);
  assert.equal(goal.lastReason, '1 test still fails');
  const done = activeGoal(null);
  const ended = deriveGoals([start, activeGoal({ iterations: 1 }), done]);
  assert.equal(ended[0].status, 'met');
  assert.equal(ended[0].endedAt, done.createdAt);
  assert.equal(openGoal(ended), undefined);
  assert.equal(goalElapsed(ended[0], 0), Date.parse(done.createdAt) - Date.parse(start.createdAt));
});

test('/goal clear clears; a null status after it is not "met"', () => {
  const goals = deriveGoals([user('/goal ship it'), user('/goal clear'), activeGoal(null)]);
  assert.equal(goals[0].status, 'cleared');
  const later = deriveGoals([user('/goal a'), user('/goal clear'), activeGoal(null), user('/goal b'), activeGoal(null)]);
  assert.deepEqual(later.map(g => g.status), ['cleared', 'met']);
});

test('a goal pauses on a notice and resumes on the next message', () => {
  const goals = deriveGoals([
    user('/goal tests pass'),
    notice('Goal paused — the request was rate limited — send a message to continue'),
  ]);
  assert.equal(goals[0].status, 'paused');
  assert.equal(goals[0].note, 'the request was rate limited');
  assert.ok(goals[0].pausedAt);
  assert.equal(deriveGoals([user('/goal x'), notice('Goal paused — a hook ended the turn'), user('continue')])[0].status, 'active');
});

test('an error notice clears the goal; a refused condition fails it', () => {
  const cleared = deriveGoals([user('/goal x'), notice('Goal cleared after an unrecoverable error (authentication failed): "x". Run /goal again to continue.')]);
  assert.equal(cleared[0].status, 'cleared');
  assert.match(cleared[0].note, /authentication failed/);
  const refused = deriveGoals([user('/goal x'), reply('Plan mode is active, so a goal cannot be set yet.', 'x')]);
  assert.equal(refused[0].status, 'failed');
  assert.match(refused[0].note, /Plan mode/);
});

test('a new /goal replaces the open one; status queries change nothing', () => {
  const goals = deriveGoals([user('/goal a'), user('/goal'), user('/goal status'), user('/goal b')]);
  assert.deepEqual(goals.map(g => [g.objective, g.status]), [['a', 'cleared'], ['b', 'active']]);
});

test('a goal first seen through its status still shows', () => {
  const goals = deriveGoals([activeGoal({ condition: 'docs updated', iterations: 3 })]);
  assert.equal(goals[0].objective, 'docs updated');
  assert.equal(goals[0].checks, 3);
});

test('subagent events never touch the goal', () => {
  const goals = deriveGoals([user('/goal x'), ev('status', { payload: { subtype: 'active_goal', value: null, parent_tool_use_id: 'toolu_1' } })]);
  assert.equal(goals[0].status, 'active');
});

test('clock format', () => {
  assert.equal(formatClock(42_000), '0:42');
  assert.equal(formatClock(723_000), '12:03');
  assert.equal(formatClock(3_729_000), '1:02:09');
});

test('an active goal in an idle session shows as paused', async () => {
  const { effectiveGoal } = await import('../src/domain/goal.ts');
  const [goal] = deriveGoals([user('/goal x')]);
  assert.equal(effectiveGoal(goal, true, 'idle').status, 'active');
  const idle = effectiveGoal(goal, false, 'idle');
  assert.equal(idle.status, 'paused');
  assert.equal(idle.note, 'idle');
  assert.equal(goal.status, 'active', 'the derived goal is not changed');
});

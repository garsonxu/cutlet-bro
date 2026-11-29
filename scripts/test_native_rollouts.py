"""Native thread discovery never invents process liveness or Claude transcripts."""
import json
import os
from pathlib import Path
import time

import pytest
import native_rollouts as nr
import codex_source as cx
import session_state as ss

SID = "01a10000-0000-4000-8000-000000000001"
OTHER = "01a10000-0000-4000-8000-000000000002"
STAMP = "2026-11-18T12:00:00Z"


def row(kind, **payload):
    return dict(type="event_msg", timestamp=STAMP, payload=dict(type=kind, **payload))


def rollout(*events, sid=SID, meta=None):
    root = Path(os.environ["CODEX_HOME"])
    path = root / "sessions/2026/11/18" / f"rollout-2026-11-18-{sid}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    metadata = dict(id=sid, cwd="/project", timestamp=STAMP, **(meta or {}))
    path.write_text("".join(json.dumps(r) + "\n" for r in [dict(type="session_meta", payload=metadata), *events]))
    return path


@pytest.fixture(autouse=True)
def isolated_pipeline(tmp_path, monkeypatch):
    monkeypatch.setenv("CUTLET_CODEX_STATE_DIR", str(tmp_path / "states"))
    monkeypatch.setenv("CUTLET_CODEX_RUNS_DIR", str(tmp_path / "runs"))


def test_native_thread_identity_title_and_unknown_liveness():
    path = rollout(row("user_message", message="核验已有任务"), row("task_started"))
    (Path(os.environ["CODEX_HOME"]) / "session_index.jsonl").write_text(
        json.dumps(dict(id=SID, thread_name="原生编排线程")) + "\n")
    before = path.read_bytes()
    info, = cx.codex_infos()
    assert (info.session_id, info.cwd, info.title, info.source) == (SID, "/project", "原生编排线程", "codex")
    assert info.state == ss.UNKNOWN and info.pid == 0
    assert info.cost_usd is None and info.own_cost_usd is None
    assert info.first_prompt == "核验已有任务" and path.read_bytes() == before


@pytest.mark.parametrize("events,state", [
    ([row("task_complete")], ss.TAKEOVER),
    ([row("turn_aborted")], ss.INTERRUPTED),
    ([row("task_complete"), row("task_started")], ss.UNKNOWN),
    ([row("task_complete"), row("user_message", message="下一轮")], ss.UNKNOWN),
    ([row("agent_message", message="中间进展")], ss.UNKNOWN),
])
def test_only_explicit_terminal_events_establish_status(events, state):
    rollout(*events)
    assert cx.codex_infos()[0].state == state


def test_fork_keeps_first_identity_and_ignores_inherited_terminal():
    old = row("task_complete")
    old["timestamp"] = "2026-11-18T11:00:00Z"
    rollout(dict(type="session_meta", payload=dict(id=OTHER, cwd="/parent")), old,
            meta=dict(forked_from_id=OTHER))
    fact, = nr.native_facts()
    assert fact["id"] == SID and fact["cwd"] == "/project" and fact["last_role"] == ""


def test_bad_identity_and_partial_json_are_not_other_threads():
    path = rollout(row("task_complete"))
    data = path.read_text().replace(SID, OTHER)
    path.write_text(data)
    assert nr.native_facts() == []
    path.write_text('{"type":"session_meta"')
    assert nr.native_facts() == []


def test_tail_cap_cannot_reuse_old_terminal():
    path = rollout(row("task_complete"))
    with path.open("a") as stream:
        stream.write(json.dumps(row("agent_message", message="x" * (nr.READ_LIMIT * 2))) + "\n")
    assert cx.codex_infos()[0].state == ss.UNKNOWN


def test_incomplete_new_record_cannot_reuse_previous_terminal():
    path = rollout(row("task_complete"))
    with path.open("a") as stream:
        stream.write('{"type":"event_msg","payload":{"type":"task_started"')
    assert cx.codex_infos()[0].state == ss.UNKNOWN


def test_window_and_pipeline_collision(tmp_path):
    path = rollout(row("task_complete"))
    now = time.time()
    os.utime(path, (now - 5000, now - 5000))
    assert nr.native_facts(now=now, window_min=30) == []
    assert len(nr.native_facts(now=now, window_min=0)) == 1
    os.utime(path, (now, now))
    root = Path(os.environ["CUTLET_CODEX_STATE_DIR"])
    root.mkdir()
    (root / f"{SID}.json").write_text(json.dumps(dict(engine="codex", title="原有派单", status="done")))
    info, = cx.codex_infos()
    assert info.title == "原有派单"


def test_native_owner_enters_existing_orchestration_derivation(tmp_path, monkeypatch):
    rollout(row("task_started"))
    root = tmp_path / "work"
    (root / "handoffs").mkdir(parents=True)
    (root / "plans").mkdir()
    (root / "handoffs/claims.jsonl").write_text(json.dumps(dict(
        session=SID, work="编排会话", harness="codex", ts=STAMP)) + "\n")
    infos = cx.codex_infos()
    derived = ss.derive_work(infos, str(root))
    assert derived["orch_chain"] == [SID]
    assert infos[0].work_item == "编排会话"


def test_native_parent_metadata_reaches_graph_without_relay_or_liveness():
    rollout(row('task_complete'), sid=OTHER)
    rollout(row('task_started'), meta=dict(parent_thread_id=OTHER, thread_source='subagent',
            source={'subagent': {'thread_spawn': {'parent_thread_id': OTHER, 'depth': 1}}}))
    rows = cx.codex_infos()
    ss.derive_chains(rows)
    by = {r.session_id: r for r in rows}
    child, parent = by[SID], by[OTHER]
    assert child.branch_of == child.chain_parent == OTHER
    assert child.chain_id == '' and not parent.handed_off
    assert child.state == ss.UNKNOWN and not child.live and child.pid == 0
    assert child.native_origin['kind'] == 'subagent'
    assert child.cost_usd is None and child.own_cost_usd is None


def test_nested_only_parent_and_fork_only_are_distinct():
    rollout(row('task_complete'), sid=OTHER)
    path = rollout(meta=dict(source={'subagent': {'thread_spawn': {'parent_thread_id': OTHER}}}))
    rows = cx.codex_infos(); ss.derive_chains(rows)
    assert next(r for r in rows if r.session_id == SID).branch_of == OTHER
    path.unlink()
    rollout(meta=dict(forked_from_id=OTHER, thread_source='vscode'))
    rows = cx.codex_infos(); ss.derive_chains(rows)
    child = next(r for r in rows if r.session_id == SID)
    assert child.native_origin['kind'] == 'fork' and not child.chain_parent


@pytest.mark.parametrize('meta,reason', [
    ({'parent_thread_id': 123, 'thread_source': 'subagent'}, 'invalid_parent'),
    ({'thread_source': 'subagent', 'source': {'subagent': {'thread_spawn': {'parent_thread_id': []}}}}, 'invalid_parent'),
    ({'parent_thread_id': OTHER, 'source': {'subagent': {'thread_spawn': {'parent_thread_id': 'different-parent'}}}}, 'conflicting_parent'),
    ({'thread_source': 'subagent'}, 'missing_parent'),
])
def test_invalid_or_conflicting_native_parent_is_unknown(meta, reason):
    rollout(sid=OTHER)
    rollout(meta=meta)
    rows = cx.codex_infos(); ss.derive_chains(rows)
    child = next(r for r in rows if r.session_id == SID)
    assert not child.chain_parent and reason in child.native_parent_reason


def _origin(sid, parent='', *, env='one', kind='subagent', managed=False):
    def ref(i):
        return {'harness': 'codex', 'id': i, 'env': env,
                'source': {'ref': 'fixture/session_meta', 'adapter_version': None, 'observed_at': None}}
    return dict(id=sid, parent_id=parent, kind=kind, scope='fixture-collection',
                session_ref=ref(sid), parent_ref=ref(parent) if parent else None,
                reason='', managed=managed)


def _info(sid, origin, **kw):
    from session_source import info_from_facts
    return info_from_facts(dict(id=sid, native_origin=origin, **kw), time.time())


def test_scoped_native_parent_aliases_missing_cross_environment_and_cycles():
    parent = _info('logical-parent', _origin(OTHER, kind='session', managed=True))
    child = _info(SID, _origin(SID, OTHER))
    ss.derive_chains([child, parent])
    assert child.branch_of == 'logical-parent'
    parent.native_origin = _origin(OTHER, env='other-env', kind='session', managed=True)
    ss.derive_chains([child, parent])
    assert not child.branch_of and child.native_parent_reason == 'missing_parent'
    a = _info(SID, _origin(SID, OTHER)); b = _info(OTHER, _origin(OTHER, SID))
    ss.derive_chains([a, b])
    assert not a.chain_parent and not b.chain_parent
    assert a.native_parent_reason == b.native_parent_reason == 'cycle'
    assert not a.handed_off and not b.handed_off


def test_managed_business_parent_wins_over_native_parent_and_keeps_alias(tmp_path):
    business, native = 'business-parent', OTHER
    p = _info(business, None)
    n = _info(native, _origin(native, kind='session'))
    worker = _info('logical-worker', _origin('native-worker', native, managed=True),
                   first_message=f'（分支交接：这是从上一棒会话 {business} 分出来的另一件事。')
    # Existing business evidence, independent from native parent provenance.
    worker.handoff_parent_hint = business; worker.handoff_branch_prefix = True
    child = _info(SID, _origin(SID, 'native-worker'))
    ss.derive_chains([p, n, worker, child])
    assert worker.branch_of == business and worker.native_origin['parent_id'] == native
    assert child.branch_of == worker.session_id
    ss.derive_handlers([worker, child], {})
    assert child.handler == 'agent'  # managed business classification is retained
    assert not worker.native_observation_only


def test_native_subagents_do_not_change_business_digest_or_costs(tmp_path, monkeypatch):
    import session_board as board
    monkeypatch.setattr(board.adapter, 'hooks', lambda *a: [])
    parent = _info(OTHER, _origin(OTHER, kind='session'))
    parent.work_item = ss.WORK_ORCH
    parent.cost_usd = 3.5; parent.own_cost_usd = None
    root = tmp_path / 'work'; (root / 'handoffs').mkdir(parents=True)
    work = dict(root=str(root), orch_chain=[OTHER], items=[], orch_former=[])
    baseline = board.orch_digest([parent.as_dict()], work, read_only=True)
    for state in [ss.UNKNOWN, ss.INTERRUPTED, ss.RUN]:
        child = _info(SID, _origin(SID, OTHER))
        child.state = state; child.live = state == ss.RUN
        child.branch_of = child.chain_parent = OTHER; child.work_item = ss.WORK_ORCH
        child.mtime = time.time(); child.cost_usd = None; child.own_cost_usd = None
        row = child.as_dict()
        before = (parent.cost_usd, parent.own_cost_usd, child.cost_usd, child.own_cost_usd)
        assert board.orch_digest([parent.as_dict(), row], work, read_only=True) == baseline
        assert board.broken_sessions([row], set()) == []
        assert board.stray_sessions([{**row, 'verdict': '未完成', 'verdict_governs': True,
                                       'verdict_upto': child.mtime}], set()) == []
        assert before == (parent.cost_usd, parent.own_cost_usd, child.cost_usd, child.own_cost_usd)
        assert board.orch_digest([row], dict(work, orch_chain=[]), read_only=True)['counts']['lines'] == 0


def test_native_refs_use_existing_contract_and_keep_unknown_environment():
    from cutlet_schema import validate
    rollout(meta=dict(parent_thread_id=OTHER, thread_source='subagent'))
    fact, = nr.native_facts(environment='environment-one')
    origin = fact['native_origin']
    for key in ['session_ref', 'parent_ref']:
        assert validate('SessionRef', origin[key]) == origin[key]
        assert origin[key]['env'] == 'environment-one'
    assert nr.native_facts()[0]['native_origin']['session_ref'] is None
    from session_source import check_facts
    assert not check_facts(fact)
    origin['session_ref']['env'] = False
    assert 'SessionRef' in check_facts(fact)
    origin['message'] = 'private body must never enter provenance'
    assert check_facts(fact)


def test_ambiguous_alias_and_display_identity_never_choose_a_parent():
    a = _info('logical-one', _origin(OTHER, kind='session', managed=True))
    b = _info('logical-two', _origin(OTHER, kind='session', managed=True))
    child = _info(SID, _origin(SID, OTHER))
    ss.derive_chains([a, b, child])
    assert not child.chain_parent and child.native_parent_reason == 'ambiguous_parent'
    b.session_id = a.session_id; b.native_origin = _origin(OTHER, env='other', kind='session')
    ss.derive_chains([a, b, child])
    assert not child.chain_parent and child.native_parent_reason == 'ambiguous_display_id'


def test_native_and_business_cycle_does_not_change_business_evidence():
    parent = _info('logical-parent', _origin(OTHER, kind='session', managed=True))
    parent.handoff_parent_hint = SID; parent.handoff_branch_prefix = True
    child = _info(SID, _origin(SID, OTHER))
    ss.derive_chains([parent, child])
    assert not child.chain_parent and child.native_parent_reason == 'cycle'
    assert parent.branch_of == SID


def test_formal_worker_alias_keeps_business_report_lifecycle_and_cost(tmp_path):
    state = Path(os.environ['CUTLET_CODEX_STATE_DIR']); state.mkdir()
    (state / 'logical-parent.json').write_text(json.dumps(dict(engine='codex', status='done',
        execution_capability='local_ops', native_worker=dict(harness='codex', id=OTHER, env='fixture'),
        title='Formal work', opening='Business evidence', report='/private/report.md')))
    (state / 'logical-parent.out').write_text(json.dumps(dict(type='result', total_cost_usd=1.25)))
    rollout(sid=OTHER)
    rollout(meta=dict(thread_source='subagent', parent_thread_id=OTHER))
    rows = cx.codex_infos(environment='fixture'); ss.derive_chains(rows)
    assert {r.session_id for r in rows} == {'logical-parent', SID}
    parent = next(r for r in rows if r.session_id == 'logical-parent')
    child = next(r for r in rows if r.session_id == SID)
    assert child.branch_of == parent.session_id
    assert parent.title == 'Formal work' and parent.cost_usd == 1.25
    assert parent.state == ss.TAKEOVER and parent.own_cost_usd is None
    assert not parent.native_observation_only
    # Same bare ID in a different environment cannot be folded into the formal worker.
    rows = cx.codex_infos(environment='different-env')
    assert len(rows) == 3


@pytest.mark.parametrize('state', [ss.UNKNOWN, ss.INTERRUPTED, ss.RUN])
@pytest.mark.parametrize('parent_bucket', [ss.BUCKET_DONE, ss.BUCKET_READY])
@pytest.mark.parametrize('plan', [False, True])
def test_observation_does_not_change_formal_line_or_plan_summary(tmp_path, monkeypatch, state, parent_bucket, plan):
    import copy
    import session_board as board
    monkeypatch.setattr(board.adapter, 'hooks', lambda *a: [])
    owner = _info('formal-owner', None)
    parent = _info(OTHER, _origin(OTHER, kind='session', managed=True))
    owner.work_item = ss.WORK_ORCH
    parent.work_item = 'plan 999' if plan else ss.WORK_ORCH
    parent.branch_of = parent.chain_parent = owner.session_id
    parent.bucket = parent_bucket
    parent.state = ss.TAKEOVER
    parent.first_user_ts = 1; parent.mtime = 10
    if parent_bucket == ss.BUCKET_READY:
        parent.report_path = str(tmp_path / 'report.md')
        Path(parent.report_path).write_text('状态：等外部\n')
        parent.report_state = 'read'; parent.report_status = '等外部'
    child = _info(SID, _origin(SID, OTHER))
    child.branch_of = child.chain_parent = OTHER; child.work_item = parent.work_item
    child.state = state; child.bucket = ss.BUCKET_BUSY; child.pid = 123 if state == ss.RUN else 0
    child.live = bool(child.pid); child.mtime = time.time()
    root = tmp_path / 'work'; (root / 'handoffs').mkdir(parents=True)
    work = dict(root=str(root), orch_chain=[owner.session_id], orch_former=[], items=[])
    if plan:
        work['items'] = [dict(id='plan 999', title='Formal plan', members=[OTHER], current=OTHER, under_orch=True)]
    baseline = board.orch_digest([owner.as_dict(), parent.as_dict()], work, read_only=True)
    changed = copy.deepcopy(work)
    if plan:
        changed['items'][0]['members'].append(SID)
        changed['items'][0]['current'] = SID
    assert board.orch_digest([owner.as_dict(), parent.as_dict(), child.as_dict()], changed, read_only=True) == baseline
    assert not board.orch_digest([child.as_dict()], dict(work, items=[], orch_chain=[]), read_only=True)['broken']


def test_observer_cannot_select_current_business_among_formal_plan_branches(tmp_path, monkeypatch):
    import copy
    import session_board as board
    monkeypatch.setattr(board.adapter, 'hooks', lambda *a: [])
    owner = _info('formal-owner', None)
    a = _info('formal-work-a', _origin('native-work-a', kind='session', managed=True))
    b = _info('formal-work-b', _origin('native-work-b', kind='session', managed=True))
    for n, s in enumerate([owner, a, b]):
        s.first_user_ts = s.mtime = n + 1
        s.bucket = ss.BUCKET_READY
    for s in [a, b]:
        s.handoff_parent_hint = owner.session_id; s.handoff_branch_prefix = True
    root = tmp_path / 'work'; (root / 'handoffs').mkdir(parents=True)
    (root / 'handoffs/claims.jsonl').write_text('\n'.join(json.dumps(dict(session=s.session_id,
        work=ss.WORK_ORCH if s is owner else 'plan 999')) for s in [owner, a, b]))
    rows = [owner, a, b]
    ss.derive_chains(rows); before_work = copy.deepcopy(ss.derive_work(rows, str(root)))
    before = board.orch_digest([s.as_dict() for s in rows], before_work, read_only=True)
    child = _info(SID, _origin(SID, 'native-work-a'))
    child.first_user_ts = child.mtime = 100
    child.state = ss.RUN; child.pid = 123
    rows.append(child)
    ss.derive_chains(rows); after_work = ss.derive_work(rows, str(root))
    after = board.orch_digest([s.as_dict() for s in rows], after_work, read_only=True)
    assert after == before
    before_plan = next(x for x in before_work['items'] if x['id'] == 'plan 999')
    after_plan = next(x for x in after_work['items'] if x['id'] == 'plan 999')
    assert after_plan['current'] == before_plan['current']
    assert after_plan['active'] == before_plan['active']
    assert SID in after_plan['members']  # The observation remains visible in the graph.


@pytest.mark.parametrize('native_id', [42, [], {}, True, '', None])
def test_invalid_formal_native_alias_does_not_break_the_board(native_id):
    state = Path(os.environ['CUTLET_CODEX_STATE_DIR']); state.mkdir()
    (state / 'logical-worker.json').write_text(json.dumps(dict(engine='codex',status='done',
        execution_capability='local_ops', native_worker=dict(harness='codex',id=native_id,env='fixture'))))
    info, = cx.codex_infos(environment='fixture')
    assert info.session_id == 'logical-worker' and info.state == ss.TAKEOVER
    assert info.native_parent_reason == 'invalid_native_alias'
    assert info.native_origin['id'] == '' and info.native_origin['session_ref'] is None
    assert not info.native_observation_only


@pytest.mark.parametrize('meta', [dict(thread_source='subagent'),dict(source={'subagent': {}})])
def test_parentless_subagent_never_uses_inherited_business_prompt_or_terminal(meta):
    old = row('task_complete'); old['timestamp'] = '2026-11-18T11:00:00Z'
    rollout(row('user_message', message='（分支交接：这是从上一棒会话 '+OTHER+' 分出来的另一件事。'),old, meta=meta)
    info, = cx.codex_infos()
    assert info.first_prompt == '' and info.handoff_parent_hint == ''
    assert info.native_observation_only and info.state == ss.UNKNOWN


def test_old_cc_and_host_facts_do_not_gain_native_fields():
    from session_source import info_from_facts
    for f in [{'id': SID}, {'id': OTHER,'pending':'approval','name':'host fact'}]:
        d = info_from_facts(f,time.time()).as_dict()
        assert not any(k.startswith('native_') for k in d)


@pytest.mark.parametrize('environment,reason', [(None,'unknown_environment'), (False,'invalid_native_environment'),
                                               (42,'invalid_native_environment'), ('','invalid_native_environment')])
def test_invalid_alias_environment_is_unknown_and_other_workers_survive(environment, reason):
    state = Path(os.environ['CUTLET_CODEX_STATE_DIR']); state.mkdir()
    (state / 'bad-alias.json').write_text(json.dumps(dict(engine='codex',status='done',
        execution_capability='local_ops', native_worker=dict(harness='codex',id=SID,env=environment))))
    (state / 'normal.json').write_text(json.dumps(dict(engine='codex',status='done',title='Normal work')))
    infos = {s.session_id: s for s in cx.codex_infos(environment='fixture')}
    assert set(infos) == {'bad-alias', 'normal'}
    assert infos['bad-alias'].native_parent_reason == reason
    assert infos['bad-alias'].native_origin['session_ref'] is None
    assert all(s.state == ss.TAKEOVER and s.own_cost_usd in ('',None) for s in infos.values())


def test_observation_only_plan_has_no_current_business(tmp_path):
    child = _info(SID,_origin(SID,OTHER)); child.handoff_ref = ''
    root = tmp_path / 'work'; (root / 'handoffs').mkdir(parents=True)
    (root / 'handoffs/claims.jsonl').write_text(json.dumps(dict(session=SID,work='plan 999')))
    ss.derive_chains([child]); work = ss.derive_work([child],str(root))
    assert work['items'][0]['current'] == ''
    assert work['items'][0]['members'] == [SID]


def test_invalid_alias_diagnostic_cannot_become_a_native_identity():
    from session_source import check_facts
    state = Path(os.environ['CUTLET_CODEX_STATE_DIR']); state.mkdir()
    (state / f'{SID}.json').write_text(json.dumps(dict(engine='codex',status='done',
        execution_capability='local_ops',native_worker=dict(harness='codex',id=42,env='fixture'))))
    rollout(sid=SID)
    rollout(sid=OTHER,meta=dict(thread_source='subagent',parent_thread_id=SID))
    rows=cx.codex_infos(environment='fixture'); ss.derive_chains(rows)
    assert len(rows)==2
    formal=next(s for s in rows if s.session_id==SID)
    child=next(s for s in rows if s.session_id==OTHER)
    assert formal.native_origin['id']=='' and formal.native_parent_reason=='invalid_native_alias'
    assert not child.branch_of and child.native_parent_reason=='missing_parent'
    assert not check_facts(dict(id=SID,native_origin=formal.native_origin))
    malformed=dict(formal.native_origin,managed=False)
    assert check_facts(dict(id=SID,native_origin=malformed))

@pytest.fixture
def native_writer(tmp_path, monkeypatch):
    monkeypatch.setattr(nr.time, 'time', lambda: nr._seconds(STAMP) + 1)
    proc = tmp_path / 'proc'
    process = proc / '123'
    (process / 'fd').mkdir(parents=True)
    (process / 'fdinfo').mkdir()
    binary = tmp_path / 'codex'
    binary.write_text('fixture')
    (process / 'exe').symlink_to(binary)
    (process / 'cmdline').write_bytes(b'codex\0app-server\0--analytics-default-enabled\0')
    (process / 'stat').write_text('123 (codex) S ' + '0 ' * 18 + '100')
    monkeypatch.setattr(nr, '_PROC_ROOT', proc, raising=False)
    monkeypatch.setattr(nr, '_proc_start', lambda pid: '100', raising=False)
    monkeypatch.setattr(nr, 'boot_time', lambda: int(nr._seconds(STAMP)) - 100, raising=False)
    def attach(path, flags='0100001'):
        (process / 'fd/7').symlink_to(path)
        (process / 'fdinfo/7').write_text('flags:\t' + flags + '\n')
        return process
    return attach


def test_native_active_turn_with_live_writer_is_running(native_writer):
    path = rollout(row('task_started', turn_id='turn-current'), row('agent_message', message='Working'))
    native_writer(path)
    fact, = nr.native_facts(now=nr._seconds(STAMP) + 1)
    assert fact.get('running') is True
    assert fact['pid'] == 123 and fact['last_active'] == nr._seconds(STAMP)
    from session_source import info_from_facts
    assert info_from_facts(fact, nr._seconds(STAMP) + 1, 5).state == ss.RUN

@pytest.mark.parametrize('ending', ['task_complete', 'turn_aborted'])
def test_open_writer_does_not_keep_completed_turn_running(native_writer, ending):
    path = rollout(row('task_started', turn_id='t'), row(ending, turn_id='t'))
    native_writer(path)
    assert not nr.native_facts(now=nr._seconds(STAMP) + 1)[0].get('running')


@pytest.mark.parametrize('case', ['readonly', 'wrong_inode', 'zombie', 'gone', 'pid_reused',
                                   'two_writers', 'future_start', 'future_activity', 'no_turn',
                                   'partial', 'meta_switch', 'parent_history', 'same_second', 'bad_boot'])
def test_uncertain_native_evidence_never_invents_run(native_writer, monkeypatch, tmp_path, case):
    start = row('task_started', turn_id='t')
    events = [start]
    meta = None
    if case == 'no_turn': start['payload'].pop('turn_id')
    if case == 'future_start': start['timestamp'] = '2026-11-18T13:00:00Z'
    if case == 'future_activity': events += [dict(row('agent_message'), timestamp='2026-11-18T13:00:00Z')]
    if case == 'parent_history':
        start['timestamp'] = '2026-11-18T11:59:50Z'
        meta = dict(parent_thread_id=OTHER)
    if case == 'meta_switch': events += [dict(type='session_meta', payload=dict(id=OTHER))]
    path = rollout(*events, meta=meta)
    if case == 'partial':
        with path.open('a') as stream: stream.write('{"type":')
    target = path
    if case == 'wrong_inode': target = tmp_path / 'other'; target.write_text('x')
    process = native_writer(target, '0100000' if case == 'readonly' else '0100001')
    if case == 'zombie': (process / 'stat').write_text('123 (codex) Z ' + '0 ' * 18 + '100')
    if case == 'gone': (process / 'exe').unlink()
    if case == 'pid_reused':
        ticks = iter(['100','200'])
        monkeypatch.setattr(nr, '_proc_start', lambda pid: next(ticks, '200'))
    if case == 'two_writers':
        import shutil
        shutil.copytree(process, process.parent / '124', symlinks=True)
    if case == 'same_second': monkeypatch.setattr(nr, 'boot_time', lambda: int(nr._seconds(STAMP)) - 1)
    if case == 'bad_boot': monkeypatch.setattr(nr, 'boot_time', lambda: 0)
    assert not nr.native_facts(now=nr._seconds(STAMP) + 1)[0].get('running')


def test_long_active_turn_expands_only_live_writer_tail(native_writer):
    path = rollout(row('task_started', turn_id='t'), row('agent_message', message='x' * (nr.READ_LIMIT * 2)))
    native_writer(path)
    assert nr.native_facts(now=nr._seconds(STAMP) + 1)[0].get('running') is True


def test_live_native_observation_cannot_override_formal_worker(native_writer):
    path = rollout(row('task_started', turn_id='t'))
    native_writer(path)
    root = Path(os.environ['CUTLET_CODEX_STATE_DIR']); root.mkdir()
    (root / f'{SID}.json').write_text(json.dumps(dict(engine='codex', title='formal', status='done')))
    info, = cx.codex_infos(now=nr._seconds(STAMP) + 1)
    assert info.title == 'formal' and info.state != ss.RUN and info.pid == 0

@pytest.mark.parametrize('kind', ['task_complete', 'turn_aborted', 'agent_message'])
def test_time_regression_after_own_start_invalidates_running(native_writer, kind):
    old = row(kind, turn_id='t')
    old['timestamp'] = '2026-11-18T11:59:59Z'
    path = rollout(row('task_started', turn_id='t'), old)
    native_writer(path)
    assert not nr.native_facts(now=nr._seconds(STAMP) + 1)[0].get('running')


def test_live_observation_accepts_events_written_during_board_scan(native_writer):
    path = rollout(row('task_started', turn_id='turn-current'), row('agent_message', message='Working'))
    native_writer(path)
    # The board began before this thread was created; its history cutoff is stale.
    fact, = nr.native_facts(now=nr._seconds(STAMP) - 3, window_min=0)
    assert fact.get('running') is True
    assert fact['pid'] == 123

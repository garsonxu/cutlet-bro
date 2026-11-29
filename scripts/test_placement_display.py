"""The board reads placement from local execution state, including continuations."""
import json

from line_test_fixtures import placement
import session_board as board
import session_state as state


def test_latest_continue_record_and_legacy_records(tmp_path):
    p = placement()
    records = {'line': {'started': 10, 'placement': p},
               'line.c20': {'session': 'line', 'kind': 'continue', 'started': 20,
                            'placement': p | {'model': 'fixture-new'}},
               'legacy': {'started': 30, 'placement': 'local_only'},
               'old': {'started': 10, 'placement': p},
               'old.c40': {'session': 'old', 'kind': 'continue', 'started': 40},
               'ask:fixture:100': {'kind': 'ask', 'placement': p}}
    for key, rec in records.items():
        if not key.startswith('ask:'):
            rec['parent'] = 'dispatcher'
        (tmp_path / (key + '.json')).write_text(json.dumps(rec))
    assert board.line_placements(tmp_path) == {'line': p | {'model': 'fixture-new'}}


def test_digest_exposes_placement_for_the_line_and_old_lines_are_unchanged(tmp_path, monkeypatch):
    monkeypatch.setattr(state, 'HANDOFF_STATE_DIR', str(tmp_path))
    p = placement()
    (tmp_path / 'line.json').write_text(json.dumps({'parent': 'dispatcher', 'started': 10, 'placement': p}))
    common = {'work_item': '编排会话', 'bucket': 'ready', 'pid': 0, 'mtime': 100,
              'first_user_ts': 100, 'report_path': '', 'report_state': '', 'report_status': ''}
    rows = [common | {'session_id': 'dispatcher', 'title': '调度'},
            common | {'session_id': 'line', 'title': '测试线', 'branch_of': 'dispatcher'},
            common | {'session_id': 'legacy', 'title': '旧线', 'branch_of': 'dispatcher'}]
    work = {'root': str(tmp_path), 'orch_chain': ['dispatcher'], 'items': []}
    digest = board.orch_digest(rows, work)
    lines = {line['head']: line for line in digest['lines']}
    assert lines['line']['placement'] == p
    assert 'placement' not in lines['legacy']


def test_remote_continue_placement_matches_remote_facts_row_id(tmp_path):
    import remote_source
    key = 'receiver-tail.c20'
    p = placement()
    (tmp_path / (key + '.json')).write_text(json.dumps({'parent': 'dispatcher', 'session': 'receiver-tail',
        'kind': 'continue', 'status': 'remote', 'started': 20, 'offer': {'id': key, 'attempt': 1}, 'placement': p}))
    fact, = remote_source.remote_facts(tmp_path, now=30, window_min=0)
    assert fact['id'] == key
    assert board.line_placements(tmp_path).get(fact['id']) == p


def test_plan_digest_keeps_placements_by_actual_session_id(tmp_path, monkeypatch):
    monkeypatch.setattr(state, 'HANDOFF_STATE_DIR', str(tmp_path))
    placements = {sid: placement() | {'model': sid} for sid in ('first', 'relay', 'parallel')}
    for sid, p in placements.items():
        (tmp_path / (sid + '.json')).write_text(json.dumps({'parent': 'dispatcher', 'started': 10, 'placement': p}))
    common = {'work_item': 'plan 777', 'bucket': 'busy', 'pid': 1, 'mtime': 100,
              'first_user_ts': 100, 'report_path': '', 'report_state': '', 'report_status': ''}
    rows = [common | {'session_id': sid, 'title': sid, 'chain_parent': 'first' if sid == 'relay' else ''}
            for sid in placements]
    work = {'root': str(tmp_path), 'orch_chain': ['dispatcher'], 'items': [{'id': 'plan 777', 'title': 'fixture',
            'under_orch': True, 'members': list(placements), 'current': 'relay'}]}
    digest = board.orch_digest(rows, work)
    assert digest.get('placements') == placements

"""Fictional shared line/control fixtures; standard library only."""
import copy

WRITER = {'harness': 'fourth', 'id': 'fixture-worker', 'env': 'fixture-env'}
TASK = 'handoff:fixture.md'
REPORT_REF = {'task_key': TASK, 'report_path': 'reports/fixture.md', 'report_blob': 'a' * 40}


def placement():
    observation = {'value': 'fixture', 'status': 'known', 'reason': '', 'observed_at': 10,
                   'freshness': 'fresh', 'age_seconds': 0, 'evidence_refs': ['fixture:probe'],
                   'reconcile_ref': None}
    return {'profile': {'schema_version': 1, 'runtime': 'fixture-runtime', 'location': 'fixture-env',
                        **{key: copy.deepcopy(observation) for key in
                           ('unix_identity', 'file_access', 'credential_mode', 'isolation')},
                        'evidence': [{'ref': 'fixture:profile', 'adapter_version': '1', 'observed_at': 10}]},
            'harness': 'fourth', 'model': None, 'effort': None, 'route': 'fixture-route',
            'container': 'fixture-container', 'partition': None, 'budget_key': None,
            'criteria_summary': 'fixture probe verified'}


def event(op, **changes):
    from cutlet_judge import job_id
    fields = {
        'report': {**REPORT_REF, 'attempt': 1},
        'check': {'report': dict(REPORT_REF), 'rule': 'en_draft', 'outcome': 'hit', 'round': 1, 'detail': 'fixture check'},
        'item': {'report': copy.deepcopy(REPORT_REF), 'item_key': 'followup', 'text': 'fixture item'},
        'disposition': {'task_key': TASK, 'seq': 0, 'text': 'fixture disposition'},
        'ask': {'task_key': TASK, 'card_id': 'fixture-card', 'text': 'fixture question'},
        'answer': {'task_key': TASK, 'card_id': 'fixture-card', 'seq': 0,
                   'text': 'fixture answer', 'source': 'fixture:reply'},
        'placement': {'task_key': TASK, 'attempt': 1, 'stage': 'dispatch', 'seq': 0,
                      'placement': placement()},
        'judged': {'report': copy.deepcopy(REPORT_REF), 'item_key': 'followup',
                   'job': {'kind': 'item_dest', 'id': job_id('item_dest', REPORT_REF, 'followup')},
                   'attempt': 1, 'verdict': '信息', 'reason': 'fixture judgment', 'outcome': 'ok', 'elapsed_s': 1},
    }[op]
    writer = {**WRITER, 'id': 'orch-judge'} if op == 'judged' else dict(WRITER)
    return {'proto': 1, 'op': op, 'writer': writer, 'at': 100, **fields, **changes}


def parents(op):
    return {'item': [event('report')], 'judged': [event('report')], 'check': [event('report')], 'answer': [event('ask')]}.get(op, [])


# A fixed control.jsonl sample, intentionally unrelated to line-event identities.
CONTROL_JSONL = '''\
{"proto":2,"op":"freeze","expected_epoch":0,"owner":{"harness":"fourth","id":"desk","env":"fixture"},"environments":["fixture"],"revision":"fixture-release"}
{"proto":2,"op":"attest","expected_epoch":1,"environment":"fixture","revision":"fixture-release","quiesced":true,"dispatcher_protocol":2,"evidence":"fixture:drained"}
{"proto":2,"op":"projection","expected_epoch":1,"owner":{"harness":"fourth","id":"desk","env":"fixture"},"commit":"fixture-claims"}
{"proto":2,"op":"activate","expected_epoch":1,"owner":{"harness":"fourth","id":"desk","env":"fixture"}}
{"proto":2,"op":"reserve","expected_epoch":1,"owner":{"harness":"fourth","id":"desk","env":"fixture"},"task_key":"fixture-control","attempt":1,"request_digest":"fixture-request"}
{"proto":2,"op":"claim","expected_epoch":1,"task_key":"fixture-control","attempt":1,"worker":{"harness":"fourth","id":"worker","env":"fixture"}}
{"proto":2,"op":"operation_intent","expected_epoch":1,"task_key":"fixture-control","attempt":1,"worker":{"harness":"fourth","id":"worker","env":"fixture"},"operation_key":"fixture-operation","request_digest":"fixture-operation-request"}
{"proto":2,"op":"operation_result","task_key":"fixture-control","attempt":1,"operation_key":"fixture-operation","status":"confirmed","evidence":"fixture:receipt"}
{"proto":2,"op":"finish","task_key":"fixture-control","attempt":1,"status":"completed","evidence":"fixture:done"}
'''

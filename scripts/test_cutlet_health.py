"""Health does not turn readiness, transport receipts or stale observations into success."""
import copy

import pytest

from cutlet_health import observation, project_health
from cutlet_schema import SchemaError


def fact(value, at=100, **kw):
    return {'value': value, 'status': 'known', 'observed_at': at,
            'evidence_refs': ['fixture:probe'], **kw}


def project(facts):
    return project_health(facts, now=120, stale_after=30)


def test_zero_unknown_stale_and_explicit_service_down_are_distinct():
    value = project({'controller': {'process_alive': fact(False), 'heartbeat': fact(50, at=50)},
                     'business': {'active_attempts': fact(0)}})
    assert value['controller']['process_alive']['value'] is False
    assert value['controller']['process_alive']['freshness'] == 'fresh'
    assert value['controller']['heartbeat']['freshness'] == 'stale'
    assert value['business']['active_attempts']['value'] == 0
    assert value['business']['active_attempts']['status'] == 'known'
    assert value['business']['result']['value'] is None
    assert value['business']['result']['status'] == 'unknown'
    assert value['business']['result']['reason']


def test_container_ready_snapshot_and_runner_acceptance_are_independent():
    value = project({'environments': {'eu': {'container_ready': fact(True), 'snapshot': fact('ref:snapshot', at=10)}}})
    env = value['environments']['eu']
    assert env['container_ready']['value'] is True
    assert env['snapshot']['freshness'] == 'stale'
    assert env['runner_accepting']['status'] == 'unknown'


def test_four_health_stages_never_infer_later_stage():
    value = project({'owner_reporting': {'delivered': fact(True)}, 'business': {'lifecycle': fact('stopped')}})
    assert value['owner_reporting']['delivered']['value'] is True
    for field in ['consumed','progressed','received']:
        assert value['owner_reporting'][field]['status'] == 'unknown'
    assert value['business']['result']['status'] == 'unknown'


def test_coverage_preserved_even_when_turn_finished_or_enqueued():
    coverage = {'last_successful_coverage_at': 20, 'next_due_at': 200, 'enqueued_at': 90,
                'started_at': 100, 'finished_at': 110,
                'uncovered_intervals': [{'start': 20, 'end': 100, 'window_keys': ['original-window']}]}
    inputs = {'coverage': coverage, 'business': {'lifecycle': fact('stopped')}}
    before = copy.deepcopy(inputs)
    assert project(inputs)['coverage'] == coverage
    assert inputs == before
    assert project({})['coverage'] is None


def test_resources_keep_units_cost_basis_and_missing_dimensions():
    names = {'cpu': ('percent','measured',0), 'memory': ('bytes','measured',50),
             'concurrency_slots': ('count','measured',0), 'model_quota': ('tokens','unknown',None),
             'credentials': ('state','measured','valid'), 'isolation': ('state','measured','shared_uid'),
             'usd_measured': ('USD','measured',0), 'usd_estimated': ('USD','estimated',0.1),
             'tokens': ('tokens','measured',10)}
    value = project({'resources': {k: {'unit': u,'basis': b,'observation': fact(v)} for k,(u,b,v) in names.items()}})
    assert set(value['resources']) == set(names)
    assert value['resources']['model_quota']['observation']['status'] == 'unknown'
    assert value['resources']['usd_measured']['observation']['value'] == 0
    assert value['resources']['usd_estimated']['basis'] == 'estimated'
    assert 'total' not in value


@pytest.mark.parametrize('status', ['unknown', 'unsupported', 'not_configured', 'invalid_config'])
def test_unavailable_reasons_are_preserved(status):
    out = observation({'status':status, 'reason':'original reason'}, now=100, stale_after=10)
    assert out['status'] == status and out['reason'] == 'original reason'
    assert out['value'] is None


@pytest.mark.parametrize('raw', [False, {'value': 0, 'status': 'invented'}, fact(float('nan')), fact(0, at=True)])
def test_invalid_observations_degrade_read_only_with_reason(raw):
    out = observation(raw, now=100, stale_after=10)
    assert out['status'] == 'invalid_config' and out['reason'] and out['value'] is None


def test_future_and_missing_timestamp_are_never_fresh():
    assert observation(fact(0, at=101), now=100, stale_after=10)['status'] == 'unknown'
    assert observation(fact(0, at=None), now=100, stale_after=10)['freshness'] == 'unknown'


@pytest.mark.parametrize('now,threshold', [(True,10), (100,-1), (float('nan'),10)])
def test_invalid_time_policy_refuses(now,threshold):
    with pytest.raises(SchemaError): observation(None,now=now,stale_after=threshold)


def test_missing_resources_are_explicit_unknown_and_bad_section_keeps_reason():
    out = project({'controller': 'broken'})
    assert out['controller']['process_alive']['status'] == 'invalid_config'
    assert out['controller']['process_alive']['reason']
    for name in ('cpu','memory','concurrency_slots','model_quota','credentials','isolation'):
        assert out['resources'][name]['observation']['status'] == 'unknown'
        assert out['resources'][name]['observation']['value'] is None


@pytest.mark.parametrize('facts,path', [({'environments': []}, 'environments'),
                                       ({'resources': []}, 'resources'),
                                       ({'resources': {'vendor.gpu': None}}, 'vendor.gpu')])
def test_bad_container_or_untyped_extension_resource_has_consistent_path_error(facts,path):
    with pytest.raises(SchemaError, match=path):
        project(facts)

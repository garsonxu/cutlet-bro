"""One pure health query for all consumers. It never observes or writes a runtime.

Callers inject facts and the existing policy's freshness threshold. Lifecycle,
business acceptance, owner receipt, scheduling and environment readiness remain
separate observations; no counter or coverage watermark is advanced here.
"""
from __future__ import annotations

import copy
import math

from cutlet_schema import SchemaError, schema, validate


def observation(raw, *, now, stale_after):
    if (type(now) not in (int, float) or not math.isfinite(now) or now < 0
            or type(stale_after) not in (int, float) or not math.isfinite(stale_after) or stale_after < 0):
        raise SchemaError('finite nonnegative observation time and stale threshold required')
    out = {'value': None, 'status': 'unknown', 'reason': 'observation missing',
           'observed_at': None, 'freshness': 'unknown', 'age_seconds': None,
           'evidence_refs': [], 'reconcile_ref': None}
    if raw is None:
        return out
    if not isinstance(raw, dict):
        return {**out, 'status': 'invalid_config', 'reason': 'observation must be an object'}
    out.update(copy.deepcopy(raw))
    # Freshness is derived here, never accepted on trust from an older projection.
    out.update(freshness='unknown', age_seconds=None)
    try:
        validate('Observation', out)
    except SchemaError as exc:
        return {'value': None, 'status': 'invalid_config', 'reason': str(exc),
                'observed_at': None, 'freshness': 'unknown', 'age_seconds': None,
                'evidence_refs': [], 'reconcile_ref': None}
    at = out['observed_at']
    if at is not None and at <= now:
        out.update(age_seconds=now-at, freshness='stale' if now-at > stale_after else 'fresh')
    if out['status'] == 'known' and (out['value'] is None or not out['evidence_refs']):
        out.update(status='unknown', reason='known observation lacks value or evidence')
    if at is not None and at > now:
        out.update(status='unknown', reason='observation time is in the future')
    if out['status'] != 'known' and not out['reason'].strip():
        out['reason'] = 'observation not established'
    return out


def project_health(facts, *, now, stale_after):
    """Project evidence already collected by the original adapters; return no totals."""
    def group(raw, required=()):
        if raw is not None and not isinstance(raw, dict):
            raw = {k: {'status': 'invalid_config', 'reason': 'health section must be an object'}
                   for k in required}
        raw = raw or {}
        return {k: observation(raw.get(k), now=now, stale_after=stale_after)
                for k in sorted(set(raw) | set(required))}

    if not isinstance(facts, dict):
        raise SchemaError('health facts must be an object')
    environments = facts.get('environments', {})
    resources = facts.get('resources', {})
    for name, section in (('environments', environments), ('resources', resources)):
        if not isinstance(section, dict):
            raise SchemaError(f'{name}: expected an object')
    out = {'schema_version': 1, 'observed_at': now,
           'controller': group(facts.get('controller'), ('owner', 'process_alive', 'heartbeat')),
           'patrol': group(facts.get('patrol'), ('due_at', 'enqueued_at', 'started_at', 'finished_at')),
           'business': group(facts.get('business'), ('lifecycle', 'result', 'accepted_artifacts')),
           'owner_reporting': group(facts.get('owner_reporting'), ('delivered', 'consumed', 'progressed', 'received')),
           'environments': {}, 'resources': {}, 'coverage': None}
    for env, fields in environments.items():
        out['environments'][env] = group(fields, ('container_ready', 'snapshot', 'runner_accepting'))
    # Dimensions are individually measured. USD measured/estimated and tokens are
    # separate keys supplied with unit+basis; deliberately no arithmetic here.
    specs = schema()['$defs']['HealthSnapshot']['properties']['resources']['properties']
    for name in sorted(set(resources) | set(specs)):
        raw = resources.get(name)
        if raw is None and name not in specs:
            raise SchemaError(f'resources.{name}: observation and unit required for extension resource')
        if raw is None:
            raw = {'basis': 'unknown', 'unit': specs[name]['allOf'][1]['properties']['unit']['const']}
        if not isinstance(raw, dict):
            raise SchemaError(f'invalid measurement: {name}')
        out['resources'][name] = {'unit': raw.get('unit'), 'basis': raw.get('basis'),
                                 'observation': observation(raw.get('observation'), now=now,
                                                            stale_after=stale_after)}
    if facts.get('coverage') is not None:
        coverage = validate('Coverage', facts['coverage'])
        if any(x['start'] > x['end'] for x in coverage['uncovered_intervals']):
            raise SchemaError('coverage interval ends before start')
        out['coverage'] = coverage
    return validate('HealthSnapshot', out)

"""Explicit capability registrations. No plugin discovery, imports or brand branches."""
from __future__ import annotations

import copy
import math

from cutlet_schema import SchemaError, validate


class Registry:
    def __init__(self):
        self._entries = {}

    def register(self, capability):
        value = validate('Capability', capability)
        key = tuple(value[k] for k in ('harness', 'operation', 'runtime', 'scope'))
        if key in self._entries:
            raise SchemaError(f'duplicate capability registration: {key}')
        if value['status'] != 'supported' and not value['reason'].strip():
            raise SchemaError('unavailable capability requires a reason')
        self._entries[key] = value

    def operations(self, harness, runtime, scope):
        return sorted(k[1] for k in self._entries if (k[0], k[2], k[3]) == (harness, runtime, scope))

    def query(self, harness, operation, runtime, scope, *, now, max_age, conditions=()):
        if (type(now) not in (int, float) or not math.isfinite(now) or now < 0
                or type(max_age) not in (int, float) or not math.isfinite(max_age) or max_age < 0):
            raise SchemaError('finite nonnegative time and capability age required')
        value = copy.deepcopy(self._entries.get((harness, operation, runtime, scope)))
        if value is None:
            return validate('Capability', {'operation': operation, 'harness': harness,
                'runtime': runtime, 'scope': scope, 'status': 'unknown',
                'reason': 'no verified registration for scope', 'conditions': [],
                'evidence': [], 'adapter': None, 'adapter_version': None,
                'package_version': None, 'verified_at': None})
        if value['status'] != 'supported':
            return value
        at = value['verified_at']
        reason = ''
        if (at is None or not value['evidence'] or not value['package_version']
                or not value['adapter'] or not value['adapter_version']):
            reason = 'verification time, package version or evidence missing'
        elif at > now or now - at > max_age:
            reason = 'capability verification is stale or in the future'
        elif not set(value['conditions']).issubset(conditions):
            reason = 'required runtime conditions not verified'
        if reason:
            value.update(status='unknown', reason=reason)
        return value

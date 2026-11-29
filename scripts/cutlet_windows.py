"""Window observation port. Unknown/legacy coverage never proves no user tab.

    Native window adapters provide qualified refs and coverage, not title guesses.
    ``complete`` attests that the provider enumerated every relevant window. The
    old CC-only open-tabs files remain readable by their existing legacy reader;
    their empty ID lists cannot establish native cross-harness absence here.
"""
import math

from cutlet_identity import session_key
from cutlet_health import observation
from cutlet_commands import Refused
from cutlet_transport import TransportPort


class WindowPort(TransportPort):
    """Window actions share the command/capability/profile/authority checks.

    For stop/archive the application supplies a fresh observation from the
    native window provider. An empty or stale legacy snapshot cannot authorize
    an action against a session the user may be working in.
    """
    def invoke(self, command, *, snapshots=(), windows_complete=False,
               max_window_age=None, **context):
        if command.get('operation') in {'interrupt', 'archive'}:
            if max_window_age is None:
                raise Refused('window freshness policy missing')
            observed = presence(command['target'], snapshots, complete=windows_complete,
                                now=context['now'], max_age=max_window_age)
            if (observed['status'] != 'known' or observed['freshness'] != 'fresh'
                    or observed['value'] is not False):
                raise Refused('session window presence is occupied or unknown')
        return super().invoke(command, **context)


def _number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def _key(value):
    if not isinstance(value, dict) or any(
            not isinstance(value.get(k), str) or not value[k].strip()
            for k in ('harness', 'id', 'env')):
        raise ValueError('unqualified window session reference')
    return tuple(value[k] for k in ('harness', 'id', 'env'))


def _scope(value):
    if not isinstance(value, dict) or any(
            not isinstance(value.get(k), str) or not value[k].strip()
            for k in ('harness', 'env')):
        raise ValueError('invalid window coverage scope')
    return value['harness'], value['env']


def presence(target, snapshots, *, complete, now, max_age):
    key = session_key(target)
    if not _number(now) or not _number(max_age):
        raise ValueError('finite nonnegative window observation time required')
    def result(value=None, *, reason='', at=None, evidence=()):
        return observation({'status': 'unknown' if value is None else 'known',
                            'value': value, 'reason': reason, 'observed_at': at,
                            'evidence_refs': list(evidence)}, now=now, stale_after=max_age)
    unknown = lambda reason: result(reason=reason)
    if not isinstance(snapshots, (list, tuple)) or not snapshots:
        return unknown('window snapshots missing')
    covered, times, evidence = True, [], []
    for snap in snapshots:
        if (not isinstance(snap, dict) or not _number(snap.get('at'))
                or not 0 <= now - snap['at'] <= max_age):
            covered = False
            continue
        refs, coverage, source = snap.get('session_refs'), snap.get('coverage'), snap.get('evidence_ref')
        if (not isinstance(refs, list) or not isinstance(coverage, list)
                or not isinstance(source, str) or not source.strip()):
            covered = False
            continue
        try:
            keys = [_key(ref) for ref in refs]
            scopes = {_scope(c) for c in coverage}
        except (TypeError, ValueError):
            covered = False
            continue
        if key in keys:
            return result(True, at=snap['at'], evidence=[source])
        times.append(snap['at'])
        evidence.append(source)
        covered = covered and (key[0], key[2]) in scopes
    if complete is True and covered:
        return result(False, at=min(times), evidence=evidence)
    return unknown('window coverage incomplete, stale or unqualified')


class WindowActions:
    """One projection and execution path for UI actions; adapters supply evidence.

    Availability is not authority. Recheck at invocation through WindowPort and
    the application's perform journal. Neither a callback nor a command manifest
    is a supported capability. The caller owns its neutral ExecutionProfile.
    """
    def __init__(self, bindings, context, *, snapshots=(), windows_complete=False,
                 max_window_age=None):
        self.port = WindowPort(bindings)
        self.context = context
        self.windows = dict(snapshots=snapshots, windows_complete=windows_complete,
                            max_window_age=max_window_age)

    def describe(self, command):
        from cutlet_commands import validate_command
        ctx = self.context
        cap = ctx['registry'].query(command['target']['harness'], command['operation'],
                                    ctx['profile']['runtime'], command['target']['env'],
                                    now=ctx['now'], max_age=ctx['max_capability_age'],
                                    conditions=ctx.get('conditions', ()))
        out = {'capability': cap, 'enabled': False, 'reason': cap['reason']}
        if cap['status'] != 'supported':
            return out
        try:
            validate_command(command, **ctx)
            # Dry run the same WindowPort without calling any native binding.
            # No intent may be recorded while showing a menu.
            self.port.invoke(command, perform=lambda cmd, send: None,
                             **self.windows, **ctx)
        except ValueError as exc:
            out['reason'] = str(exc)
            return out
        return {**out, 'enabled': True, 'reason': ''}

    def invoke(self, command, *, perform):
        return self.port.invoke(command, perform=perform, **self.windows, **self.context)

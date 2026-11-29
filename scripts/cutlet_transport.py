"""Explicit transport bindings over P1 command validation; no brand fallbacks."""
from cutlet_commands import Refused, validate_command


def managed_bindings(adapter):
    """Translate the existing managed adapter API, not its brand or identity.

    These callbacks are not capability registrations. In particular, the
    controller must still verify an interrupt receipt against native history.
    """
    calls = {
        'create_managed': ('create', lambda cmd: adapter.create(cmd['payload']['config'])),
        'resume_native': ('resume', lambda cmd: adapter.resume(cmd['target']['id'], cmd['payload']['config'])),
        'start_turn': ('start', lambda cmd: adapter.start(cmd['target']['id'], cmd['payload']['prompt'])),
        'history': ('history', lambda cmd: adapter.history(cmd['target']['id'])),
        'interrupt': ('interrupt', lambda cmd: adapter.interrupt(cmd['target']['id'], cmd['payload']['turn_id'])),
    }
    return {operation: call for operation, (method, call) in calls.items()
            if callable(getattr(adapter, method, None))}


class TransportPort:
    """Execute one native call through the controller's existing operation journal.

    Bindings are explicitly installed operation callbacks, not plugin discovery.
    ``perform(command, send)`` is supplied by the owning application: it records
    intent, executes only a newly claimed operation and reconciles native results.
    This port never retries, converts acceptance to completion or creates an ID.
    In particular, managed thread creation does not imply create_interactive.
    """
    def __init__(self, bindings):
        self.bindings = {name: dict(operations) for name, operations in bindings.items()}

    def invoke(self, command, *, perform, **context):
        cmd = validate_command(command, **context)
        send = self.bindings.get(cmd['target']['harness'], {}).get(cmd['operation'])
        if not callable(send):
            raise Refused('no transport binding for verified operation')
        return perform(cmd, lambda: send(cmd))

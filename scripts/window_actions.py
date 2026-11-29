"""Private stdio entry from the extension host to the P1/P2 action ports.

This is an IO adapter, not a public command/authorization API. It never runs
native effects; registered host bindings remain in the VS Code host.
"""
from cutlet_commands import Refused
from cutlet_windows import WindowActions

def ui_request(request):
    """Private stdio bridge from the trusted extension host, never a webview API.

    Query/prepare have no native side effects. A prepared command is not an
    operation receipt: the host must execute its binding once and preserve an
    unknown result. No plugin loading, shell commands or user-supplied paths.
    The host owns registrations, source receipts and the execution context; the
    webview only selects a row/action. No write action is enabled here without
    an application authority/perform implementation.
    """
    import time
    from cutlet_capabilities import Registry
    from cutlet_schema import validate
    now = time.time()
    max_capability_age = max_profile_age = 60
    if request['mode'] == 'ui-receipt':
        from cutlet_commands import validate_ui_receipt
        return {'enabled': True, 'reason': '',
                'receipt': validate_ui_receipt(request['command'], request['receipt'])}
    registry = Registry()
    for capability in request['capabilities']:
        registry.register(capability)
    if request['mode'] == 'capability':
        cap = registry.query(request['harness'], request['operation'], request['profile']['runtime'],
                             request['profile']['location'], now=now, max_age=60)
        return {'capability': cap, 'enabled': False, 'reason': cap['reason'] or
                'Native creator/target and operation authority have not been established.'}
    if request['mode'] in {'ui-query', 'ui-prepare'}:
        from cutlet_commands import validate_ui_command
        command = request['command']
        # Only the trusted host may set this after its original application's
        # authorize callback. This private stdio protocol is not a security sandbox.
        cmd = validate_ui_command(command, registry=registry, profile=request['profile'],
            window=request['window'], authorize=lambda value: request.get('authorized') is True,
            profile_allowed=lambda value, execution: execution['location'] == value['target']['env'],
            now=now, max_capability_age=max_capability_age, max_profile_age=max_profile_age,
            conditions=request.get('conditions', []), snapshots=request.get('snapshots', []),
            windows_complete=request.get('windows_complete', False))
        if cmd['operation'] not in request['bindings']:
            raise Refused('no native UI binding for verified operation')
        cap = registry.query(cmd['target']['harness'], cmd['operation'], request['profile']['runtime'],
                             cmd['target']['env'], now=now, max_age=max_capability_age)
        # Same validation inputs and policy, not a second authorization decision.
        # The host must reject this proof after any input has aged out, even if
        # the asynchronous provider returns an unchanged value snapshot.
        valid_until = min(
            cap['verified_at'] + max_capability_age,
            *(e['observed_at'] + max_profile_age for e in request['window']['evidence']),
            *(request['profile'][field]['observed_at'] + max_profile_age
              for field in ('unix_identity', 'file_access', 'credential_mode', 'isolation')))
        return {'capability': cap, 'enabled': True, 'reason': '',
                'validated_at': now, 'valid_until': valid_until}
    command = validate('Command', request['command'])
    profile = validate('ExecutionProfile', request['profile'])
    # Stdio is same-UID host transport, not a security sandbox. Validate the
    # concrete click receipt instead of promoting arbitrary agent/system text.
    source = request['source']
    # bool(list) is explicit: receipts without evidence must fail.
    def click_authorized(cmd):
        return bool(source.get('kind') == 'human' and source.get('evidence')
                    and cmd['source'] == source and cmd['authorization_ref'] == source['ref'])
    ctx = dict(registry=registry, profile=profile, state={'phase': 'legacy', 'tasks': {}},
               authorize=click_authorized,
               profile_allowed=lambda cmd, execution: execution['location'] == cmd['target']['env'],
               now=now, max_capability_age=max_capability_age, max_profile_age=max_profile_age,
               conditions=request.get('conditions', []))
    # Until the host has an original task/operation journal, write operations
    # remain unavailable. Read-only is restricted to opening an existing tab;
    # adapters cannot exempt create/interrupt/archive by mislabelling them.
    for cap in request['capabilities']:
        if cap.get('read_only') and cap['operation'] != 'open_existing':
            raise Refused('UI read-only exemption is limited to open_existing')
    bindings = {command['target']['harness']: {op: lambda cmd: None for op in request['bindings']}}
    service = WindowActions(bindings, ctx, max_window_age=60)
    result = service.describe(command)
    if request['mode'] == 'prepare':
        if not result['enabled']:
            raise Refused(result['reason'])
        service.invoke(command, perform=lambda cmd, send: None)
        result['command'] = command
    elif request['mode'] != 'query':
        raise Refused('unknown UI bridge mode')
    return result


if __name__ == '__main__':
    import json
    import sys
    try:
        request = json.loads(sys.stdin.read(1_000_001))
        print(json.dumps({'ok': True, **ui_request(request)}))
    except (ValueError, KeyError, TypeError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}))
        sys.exit(1)

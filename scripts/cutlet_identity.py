"""Native identity boundary; providers own discovery, never inferred from ID shape."""
from cutlet_schema import validate


def session_key(ref):
    value = validate('SessionRef', ref)
    return tuple(value[k] for k in ('harness', 'id', 'env'))


class IdentityPort:
    """Wrap the existing harness_session provider without importing host IO in core.

    A caller supplies the provider, its version and the actual observation time.
    Missing environment evidence is an error, not the current worker's environment.
    """
    def __init__(self, provider):
        self.provider = provider

    def resolve(self, value, *, observed_at, adapter_version):
        native = self.provider.resolve(value)
        return validate('SessionRef', {
            **{key: native.get(key) for key in ('harness', 'id', 'env')},
            'source': {'ref': native.get('transcript'), 'observed_at': observed_at,
                       'adapter_version': adapter_version},
            **({'model': native['model']} if native.get('model') else {}),
        })

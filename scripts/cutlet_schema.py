"""Validate the bundled schema with a closed, standard-library-only keyword set.

This is deliberately a validator for this contract, not a general JSON Schema
engine. Unsupported schema keywords fail at load time; remote refs never load.
No defaults are inserted, and caller objects are never mutated.
"""
from __future__ import annotations

import copy
import json
import math
import re
from functools import lru_cache
from pathlib import Path


class SchemaError(ValueError):
    pass


_KEYWORDS = {'$schema', '$id', 'title', 'description', '$defs', '$ref', 'type',
             'properties', 'required', 'additionalProperties', 'items', 'enum',
             'const', 'anyOf', 'oneOf', 'allOf', 'if', 'then', 'minimum', 'maximum',
             'minLength', 'maxLength', 'pattern'}


def _schema_nodes(node, root):
    if not isinstance(node, dict) or set(node) - _KEYWORDS:
        raise SchemaError('unsupported or malformed contract schema')
    if '$ref' in node:
        _resolve(node['$ref'], root)
    for k in ('$defs', 'properties'):
        for child in node.get(k, {}).values():
            _schema_nodes(child, root)
    for k in ('items', 'additionalProperties', 'if', 'then'):
        if isinstance(node.get(k), dict):
            _schema_nodes(node[k], root)
    for child in node.get('anyOf', []) + node.get('oneOf', []) + node.get('allOf', []):
        _schema_nodes(child, root)


def _resolve(ref, root):
    if not isinstance(ref, str) or not ref.startswith('#/$defs/'):
        raise SchemaError('only local definition refs are supported')
    try:
        return root['$defs'][ref[len('#/$defs/'):]]
    except KeyError as exc:
        raise SchemaError(f'unresolved contract ref: {ref}') from exc


@lru_cache(maxsize=1)
def _load():
    path = Path(__file__).resolve().parent / 'contracts' / 'cutlet-v1.schema.json'
    root = json.loads(path.read_text(encoding='utf-8'))
    _schema_nodes(root, root)
    return root


def schema():
    return copy.deepcopy(_load())


def _json_value(v, at='$'):
    if v is None or type(v) in (str, bool, int):
        return
    if type(v) is float and math.isfinite(v):
        return
    if type(v) is list:
        for i, item in enumerate(v):
            _json_value(item, f'{at}[{i}]')
        return
    if type(v) is dict and all(type(k) is str for k in v):
        for k, item in v.items():
            _json_value(item, f'{at}.{k}')
        return
    raise SchemaError(f'{at}: not a finite JSON value')


def _equal(a, b):
    numeric = lambda x: type(x) in (int, float)
    return a == b and ((numeric(a) and numeric(b)) or type(a) is type(b))


def _check(v, spec, root, at):
    if '$ref' in spec:
        _check(v, _resolve(spec['$ref'], root), root, at)
    for child in spec.get('allOf', []):
        _check(v, child, root, at)
    if 'if' in spec:
        try:
            _check(v, spec['if'], root, at)
        except SchemaError:
            pass
        else:
            _check(v, spec.get('then', {}), root, at)
    if 'anyOf' in spec:
        for choice in spec['anyOf']:
            try:
                _check(v, choice, root, at)
                break
            except SchemaError:
                pass
        else:
            raise SchemaError(f'{at}: no allowed shape matches')
    if 'oneOf' in spec:
        matches = 0
        for choice in spec['oneOf']:
            try:
                _check(v, choice, root, at)
                matches += 1
            except SchemaError:
                pass
        if matches != 1:
            raise SchemaError(f'{at}: expected exactly one allowed shape, got {matches}')
    types = {'object': lambda x: type(x) is dict, 'array': lambda x: type(x) is list,
             'string': lambda x: type(x) is str, 'integer': lambda x: type(x) is int or (type(x) is float and x.is_integer()),
             'number': lambda x: type(x) in (int, float),
             'boolean': lambda x: type(x) is bool, 'null': lambda x: x is None}
    if 'type' in spec and not types[spec['type']](v):
        raise SchemaError(f'{at}: expected {spec["type"]}')
    if 'const' in spec and not _equal(v, spec['const']):
        raise SchemaError(f'{at}: unsupported value/version {v!r}')
    if 'enum' in spec and not any(_equal(v, x) for x in spec['enum']):
        raise SchemaError(f'{at}: unsupported value {v!r}')
    if type(v) in (int, float) and v < spec.get('minimum', -math.inf):
        raise SchemaError(f'{at}: below minimum')
    if type(v) in (int, float) and v > spec.get('maximum', math.inf):
        raise SchemaError(f'{at}: above maximum')
    if isinstance(v, str) and len(v) < spec.get('minLength', 0):
        raise SchemaError(f'{at}: empty string')
    if isinstance(v, str) and len(v) > spec.get('maxLength', math.inf):
        raise SchemaError(f'{at}: string exceeds maximum length')
    if isinstance(v, str) and 'pattern' in spec and re.search(spec['pattern'], v) is None:
        raise SchemaError(f'{at}: string does not match required pattern')
    if type(v) is dict:
        for k in spec.get('required', []):
            if k not in v:
                raise SchemaError(f'{at}.{k}: required')
        props = spec.get('properties', {})
        for k, value in v.items():
            child = props.get(k, spec.get('additionalProperties', {}))
            if child is False:
                raise SchemaError(f'{at}.{k}: unexpected field')
            if isinstance(child, dict):
                _check(value, child, root, f'{at}.{k}')
    if type(v) is list and 'items' in spec:
        for i, item in enumerate(v):
            _check(item, spec['items'], root, f'{at}[{i}]')


def validate(model, value):
    """Validate without coercion; return an independent JSON value on success."""
    return validate_in(_load(), model, value)


def validate_in(root, model, value):
    """Pure validation against an already supplied schema; no file/cache access."""
    if model not in root['$defs']:
        raise SchemaError(f'unknown model: {model}')
    _json_value(value)
    _check(value, root['$defs'][model], root, model)
    return copy.deepcopy(value)

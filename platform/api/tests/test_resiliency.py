"""Tests for RC3 resiliency/configuration changes."""

import importlib

from ..services import aws_client
from ..services.aws_client import BOTO_CONFIG, AWSClientFactory, get_aws_factory


def test_factory_dependency_is_process_singleton():
    get_aws_factory.cache_clear()
    a, b = get_aws_factory(), get_aws_factory()
    assert a is b
    assert isinstance(a, AWSClientFactory)


def test_boto_config_has_adaptive_retries_and_timeouts():
    assert BOTO_CONFIG.retries["mode"] == "adaptive"
    # botocore normalises max_attempts (retries) into total_max_attempts (attempts) once used.
    assert BOTO_CONFIG.retries.get("max_attempts", BOTO_CONFIG.retries.get("total_max_attempts", 0) - 1) == 5
    assert BOTO_CONFIG.connect_timeout == 3
    assert BOTO_CONFIG.read_timeout == 10


def test_clients_use_shared_config():
    client = aws_client.make_client("sts")
    assert client.meta.config.retries["mode"] == "adaptive"


def test_region_defaults_to_us_east_1(monkeypatch):
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    try:
        assert importlib.reload(aws_client).REGION == "us-east-1"
    finally:
        monkeypatch.undo()
        importlib.reload(aws_client)


def test_provision_request_region_defaults_to_us_east_1(valid_provision_payload):
    from ..models.provision import ProvisionRequest

    payload = dict(valid_provision_payload)
    payload.pop("region")
    assert ProvisionRequest(**payload).region == "us-east-1"


def test_codebuild_project_names_come_from_env(monkeypatch):
    from ..routers import provision

    monkeypatch.setenv("CODEBUILD_DEPLOY_PROJECT", "custom-deploy")
    try:
        assert importlib.reload(provision).CODEBUILD_DEPLOY_PROJECT == "custom-deploy"
    finally:
        monkeypatch.undo()
        importlib.reload(provision)

"""Smoke harness: the real API app with only Cognito JWT verification stubbed (scopes still enforced)."""
from api.auth.cognito import TokenPayload, get_token_payload
from api.main import app

app.dependency_overrides[get_token_payload] = lambda: TokenPayload(
    sub="smoke-user", scope="idp:provision idp:read idp:destroy", client_id="smoke", token_use="access")

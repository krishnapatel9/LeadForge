"""AI client error handling: what's retried, and what the dashboard is told."""

from types import SimpleNamespace

import pytest
from google.genai import errors as genai_errors

from apps.api.clients import ai_client


def _api_error(code: int, message: str, status: str = "ERROR") -> genai_errors.APIError:
    return genai_errors.APIError(code, {"error": {"code": code, "message": message, "status": status}})


class FakePager:
    def __init__(self, items):
        self.items = items

    def __aiter__(self):
        async def gen():
            for item in self.items:
                yield item
        return gen()


def _model(name, actions=("generateContent",)):
    return SimpleNamespace(name=f"models/{name}", supported_actions=list(actions))


class FakeModels:
    def __init__(self, outcomes, listing=()):
        self.outcomes = list(outcomes)
        self.listing = list(listing)
        self.calls = 0
        self.models_used = []

    async def list(self):
        return FakePager(self.listing)

    async def generate_content(self, **kwargs):
        self.calls += 1
        self.models_used.append(kwargs.get("model"))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return SimpleNamespace(text=outcome)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def fake_gemini(monkeypatch):
    def install(*outcomes, listing=()):
        monkeypatch.setattr(ai_client, "_model", "gemini-2.5-flash")
        models = FakeModels(outcomes, listing)
        client = SimpleNamespace(aio=SimpleNamespace(models=models))
        monkeypatch.setattr(ai_client, "_get_client", lambda: client)

        async def no_sleep(_seconds):
            pass

        monkeypatch.setattr(ai_client.asyncio, "sleep", no_sleep)
        return models

    return install


VARS = dict(company_name="Acme", domain="acme.example", industry="SaaS", employee_count=50,
            revenue_band="unknown", funding_stage="Seed", tech_stack="none", hiring_signals="none",
            news_triggers="none", full_name="Jane", title="CMO")


@pytest.mark.anyio
async def test_invalid_key_fails_once_with_a_plain_message(fake_gemini):
    models = fake_gemini(_api_error(400, "API key not valid. Please pass a valid API key.", "INVALID_ARGUMENT"))
    with pytest.raises(ai_client.AIError) as exc:
        await ai_client.call_structured("research_brief_v1", VARS)
    assert models.calls == 1  # not retried: it can never succeed
    assert "rejected the API key" in str(exc.value)
    assert "{" not in str(exc.value)  # no raw JSON for the dashboard
    assert isinstance(exc.value.__cause__, genai_errors.APIError)  # raw error kept for the log


@pytest.mark.anyio
async def test_rate_limit_is_retried_then_succeeds(fake_gemini):
    models = fake_gemini(_api_error(429, "Resource exhausted", "RESOURCE_EXHAUSTED"),
                         '{"summary": "ok", "personalization_angles": [], "insufficient_signal": false}')
    result = await ai_client.call_structured("research_brief_v1", VARS)
    assert result["summary"] == "ok"
    assert models.calls == 2


@pytest.mark.anyio
async def test_persistent_rate_limit_gives_a_wait_message(fake_gemini):
    models = fake_gemini(*[_api_error(429, "Resource exhausted", "RESOURCE_EXHAUSTED")] * 3)
    with pytest.raises(ai_client.AIError) as exc:
        await ai_client.call_structured("research_brief_v1", VARS)
    assert models.calls == 3
    assert "rate limit" in str(exc.value)


@pytest.mark.anyio
async def test_broken_json_is_retried(fake_gemini):
    models = fake_gemini("not json", '```json\n{"subject": "Hi", "body": "Hello"}\n```')
    result = await ai_client.call_structured("outreach_draft_v1", dict(
        agency_context="x", full_name="Jane", title="CMO", company_name="Acme",
        research_summary="s", personalization_angles="a"))
    assert result == {"subject": "Hi", "body": "Hello"}
    assert models.calls == 2


@pytest.mark.parametrize("code,expected", [
    (404, "isn't available"),
    (503, "having problems"),
    (403, "rejected the API key"),
])
def test_friendly_messages(code, expected):
    assert expected in ai_client.friendly_error(_api_error(code, "x"))


def test_thinking_config_per_model_family():
    t = ai_client._thinking_config
    assert t("gemini-2.5-flash").thinking_budget == 0
    assert t("gemini-2.5-pro") is None
    assert t("gemini-3.5-flash").thinking_level is not None
    assert t("gemini-3.5-flash").thinking_budget is None  # Gemini 3 rejects a budget
    assert t("something-else") is None


@pytest.mark.anyio
async def test_404_switches_once_to_newest_stable_flash(fake_gemini):
    models = fake_gemini(
        _api_error(404, "models/gemini-2.5-flash is not found", "NOT_FOUND"),
        '{"summary": "ok"}',
        listing=[_model("gemini-2.5-flash"), _model("gemini-3.5-flash-lite"), _model("gemini-3.5-flash"),
                 _model("gemini-3.5-flash-preview-05"), _model("gemini-3.5-flash-image"),
                 _model("gemini-4-flash-tts", ["generateContent"]), _model("gemini-9-flash", ["embedContent"])],
    )
    result = await ai_client.call_structured("research_brief_v1", VARS)
    assert result == {"summary": "ok"}
    assert models.models_used == ["gemini-2.5-flash", "gemini-3.5-flash"]
    assert ai_client.current_model() == "gemini-3.5-flash"


@pytest.mark.anyio
async def test_404_with_no_usable_model_gives_plain_message(fake_gemini):
    models = fake_gemini(_api_error(404, "not found", "NOT_FOUND"), listing=[_model("gemini-2.5-flash")])
    with pytest.raises(ai_client.AIError) as exc:
        await ai_client.call_structured("research_brief_v1", VARS)
    assert models.calls == 1
    assert "LEADFORGE_MODEL" in str(exc.value)

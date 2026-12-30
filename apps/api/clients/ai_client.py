"""Single wrapper for all LLM calls, per AI Context Core §3:
'All LLM calls go through a single ai_client.py wrapper — never called ad hoc
from route handlers.' This is where retries, logging, and prompt-version
tagging live centrally.
"""

import asyncio
import json
import logging
import re
from pathlib import Path

from apps.api.config import settings
from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types

logger = logging.getLogger("leadforge.ai_client")

PROMPTS_DIR = Path(__file__).parent.parent / "prompts"
# The model in use. Starts as LEADFORGE_MODEL; switched once at runtime if Google
# answers 404 for it (see _discover_model). Read it with current_model().
_model: str = settings.LEADFORGE_MODEL

_client: genai.Client | None = None


def _get_client() -> genai.Client:
    """Created on first use, from settings (which reads .env). Building it at import
    time crashed the whole API when no key was set, and os.environ ignored keys
    that were only in .env."""
    global _client
    if _client is None:
        if not settings.GEMINI_API_KEY:
            raise RuntimeError("GEMINI_API_KEY is not set; AI research and drafting are unavailable.")
        _client = genai.Client(api_key=settings.GEMINI_API_KEY)
    return _client


def _load_prompt(name: str) -> str:
    path = PROMPTS_DIR / f"{name}.md"
    if not path.exists():
        raise FileNotFoundError(f"Prompt file not found: {path}")
    return path.read_text(encoding="utf-8")


def _split_system_and_template(prompt_md: str) -> tuple[str, str]:
    """Prompt files use '## System' and '## User message template' headers."""
    system_part = prompt_md.split("## System")[1].split("## Output schema")[0].strip()
    template_part = prompt_md.split("## User message template")[1].strip()
    output_schema = prompt_md.split("## Output schema")[1].split("## User message template")[0].strip()
    system = f"{system_part}\n\nOutput schema:\n{output_schema}"
    return system, template_part


def current_model() -> str:
    return _model


def _model_version(model: str) -> tuple[int, ...] | None:
    m = re.match(r"^gemini-(\d+(?:\.\d+)*)-", model)
    return tuple(int(p) for p in m.group(1).split(".")) if m else None


def _thinking_config(model: str) -> genai_types.ThinkingConfig | None:
    """Thinking is configured differently per model family: 2.5 Flash takes a token
    budget (0 = off), other 2.x models get no setting, Gemini 3+ takes a level
    (a budget of 0 is rejected there)."""
    version = _model_version(model)
    if version is None:
        return None
    if version[0] >= 3:
        return genai_types.ThinkingConfig(thinking_level=genai_types.ThinkingLevel.LOW)
    if version == (2, 5) and "flash" in model:
        return genai_types.ThinkingConfig(thinking_budget=0)
    return None


def _generation_config(system: str, model: str | None = None) -> genai_types.GenerateContentConfig:
    kwargs = dict(
        system_instruction=system,
        response_mime_type="application/json",
        # Thinking tokens count against max_output_tokens, so leave generous room.
        max_output_tokens=8192,
    )
    thinking = _thinking_config(model or _model)
    if thinking is not None:
        kwargs["thinking_config"] = thinking
    return genai_types.GenerateContentConfig(**kwargs)


async def _discover_model() -> str | None:
    """Ask Google which models this key can use and pick the newest stable
    gemini-N-flash (lite only if there is no plain flash). None if nothing fits."""
    best: tuple[tuple[int, int, ...], str] | None = None
    pager = await _get_client().aio.models.list()
    async for m in pager:
        name = (getattr(m, "name", "") or "").removeprefix("models/")
        actions = getattr(m, "supported_actions", None) or []
        if "generateContent" not in actions:
            continue
        match = re.fullmatch(r"gemini-(\d+(?:\.\d+)?)-flash(-lite)?", name)
        if not match:  # skips preview, exp, image, tts, live and dated variants
            continue
        key = (0 if match.group(2) else 1, *_model_version(name))
        if best is None or key > best[0]:
            best = (key, name)
    return best[1] if best else None


def _parse_json(text: str | None) -> dict:
    text = (text or "").strip()
    # strip accidental code fences
    text = text.removeprefix("```json").removeprefix("```").removesuffix("```").strip()
    data = json.loads(text)
    if not isinstance(data, dict):
        raise json.JSONDecodeError("expected a JSON object", text, 0)
    return data


async def call_structured(prompt_name: str, template_vars: dict, max_retries: int = 3) -> dict:
    """Loads a versioned prompt file, fills the template, calls Gemini, and
    parses a JSON response. Retries on transient failures or malformed JSON.
    Async, so a slow model call never blocks other API requests.
    Returns the parsed dict; caller is responsible for validating against
    its own Pydantic model.
    """
    prompt_md = _load_prompt(prompt_name)
    system, template = _split_system_and_template(prompt_md)
    user_message = template.format(**template_vars)

    last_error: Exception | None = None
    switched = False
    for attempt in range(1, max_retries + 1):
        try:
            response = await _get_client().aio.models.generate_content(
                model=_model,
                contents=user_message,
                config=_generation_config(system),
            )
            return _parse_json(response.text)
        except json.JSONDecodeError as exc:
            last_error = exc  # the model can return broken JSON now and then: try again
        except genai_errors.APIError as exc:
            last_error = exc
            if _status(exc) == 404 and not switched:
                switched = True
                if await _switch_model(exc):
                    continue
            if not _is_retryable(exc):
                logger.warning("ai_client call failed for prompt=%s (not retried): %s", prompt_name, exc)
                raise AIError(friendly_error(exc)) from exc
            if attempt < max_retries:
                # Rate limits and server errors usually clear after a short wait
                await asyncio.sleep(2 * attempt)
        logger.warning(
            "ai_client call failed (attempt %s/%s) for prompt=%s: %s",
            attempt, max_retries, prompt_name, last_error,
        )

    raise AIError(friendly_error(last_error))


async def _switch_model(exc: Exception) -> bool:
    """The configured model 404s for this key (retired, or closed to new keys).
    Switch once to the newest Flash the key can use. True if switched."""
    global _model
    try:
        found = await _discover_model()
    except Exception:  # noqa: BLE001 - discovery is best effort
        logger.exception("could not list Gemini models after a 404 on %s", _model)
        return False
    if not found or found == _model:
        return False
    logger.warning("Gemini model %s returned 404 (%s); switching to %s. "
                   "Set LEADFORGE_MODEL=%s to make this permanent.", _model, exc, found, found)
    _model = found
    return True


class AIError(RuntimeError):
    """An AI call failed. The message is short and says what to do; the raw
    provider error is in the log (and chained as __cause__)."""


def _status(exc: Exception) -> int | None:
    return getattr(exc, "code", None)


def _is_retryable(exc: genai_errors.APIError) -> bool:
    code = _status(exc)
    return code == 429 or (code is not None and code >= 500)


def friendly_error(exc: Exception | None) -> str:
    """One plain sentence for the dashboard instead of Google's raw JSON."""
    if isinstance(exc, json.JSONDecodeError):
        return "Gemini returned an unreadable answer three times. Try again."
    code = _status(exc) if exc is not None else None
    text = str(exc or "")
    if "API_KEY_INVALID" in text or "API key not valid" in text or code in (401, 403):
        return "Gemini rejected the API key. Check GEMINI_API_KEY in the API's settings (Render → Environment)."
    if code == 429:
        return "Gemini's free-tier rate limit was reached. Wait about a minute, then try again."
    if code == 404:
        return f"The Gemini model '{_model}' isn't available to this key. Set LEADFORGE_MODEL to a model your key can use."
    if code is not None and code >= 500:
        return "Gemini is having problems right now. Try again in a minute."
    if code == 400:
        return "Gemini refused the request (400). See the API log for details."
    return f"The AI call failed: {text[:200]}"


async def probe() -> str:
    """Cheap check that the key works and the model exists (no tokens generated)."""
    try:
        await _get_client().aio.models.get(model=_model)
    except genai_errors.APIError as exc:
        raise AIError(friendly_error(exc)) from exc
    return _model

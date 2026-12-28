"""Local STT providers and fallback chain for the worker."""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

from .base import ProviderError, ProviderUnavailable
from .faster_whisper_gpu import FasterWhisperProvider
from .sherpa_zipformer import ZipformerProvider

logger = logging.getLogger(__name__)

PROVIDER_NAMES = ("local_whisper", "local_zipformer")


def build_providers(config: Any) -> dict[str, Any]:
    return {
        "local_whisper": FasterWhisperProvider(config),
        "local_zipformer": ZipformerProvider(config),
    }


def transcribe_with_fallback(
    providers: Mapping[str, Any],
    order: list[str] | tuple[str, ...],
    path: str,
    *,
    language: str = "auto",
    prompt: str = "",
    model: str | None = None,
    device: str | None = None,
    compute_type: str | None = None,
) -> dict[str, Any]:
    """Try providers in order; return the first non-empty result.

    Raises ProviderUnavailable when no provider is usable, ProviderError when
    at least one provider failed during transcription.
    """
    errors: list[str] = []
    saw_failure = False
    empty_result: dict[str, Any] | None = None
    for name in order:
        provider = providers.get(name)
        if provider is None:
            errors.append(f"{name}: unknown provider")
            continue
        try:
            if not provider.is_available():
                errors.append(f"{name}: unavailable")
                continue
            result = provider.transcribe(
                path,
                language=language,
                prompt=prompt,
                model=model,
                device=device,
                compute_type=compute_type,
            )
        except ProviderUnavailable as exc:
            errors.append(f"{name}: {exc}")
            continue
        except Exception as exc:  # noqa: BLE001 - provider failures must fall through
            saw_failure = True
            logger.warning("STT provider %s failed: %s", name, exc)
            errors.append(f"{name}: {exc}")
            continue
        if result.get("text") or result.get("segments"):
            return result
        empty_result = result
    if empty_result is not None:
        return empty_result
    message = "; ".join(errors[-4:]) or "No STT provider available"
    if saw_failure:
        raise ProviderError("worker", message)
    raise ProviderUnavailable("worker", message)


def warmup_provider(
    providers: Mapping[str, Any],
    order: list[str] | tuple[str, ...],
    *,
    provider_name: str | None = None,
    model: str | None = None,
    device: str | None = None,
    compute_type: str | None = None,
) -> dict[str, Any]:
    if provider_name:
        names: list[str] = [provider_name]
    else:
        names = list(order)
    errors: list[str] = []
    for name in names:
        provider = providers.get(name)
        if provider is None:
            errors.append(f"{name}: unknown provider")
            continue
        try:
            if not provider.is_available():
                errors.append(f"{name}: unavailable")
                continue
            return provider.warmup(
                model=model, device=device, compute_type=compute_type
            )
        except ProviderUnavailable as exc:
            errors.append(f"{name}: {exc}")
        except Exception as exc:  # noqa: BLE001 - try next provider on warmup failure
            errors.append(f"{name}: {exc}")
    raise ProviderUnavailable(
        "worker", "; ".join(errors[-3:]) or "No STT provider available"
    )


def unload_all(providers: Mapping[str, Any]) -> list[str]:
    unloaded: list[str] = []
    for name, provider in providers.items():
        try:
            provider.unload()
            unloaded.append(name)
        except Exception as exc:  # noqa: BLE001 - unload is best effort
            logger.warning("Failed to unload provider %s: %s", name, exc)
    return unloaded


__all__ = [
    "PROVIDER_NAMES",
    "FasterWhisperProvider",
    "ProviderError",
    "ProviderUnavailable",
    "ZipformerProvider",
    "build_providers",
    "transcribe_with_fallback",
    "unload_all",
    "warmup_provider",
]

"""Shared provider errors and lightweight protocols."""

from __future__ import annotations


class ProviderError(RuntimeError):
    """A provider is installed but transcription failed."""

    def __init__(self, provider: str, message: str) -> None:
        super().__init__(message)
        self.provider = provider


class ProviderUnavailable(ProviderError):
    """A provider cannot run (not installed, model missing, or none available)."""

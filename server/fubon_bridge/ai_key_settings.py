"""macOS Keychain storage for AI provider API keys; secrets are never echoed back."""
from __future__ import annotations

import os
import sys
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from .keychain import Keychain, KeychainError

AI_KEYCHAIN_SERVICE = "tw.fubon-trading.ai"
GEMINI_KEYCHAIN_ACCOUNT = "gemini"


def validate_gemini_api_key(value: str) -> str:
    """Strip outer whitespace and reject empty or malformed Gemini API keys."""
    if not isinstance(value, str):
        raise KeychainError("Gemini API Key 格式無效，請確認不含空白或換行字元")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > 4096 or any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise KeychainError("Gemini API Key 格式無效，請確認不含空白或換行字元")
    return cleaned


def validate_stored_gemini_key(value: Any) -> str:
    """Validate payload shape stored inside the AI Keychain item."""
    if not isinstance(value, dict) or set(value) != {"api_key"} or not isinstance(value.get("api_key"), str):
        raise KeychainError("Keychain AI 金鑰資料格式不正確，請重新設定")
    return validate_gemini_api_key(value["api_key"])


def default_ai_keychain() -> Keychain:
    """Return the isolated macOS Keychain handle for AI provider keys."""
    return Keychain(service=AI_KEYCHAIN_SERVICE, account=GEMINI_KEYCHAIN_ACCOUNT)


class GeminiKeySave(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    instance_id: str = Field(max_length=64)
    request_id: str = Field(max_length=128)
    credential: dict
    api_key: SecretStr = Field(min_length=1, max_length=4096)


class GeminiKeyDelete(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    instance_id: str = Field(max_length=64)
    request_id: str = Field(max_length=128)
    credential: dict


class AiKeySettings:
    """Read/write/delete Gemini API key in a dedicated macOS Keychain item."""

    def __init__(self, factory=None):
        self.factory = factory

    def available(self) -> bool:
        return sys.platform == "darwin"

    def _env_configured(self) -> bool:
        return bool((os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip())

    def _store(self):
        return self.factory() if self.factory is not None else default_ai_keychain()

    def read_key(self) -> str | None:
        if not self.available():
            return None
        try:
            stored = self._store().read()
            if stored is None:
                return None
            return validate_stored_gemini_key(stored)
        except Exception:
            return None

    def status(self) -> dict[str, Any]:
        if self.available():
            stored = self._store().read()
            if stored is not None:
                validate_stored_gemini_key(stored)
        else:
            stored = None
        keychain_configured = stored is not None
        env_configured = self._env_configured()
        source = "keychain" if keychain_configured else ("env" if env_configured else "none")
        return {
            "keychain_configured": keychain_configured,
            "env_configured": env_configured,
            "configured": keychain_configured or env_configured,
            "source": source,
        }

    def save(self, body: GeminiKeySave) -> None:
        key = validate_gemini_api_key(body.api_key.get_secret_value())
        self._store().write({"api_key": key})

    def delete(self) -> None:
        self._store().delete()

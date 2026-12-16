"""Sign-in status, login and logout for the local agent CLIs used by AI analysis."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field

from .chart_analysis import _sanitized_subprocess_env, find_binary

CliId = Literal["agy", "codex", "claude"]
CliAction = Literal["login", "logout"]

# Fixed argv per CLI. Nothing from a request is ever interpolated into a command.
CLIS: dict[str, dict[str, Any]] = {
    "agy": {
        "label": "AGY (Antigravity CLI)",
        "env": "FUBON_AGY_BIN",
        "status": ["login", "--status"],
        "login": ["login"],
        "logout": ["logout"],
    },
    "codex": {
        "label": "Codex CLI",
        "env": "FUBON_CODEX_BIN",
        "status": ["login", "status"],
        "login": ["login"],
        "logout": ["logout"],
    },
    "claude": {
        "label": "Claude CLI",
        "env": "FUBON_CLAUDE_BIN",
        "status": ["auth", "status", "--json"],
        "login": ["auth", "login"],
        "logout": ["auth", "logout"],
    },
}


class AgentCliError(Exception):
    """User-facing failure; the message never contains CLI output."""


class AgentCliOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cli: CliId
    action: CliAction


class AgentCliRequest(AgentCliOptions):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    instance_id: str = Field(max_length=64)
    request_id: str = Field(max_length=128)
    credential: dict


def _open_in_terminal(script: str) -> None:
    subprocess.run(["/usr/bin/open", "-a", "Terminal", script], check=True, timeout=10)


def _child_env(binary: str) -> dict[str, str]:
    env = _sanitized_subprocess_env()
    # npm-installed CLIs use `#!/usr/bin/env node`; node lives next to them under nvm.
    env["PATH"] = os.pathsep.join(filter(None, [str(Path(binary).parent), env.get("PATH", "")]))
    return env


class AgentCliAuth:
    def __init__(
        self,
        *,
        binary_finder: Callable[[str, str], str | None] = find_binary,
        terminal_opener: Callable[[str], None] = _open_in_terminal,
        platform: str = sys.platform,
        status_timeout: float = 10.0,
        logout_timeout: float = 20.0,
    ):
        self._find_binary = binary_finder
        self._open_terminal = terminal_opener
        self._platform = platform
        self._status_timeout = status_timeout
        self._logout_timeout = logout_timeout

    def login_available(self) -> bool:
        return self._platform == "darwin"

    def _binary(self, cli: str) -> str | None:
        found = self._find_binary(cli, CLIS[cli]["env"])
        return os.path.abspath(found) if found else None

    async def _run(self, binary: str, args: list[str], timeout: float) -> tuple[int, str]:
        proc = await asyncio.create_subprocess_exec(
            binary, *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=_child_env(binary),
            cwd=tempfile.gettempdir(),
        )
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                await proc.wait()
            raise
        return proc.returncode or 0, stdout.decode("utf-8", errors="replace")

    async def _state(self, cli: str) -> str:
        binary = self._binary(cli)
        if not binary:
            return "not_installed"
        try:
            code, stdout = await self._run(binary, CLIS[cli]["status"], self._status_timeout)
        except (OSError, asyncio.TimeoutError):
            return "unknown"
        if cli == "claude":
            # Only the boolean leaves this function; the payload also holds email and org ids.
            try:
                logged_in = json.loads(stdout).get("loggedIn")
            except (ValueError, AttributeError):
                return "unknown"
            if not isinstance(logged_in, bool):
                return "unknown"
            return "signed_in" if logged_in else "signed_out"
        return {0: "signed_in", 1: "signed_out"}.get(code, "unknown")

    async def status(self) -> list[dict[str, str]]:
        states = await asyncio.gather(*(self._state(cli) for cli in CLIS))
        return [
            {"id": cli, "label": spec["label"], "state": state}
            for (cli, spec), state in zip(CLIS.items(), states)
        ]

    async def login(self, cli: str) -> None:
        if not self.login_available():
            raise AgentCliError("介面登入目前僅支援 macOS，請在終端機自行執行 CLI 登入指令")
        binary = self._binary(cli)
        if not binary:
            raise AgentCliError(f"找不到 {CLIS[cli]['label']}，請先安裝")
        command = shlex.join([binary, *CLIS[cli]["login"]])
        fd, path = tempfile.mkstemp(prefix=f"fubon-{cli}-login-", suffix=".command")
        with os.fdopen(fd, "w", encoding="utf-8") as script:
            script.write(
                "#!/bin/sh\n"
                'rm -f -- "$0"\n'
                f"export PATH={shlex.quote(str(Path(binary).parent))}:\"$PATH\"\n"
                'cd "$HOME"\n'
                f"{command}\n"
                "echo\n"
                "echo '登入流程已結束，可以關閉這個視窗並回到 Fubon Trading。'\n"
            )
        os.chmod(path, 0o700)
        try:
            await asyncio.to_thread(self._open_terminal, path)
        except (OSError, subprocess.SubprocessError):
            Path(path).unlink(missing_ok=True)
            raise AgentCliError("無法開啟終端機，請自行在終端機執行 CLI 登入指令") from None

    async def logout(self, cli: str) -> None:
        binary = self._binary(cli)
        if not binary:
            raise AgentCliError(f"找不到 {CLIS[cli]['label']}，請先安裝")
        try:
            code, _ = await self._run(binary, CLIS[cli]["logout"], self._logout_timeout)
        except (OSError, asyncio.TimeoutError):
            raise AgentCliError(f"{CLIS[cli]['label']} 登出未完成，請重新整理狀態後再試") from None
        if code:
            raise AgentCliError(f"{CLIS[cli]['label']} 登出失敗，請在終端機檢查 CLI")
